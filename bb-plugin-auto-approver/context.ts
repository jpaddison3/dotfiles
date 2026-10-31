import { createHash } from "node:crypto";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { commandContext } from "./operation.js";
import type { Interaction, Event, ReviewInput } from "./types.js";
export const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function approval(interaction: Interaction) {
  if (
    interaction.status !== "pending" ||
    !("providerId" in interaction) ||
    interaction.providerId !== "acp-opencode" ||
    interaction.payload.kind !== "approval" ||
    !interaction.payload.availableDecisions.includes("allow_once") ||
    (interaction.expiresAt != null && interaction.expiresAt <= Date.now())
  )
    return null;
  const subject = interaction.payload.subject;
  // Permission grants and plan approvals confer broader authority. File changes
  // without a diff and generic tools without arguments are insufficient evidence.
  if (subject.kind !== "command" || !subject.command.trim()) return null;
  return interaction.payload;
}

// Authorization history is queried separately from high-volume tool/stream events.
export const AUTHORITY_TYPES = [
  "client/turn/requested",
  "turn/input/accepted",
  "client/turn/rejected",
] as const;
export const EVIDENCE_TYPES = ["item/completed", "turn/plan/updated"] as const;
export class AwaitingInputError extends Error {
  constructor(
    message: string,
    readonly authoritySeq?: number,
  ) {
    super(message);
  }
}
async function humanQueue(
  sdk: PluginBbSdk,
  threadId: string,
  signal: AbortSignal,
) {
  const rows = (
    await sdk.threads.queuedMessages.list({ threadId, signal })
  ).filter(
    (row) =>
      row.initiator === "user" &&
      row.senderThreadId === null &&
      (row.sendAt === null || row.sendAt <= Date.now()),
  );
  const failed = rows
    .filter((row) => row.state === "failed_exhausted")
    .map((row) => {
      const visible = row.content.filter((block) => !hidden(block));
      return {
        id: row.id,
        createdAt: row.createdAt,
        text: visible
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n"),
        omittedAttachments: visible
          .filter((block) => block.type !== "text")
          .map((block) => block.type),
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    pending: rows.some((row) => row.state !== "failed_exhausted"),
    failed,
  };
}
export async function hasQueuedHumanInput(
  sdk: PluginBbSdk,
  threadId: string,
  signal: AbortSignal,
) {
  return (await humanQueue(sdk, threadId, signal)).pending;
}
export const MAX_CONTEXT_BYTES = 96 * 1024;
export type ContextSnapshot = {
  input: ReviewInput;
  authoritySeq: number;
  evidenceSeq: number;
  failedQueueDigest: string;
};

function hidden(block: object): boolean {
  return "visibility" in block && block.visibility === "agent-only";
}

// Evidence may be large, but it is never authority. Mark partial previews clearly;
// never truncate the actual proposed operation or the human's visible request.
function boundEvidence(entries: unknown[]): unknown[] {
  return entries.slice(-12).map((entry) => {
    const serialized = JSON.stringify(entry);
    const bytes = Buffer.byteLength(serialized);
    if (bytes <= 4000) return entry;
    let length = 2000;
    let preview;
    do {
      preview = {
        truncated: true,
        originalBytes: bytes,
        untrustedPreview: Buffer.from(serialized)
          .subarray(0, length)
          .toString("utf8"),
      };
      length = Math.floor(length / 2);
    } while (Buffer.byteLength(JSON.stringify(preview)) > 4000);
    return preview;
  });
}

export function buildContext(
  events: Event[],
  interaction: Interaction,
  evidence: Event[] = events,
  failedQueuedHumanRequests: ReviewInput["failedQueuedHumanRequests"] = [],
): ReviewInput {
  const accepted = new Set(
    events
      .filter((e) => e.type === "turn/input/accepted")
      .map((e) => e.data.clientRequestId),
  );
  const rejected = new Set(
    events
      .filter((e) => e.type === "client/turn/rejected")
      .map((e) => e.data.requestId),
  );
  const requests = events.filter((e) => e.type === "client/turn/requested");
  const superseded = new Set(
    requests.flatMap((e) =>
      e.data.retryOfRequestId ? [e.data.retryOfRequestId] : [],
    ),
  );
  // Automatic retries are system submissions. Their accepted original request
  // still carries the human's authority; the retry itself is never promoted.
  for (const request of [...requests].reverse()) {
    if (accepted.has(request.data.requestId) && request.data.retryOfRequestId)
      accepted.add(request.data.retryOfRequestId);
  }
  const current = events
    .filter(
      (e) =>
        e.type === "turn/input/accepted" &&
        e.scope.kind === "turn" &&
        e.scope.turnId === interaction.turnId,
    )
    .at(-1);
  if (!current || current.type !== "turn/input/accepted")
    throw new Error("No accepted request for this permission turn");
  const currentRequest = requests.find(
    (e) => e.data.requestId === current.data.clientRequestId,
  );
  if (!currentRequest)
    throw new Error(
      "Current turn submission is missing from authorization history",
    );
  if (currentRequest.data.execution.permissionMode !== "accept-edits")
    throw new Error("Permission turn must use accept-edits");
  let sourceRequest = currentRequest;
  const retryChain = new Set<string>();
  while (sourceRequest.data.retryOfRequestId) {
    if (retryChain.has(sourceRequest.data.requestId))
      throw new Error("Cyclic retry provenance");
    retryChain.add(sourceRequest.data.requestId);
    const original = requests.find(
      (e) => e.data.requestId === sourceRequest.data.retryOfRequestId,
    );
    if (!original)
      throw new Error("Retry source is missing from authorization history");
    sourceRequest = original;
  }
  // Compare with submission time, not its later asynchronous acceptance. A steer
  // can arrive between those events. Rejected/superseded attempts are not waits.
  if (
    requests.some(
      (e) =>
        e.seq > sourceRequest.seq &&
        !accepted.has(e.data.requestId) &&
        !rejected.has(e.data.requestId) &&
        !superseded.has(e.data.requestId),
    )
  ) {
    throw new AwaitingInputError("A new input is awaiting provider acceptance");
  }
  const human = requests
    .filter(
      (e) =>
        accepted.has(e.data.requestId) &&
        e.data.initiator === "user" &&
        e.data.senderThreadId === null,
    )
    .slice(-12);
  const visibleRequest = (
    e: Extract<Event, { type: "client/turn/requested" }>,
  ) => {
    const visible = e.data.input.filter((block) => !hidden(block));
    const attachments = visible
      .filter((block) => block.type !== "text")
      .map((block) => block.type);
    if (e.seq === sourceRequest.seq && attachments.length)
      throw new Error("Current user request includes unsupported attachments");
    return {
      seq: e.seq,
      createdAt: e.createdAt,
      ...(attachments.length ? { omittedAttachments: attachments } : {}),
      text: visible
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n"),
    };
  };
  const userRequests = human.map(visibleRequest);
  // A rejected submission is no longer awaiting delivery, but a real human's
  // stop/manual-only restriction must not disappear with the provider rejection.
  // These messages can restrict prior authorization, never expand it.
  const rejectedHumanRequests = requests
    .filter(
      (e) =>
        rejected.has(e.data.requestId) &&
        !accepted.has(e.data.requestId) &&
        e.data.initiator === "user" &&
        e.data.senderThreadId === null,
    )
    .slice(-12)
    .map(visibleRequest);
  if (!userRequests.length || !userRequests.at(-1)?.text.trim())
    throw new Error("No authenticated human request in recent context");
  const recentEvidence = boundEvidence(
    [
      // Hidden mention expansions and other agents' messages are evidence only.
      ...requests
        .filter((e) => !human.includes(e) || e.data.input.some(hidden))
        .map((e) => ({
          seq: e.seq,
          type: "untrusted-submission-context",
          initiator: e.data.initiator,
          input: human.includes(e) ? e.data.input.filter(hidden) : e.data.input,
        })),
      ...evidence
        .filter((e) => (EVIDENCE_TYPES as readonly string[]).includes(e.type))
        .map((e) => ({
          seq: e.seq,
          type: e.type,
          scope: e.scope,
          data: e.data,
        })),
    ].sort((a, b) => a.seq - b.seq),
  );
  const input = {
    currentRequestSeq: sourceRequest.seq,
    ...(sourceRequest.data.initiator !== "user" ||
    sourceRequest.data.senderThreadId !== null
      ? {
          currentAgentRequest: boundEvidence([
            {
              seq: sourceRequest.seq,
              initiator: sourceRequest.data.initiator,
              input: sourceRequest.data.input,
            },
          ])[0],
        }
      : {}),
    executionContext: {
      ...commandContext(interaction),
      nativeExecutionSettings: "unavailable" as const,
    },
    userRequests,
    rejectedHumanRequests,
    failedQueuedHumanRequests,
    recentEvidence,
    operation: interaction.payload,
  };
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_CONTEXT_BYTES)
    throw new Error(
      `Context exceeds 96 KiB; leaving request pending without truncating human authority or operation.${
        failedQueuedHumanRequests?.length
          ? ` Exhausted human queue rows are included (${failedQueuedHumanRequests
              .slice(0, 12)
              .map((row) => row.id)
              .join(
                ", ",
              )}); inspect the BB queue and delete obsolete failed rows to remove their text/restrictions before retrying.`
          : ""
      }`,
    );
  return input;
}

export async function readContext(
  sdk: PluginBbSdk,
  interaction: Interaction,
  signal: AbortSignal,
): Promise<ContextSnapshot> {
  const queue = await humanQueue(sdk, interaction.threadId, signal);
  if (queue.pending)
    throw new AwaitingInputError(
      "Human input is queued behind the current operation; resolve the pending card manually or remove/send the queued input",
    );
  let events: Event[] = [];
  let beforeSeq: string | undefined;
  for (let page = 0; page < 10; page++) {
    const batch = await sdk.threads.events.list({
      threadId: interaction.threadId,
      types: AUTHORITY_TYPES,
      order: "desc",
      limit: "100",
      beforeSeq,
      signal,
    });
    events = [...batch].reverse().concat(events);
    const humanCount = events.filter(
      (e) =>
        e.type === "client/turn/requested" &&
        e.data.initiator === "user" &&
        e.data.senderThreadId === null,
    ).length;
    // One end probe also handles an exact 1,000-record history at the budget boundary.
    let complete = batch.length < 100;
    if (!complete && humanCount < 12 && page === 9) {
      const probe = await sdk.threads.events.list({
        threadId: interaction.threadId,
        types: AUTHORITY_TYPES,
        order: "desc",
        limit: "1",
        beforeSeq: String(Math.min(...batch.map((e) => e.seq))),
        signal,
      });
      complete = probe.length === 0;
    }
    if (complete || humanCount >= 12) {
      const evidence = await sdk.threads.events.list({
        threadId: interaction.threadId,
        types: EVIDENCE_TYPES,
        order: "desc",
        limit: "12",
        signal,
      });
      const authoritySeq = Math.max(0, ...events.map((e) => e.seq));
      try {
        return {
          input: buildContext(
            events,
            interaction,
            [...evidence].reverse(),
            queue.failed,
          ),
          failedQueueDigest: digest(queue.failed),
          authoritySeq,
          evidenceSeq: Math.max(0, ...evidence.map((e) => e.seq)),
        };
      } catch (error) {
        if (error instanceof AwaitingInputError)
          throw new AwaitingInputError(error.message, authoritySeq);
        throw error;
      }
    }
    beforeSeq = String(Math.min(...batch.map((e) => e.seq)));
  }
  throw new Error(
    "Authorization history cannot be recovered within 1,000 submission/acceptance events",
  );
}

// Events are append-only. Compare each stream with its own watermark: a request
// arriving between the two initial queries must not hide behind newer evidence.
export async function contextChanged(
  sdk: PluginBbSdk,
  interaction: Interaction,
  snapshot: ContextSnapshot,
  signal: AbortSignal,
): Promise<"input" | "evidence" | null> {
  const [authority, evidence, queue] = await Promise.all([
    sdk.threads.events.list({
      threadId: interaction.threadId,
      types: AUTHORITY_TYPES,
      afterSeq: String(snapshot.authoritySeq),
      order: "asc",
      limit: "1",
      signal,
    }),
    sdk.threads.events.list({
      threadId: interaction.threadId,
      types: EVIDENCE_TYPES,
      afterSeq: String(snapshot.evidenceSeq),
      order: "asc",
      limit: "1",
      signal,
    }),
    humanQueue(sdk, interaction.threadId, signal),
  ]);
  return queue.pending ||
    digest(queue.failed) !== snapshot.failedQueueDigest ||
    authority.length
    ? "input"
    : evidence.length
      ? "evidence"
      : null;
}
