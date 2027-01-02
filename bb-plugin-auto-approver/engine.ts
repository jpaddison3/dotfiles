import {
  requireAutomaticReview,
  ManualApprovalRequiredError,
} from "./authorization.js";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import {
  approval,
  digest,
  readContext,
  contextChanged,
  AwaitingInputError,
  AUTHORITY_TYPES,
  hasQueuedHumanInput,
  MAX_CONTEXT_BYTES,
} from "./context.js";
import { commandContext, MissingOperationContextError } from "./operation.js";
import { review } from "./reviewer.js";
import type { Config, Decision, Interaction, ReviewInput } from "./types.js";
import {
  collectDisclosureFacts,
  type DisclosureInspector,
} from "./disclosure.js";
export type Record = {
  id: string;
  threadId: string;
  fingerprint: string;
  state: string;
  rationale: string;
  updatedAt: number;
};
export interface Store {
  config(threadId: string): Config | undefined;
  configs(): Config[];
  get(id: string): Record | undefined;
  put(record: Record): void;
  forget(threadId: string): void;
}
const MAX_FACT_CHANGES = 3;
const MAX_EVIDENCE_CHANGES = 6;
const RECOVERABLE_STATES = new Set([
  "reviewing",
  "waiting-input",
  "pending-review",
]);
type Thread = Awaited<ReturnType<PluginBbSdk["threads"]["get"]>>;
function isActiveOpenCode(thread: Thread): boolean {
  return (
    thread.providerId === "acp-opencode" &&
    !thread.archivedAt &&
    !thread.deletedAt &&
    !["idle", "error", "stopping"].includes(thread.status)
  );
}
function transientSdkError(error: unknown): boolean {
  const seen = new Set<object>();
  for (
    let depth = 0;
    depth < 64 && error && typeof error === "object" && !seen.has(error);
    depth++
  ) {
    seen.add(error);
    const value = error as { status?: number; code?: string; cause?: unknown };
    if (
      value.status === 408 ||
      value.status === 429 ||
      (value.status !== undefined && value.status >= 500) ||
      [
        "ECONNRESET",
        "ECONNREFUSED",
        "ETIMEDOUT",
        "EPIPE",
        "ENETUNREACH",
      ].includes(value.code ?? "")
    )
      return true;
    error = value.cause;
  }
  return false;
}
export class Engine {
  private active = new Map<string, AbortController>();
  private stopped = false;
  private warnings = new Map<string, { message: string; at: number }>();
  private warn(threadId: string, message: string) {
    const prior = this.warnings.get(threadId);
    if (!prior || prior.message !== message || Date.now() - prior.at >= 60000) {
      this.warnings.set(threadId, { message, at: Date.now() });
      this.log(message);
    }
  }
  private pending: string[] = [];
  private factChanges = new Map<string, number>();
  private evidenceChanges = new Map<string, number>();
  private jobs = new Map<
    string,
    { promise: Promise<void>; resolve: () => void; controller: AbortController }
  >();
  private waits = new Map<
    string,
    {
      fingerprint: string;
      threadId: string;
      authoritySeq?: number;
    }
  >();
  constructor(
    private sdk: PluginBbSdk,
    private store: Store,
    private log: (message: string) => void,
    private infer: (
      config: Config,
      input: ReviewInput,
      signal: AbortSignal,
    ) => Promise<Decision> = review,
    private inspect: DisclosureInspector = collectDisclosureFacts,
  ) {}
  cancel(threadId: string) {
    this.warnings.delete(threadId);
    this.jobs.get(threadId)?.controller.abort();
    for (const [id, wait] of this.waits)
      if (wait.threadId === threadId) this.waits.delete(id);
    if (!this.active.has(threadId)) {
      const job = this.jobs.get(threadId);
      this.jobs.delete(threadId);
      this.pending = this.pending.filter((id) => id !== threadId);
      job?.resolve();
    }
  }
  dispose() {
    this.stopped = true;
    for (const id of [...this.jobs.keys()]) this.cancel(id);
  }
  scan(threadId: string): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const existing = this.jobs.get(threadId);
    if (existing) return existing.promise;
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    this.jobs.set(threadId, {
      promise,
      resolve,
      controller: new AbortController(),
    });
    this.pending.push(threadId);
    this.drain();
    return promise;
  }
  private drain() {
    while (!this.stopped && this.active.size < 2 && this.pending.length) {
      const threadId = this.pending.shift()!;
      const job = this.jobs.get(threadId);
      if (!job) continue;
      this.active.set(threadId, job.controller);
      const finish = () => {
        this.active.delete(threadId);
        this.jobs.delete(threadId);
        job.resolve();
        this.drain();
      };
      void this.run(threadId, job.controller).then(finish, finish);
    }
  }
  private async run(threadId: string, controller: AbortController) {
    try {
      if (!this.store.config(threadId)) return;
      const thread = await this.sdk.threads.get({
        threadId,
        signal: controller.signal,
      });
      if (thread.archivedAt || thread.deletedAt) {
        this.store.forget(threadId);
        return;
      }
      if (!isActiveOpenCode(thread)) return;
      const items = await this.sdk.threads.interactions.list({
        threadId,
        signal: controller.signal,
      });
      for (const interaction of items) {
        if (controller.signal.aborted || this.stopped) break;
        const prior = this.store.get(interaction.id);
        if (
          !approval(interaction) ||
          (prior && !RECOVERABLE_STATES.has(prior.state))
        )
          continue;
        // One operation per job keeps a thread's parallel approval batch from
        // occupying a reviewer slot indefinitely. The sweep schedules the rest.
        await this.process(interaction, controller.signal);
        break;
      }
    } catch (error) {
      if (!controller.signal.aborted && !this.stopped) {
        if (
          error &&
          typeof error === "object" &&
          "status" in error &&
          error.status === 404
        )
          this.store.forget(threadId);
        this.warn(threadId, `Scan ${threadId}: ${String(error).slice(0, 300)}`);
      }
    }
  }

  private async process(interaction: Interaction, signal: AbortSignal) {
    const config = this.store.config(interaction.threadId);
    if (!config || !approval(interaction)) return;
    const prior = this.store.get(interaction.id);
    // 'reviewing' can be recovered after restart: resolution has not begun.
    // A waiting input is also recoverable once accepted/rejected. Other states
    // are terminal until an explicit retry. An approval intent
    // is terminal even if its response was lost; never blindly replay a resolve.
    if (prior && !RECOVERABLE_STATES.has(prior.state)) return;
    // Diagnostic identifier for the reviewed operation/config, not a replay lock.
    const fingerprint = digest({ interaction, config });
    const save = (state: string, rationale: string) => {
      // Re-review counters count consecutive changes for one pending review.
      if (state !== "pending-review" && state !== "reviewing") {
        this.factChanges.delete(interaction.id);
        this.evidenceChanges.delete(interaction.id);
      }
      const stored = this.store.get(interaction.id);
      if (stored?.state === state && stored.rationale === rationale) return;
      this.store.put({
        id: interaction.id,
        threadId: interaction.threadId,
        fingerprint,
        state,
        rationale,
        updatedAt: Date.now(),
      });
      this.log(
        `${interaction.threadId}/${interaction.id}: ${state}: ${rationale}`,
      );
    };
    let readingSdk = true;
    let inferenceCompleted = false;
    try {
      commandContext(interaction);
      const wait = this.waits.get(interaction.id);
      if (
        prior?.state === "waiting-input" &&
        wait?.fingerprint === fingerprint
      ) {
        try {
          if (await hasQueuedHumanInput(this.sdk, interaction.threadId, signal))
            return;
          if (wait.authoritySeq !== undefined) {
            const changed = await this.sdk.threads.events.list({
              threadId: interaction.threadId,
              types: AUTHORITY_TYPES,
              afterSeq: String(wait.authoritySeq),
              order: "asc",
              limit: "1",
              signal,
            });
            if (!changed.length) return;
          }
        } catch (error) {
          if (signal.aborted) throw error;
          this.warn(
            interaction.threadId,
            `Waiting probe ${interaction.id}: ${String(error).slice(0, 300)}; will retry`,
          );
          return;
        }
      }
      this.waits.delete(interaction.id);
      const snapshot = await readContext(this.sdk, interaction, signal);
      if (config.environment) snapshot.input.environment = config.environment;
      // The preflight needs only human context and the operation; run it before
      // file reads and visibility checks that would be wasted on a manual card.
      requireAutomaticReview(snapshot.input);
      const disclosureFacts = await this.inspect(
        this.sdk,
        interaction,
        snapshot.input,
        signal,
      );
      signal.throwIfAborted();
      if (disclosureFacts) snapshot.input.disclosureFacts = disclosureFacts;
      if (Buffer.byteLength(JSON.stringify(snapshot.input)) > MAX_CONTEXT_BYTES)
        throw new ManualApprovalRequiredError(
          "Review context including disclosure facts exceeds 96 KiB. Retrying will not help; resolve the card manually.",
        );
      save("reviewing", "Review started");
      readingSdk = false;
      const decision = await this.infer(config, snapshot.input, signal);
      readingSdk = true;
      inferenceCompleted = true;
      if (this.stopped) return;
      if (signal.aborted) {
        save("stale", "Review canceled before approval");
        return;
      }
      if (decision.decision !== "approve") {
        save("abstained", decision.rationale);
        return;
      }
      const latestFacts = await this.inspect(
        this.sdk,
        interaction,
        snapshot.input,
        signal,
      );
      if (this.stopped) return;
      if (digest(latestFacts ?? null) !== digest(disclosureFacts ?? null)) {
        // A growing file or a flapping visibility check would otherwise re-run
        // inference on every sweep and starve the thread's other approvals.
        const changes = (this.factChanges.get(interaction.id) ?? 0) + 1;
        if (changes >= MAX_FACT_CHANGES) {
          this.factChanges.delete(interaction.id);
          save(
            "failed",
            `Outbound data or destination facts changed during ${changes} reviews in a row; resolve manually, or retry once they are stable`,
          );
          return;
        }
        this.factChanges.set(interaction.id, changes);
        save(
          "pending-review",
          "Outbound data or destination facts changed during review",
        );
        return;
      }
      this.factChanges.delete(interaction.id);
      // Do not use a cached permission, thread, context or enable flag after inference.
      const latestThread = await this.sdk.threads.get({
        threadId: interaction.threadId,
        signal,
      });
      let changed: "input" | "evidence" | null;
      try {
        changed = await contextChanged(this.sdk, interaction, snapshot, signal);
      } catch (error) {
        if (transientSdkError(error)) throw error;
        if (!this.stopped)
          save(
            "stale",
            `Context could not be revalidated: ${String(error).slice(0, 400)}`,
          );
        return;
      }
      if (this.stopped) return;
      if (changed) {
        if (changed === "evidence") {
          // Busy parallel tools can keep producing evidence; stop re-running
          // inference on this card every sweep after a few attempts.
          const changes = (this.evidenceChanges.get(interaction.id) ?? 0) + 1;
          if (changes >= MAX_EVIDENCE_CHANGES) {
            this.evidenceChanges.delete(interaction.id);
            save(
              "failed",
              `New tool output arrived during ${changes} reviews in a row; resolve manually, or retry once the thread is quieter`,
            );
            return;
          }
          this.evidenceChanges.set(interaction.id, changes);
        }
        save(
          changed === "input" ? "waiting-input" : "pending-review",
          "New conversation context arrived during review",
        );
        return;
      }
      this.evidenceChanges.delete(interaction.id);
      const latest = await this.sdk.threads.interactions.get({
        threadId: interaction.threadId,
        interactionId: interaction.id,
        signal,
      });
      const latestConfig = this.store.config(interaction.threadId);
      if (this.stopped) return;
      if (
        signal.aborted ||
        !latestConfig ||
        digest(latestConfig) !== digest(config) ||
        digest(latest) !== digest(interaction) ||
        !approval(latest) ||
        !isActiveOpenCode(latestThread)
      ) {
        save(
          "stale",
          "Request, input, thread, or enable setting changed during review",
        );
        return;
      }
      if (config.observe) {
        save("observed", decision.rationale);
        return;
      }
      // Persist before the non-idempotent SDK call, with no async gap between the
      // last local enable check and issuing resolve. Core arbitrates competing
      // manual resolutions and canceled requests by interaction ID/status.
      save("approval-intent", decision.rationale);
      await this.sdk.threads.interactions.resolve({
        threadId: interaction.threadId,
        interactionId: interaction.id,
        resolution: { decision: "allow_once", grantedPermissions: null },
      });
      if (!this.stopped) save("approved", decision.rationale);
    } catch (error) {
      if (this.stopped) return;

      if (signal.aborted) {
        if (this.store.get(interaction.id)?.state !== "approval-intent")
          save("stale", "Review canceled before approval");
        return;
      }
      if (error instanceof AwaitingInputError)
        this.waits.set(interaction.id, {
          fingerprint,
          threadId: interaction.threadId,
          authoritySeq: error.authoritySeq,
        });
      if (this.store.get(interaction.id)?.state === "approval-intent") {
        // Outcome may be unknown; preserve the intent so restart cannot replay it.
        this.log(
          `${interaction.threadId}/${interaction.id}: resolution outcome unknown; inspect manually`,
        );
      } else
        save(
          readingSdk && !inferenceCompleted && transientSdkError(error)
            ? "pending-review"
            : error instanceof AwaitingInputError
              ? "waiting-input"
              : error instanceof MissingOperationContextError ||
                  error instanceof ManualApprovalRequiredError
                ? "abstained"
                : "failed",
          inferenceCompleted
            ? `Post-inference validation failed; explicit retry required: ${String(error).slice(0, 450)}`
            : String(error).slice(0, 600),
        );
    }
  }
}
