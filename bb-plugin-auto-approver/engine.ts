import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import {
  approval,
  digest,
  readContext,
  contextChanged,
  AwaitingInputError,
} from "./context.js";
import { review } from "./reviewer.js";
import type { Config, Decision, Interaction, ReviewInput } from "./types.js";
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
}
export class Engine {
  private active = new Map<string, AbortController>();
  private stopped = false;
  constructor(
    private sdk: PluginBbSdk,
    private store: Store,
    private log: (message: string) => void,
    private infer: (
      config: Config,
      input: ReviewInput,
      signal: AbortSignal,
    ) => Promise<Decision> = review,
  ) {}
  cancel(threadId: string) {
    this.active.get(threadId)?.abort();
  }
  dispose() {
    this.stopped = true;
    for (const controller of this.active.values()) controller.abort();
  }
  async scan(threadId: string) {
    if (this.stopped || this.active.has(threadId) || this.active.size >= 2)
      return;
    const controller = new AbortController();
    this.active.set(threadId, controller);
    try {
      if (!this.store.config(threadId)) return;
      const items = await this.sdk.threads.interactions.list({
        threadId,
        signal: controller.signal,
      });
      for (const interaction of items) {
        if (controller.signal.aborted || this.stopped) break;
        await this.process(interaction, controller.signal);
      }
    } catch (error) {
      if (!controller.signal.aborted)
        this.log(`Scan ${threadId}: ${String(error).slice(0, 300)}`);
    } finally {
      this.active.delete(threadId);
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
    if (prior && !["reviewing", "waiting-input"].includes(prior.state)) return;
    // Diagnostic identifier for the reviewed operation/config, not a replay lock.
    const fingerprint = digest({ interaction, config });
    const save = (state: string, rationale: string) => {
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
    try {
      const thread = await this.sdk.threads.get({
        threadId: interaction.threadId,
        signal,
      });
      if (
        thread.providerId !== "acp-opencode" ||
        thread.archivedAt ||
        thread.deletedAt ||
        ["idle", "error", "stopping"].includes(thread.status)
      )
        throw new Error("Thread is no longer an active OpenCode session");
      const snapshot = await readContext(this.sdk, interaction, signal);
      save("reviewing", "Review started");
      const decision = await this.infer(config, snapshot.input, signal);
      if (this.stopped) return;
      if (signal.aborted) {
        save("stale", "Review canceled before approval");
        return;
      }
      if (decision.decision !== "approve") {
        save("abstained", decision.rationale);
        return;
      }
      // Do not use a cached permission, thread, context or enable flag after inference.
      const latestThread = await this.sdk.threads.get({
        threadId: interaction.threadId,
        signal,
      });
      let changed: "input" | "evidence" | null;
      try {
        changed = await contextChanged(this.sdk, interaction, snapshot, signal);
      } catch (error) {
        if (!this.stopped)
          save(
            "stale",
            `Context could not be revalidated: ${String(error).slice(0, 400)}`,
          );
        return;
      }
      if (this.stopped) return;
      if (changed) {
        save(
          changed === "input" ? "waiting-input" : "stale",
          "New conversation context arrived during review",
        );
        return;
      }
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
        latestThread.providerId !== "acp-opencode" ||
        latestThread.archivedAt ||
        latestThread.deletedAt ||
        ["idle", "error", "stopping"].includes(latestThread.status)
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
      if (this.store.get(interaction.id)?.state === "approval-intent") {
        // Outcome may be unknown; preserve the intent so restart cannot replay it.
        this.log(
          `${interaction.threadId}/${interaction.id}: resolution outcome unknown; inspect manually`,
        );
      } else
        save(
          error instanceof AwaitingInputError ? "waiting-input" : "failed",
          String(error).slice(0, 600),
        );
    }
  }
}
