import { createHash } from "node:crypto";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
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

export function buildContext(
  events: Event[],
  interaction: Interaction,
): ReviewInput {
  const accepted = new Set(
    events
      .filter((e) => e.type === "turn/input/accepted")
      .map((e) => e.data.clientRequestId),
  );
  const requests = events.filter((e) => e.type === "client/turn/requested");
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
  const execution = requests.find(
    (e) => e.data.requestId === current.data.clientRequestId,
  )?.data.execution;
  if (execution?.permissionMode !== "accept-edits")
    throw new Error("Permission turn must use accept-edits");
  const userRequests = requests
    .filter(
      (e) =>
        accepted.has(e.data.requestId) &&
        e.data.initiator === "user" &&
        e.data.senderThreadId === null,
    )
    .map((e) => {
      if (e.data.input.some((block) => block.type !== "text"))
        throw new Error("User request includes unsupported attachments");
      return {
        seq: e.seq,
        text: e.data.input
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("\n"),
      };
    });
  if (!userRequests.length || !userRequests.at(-1)?.text.trim())
    throw new Error("No authenticated human request in recent context");
  // A newer request, including a steer that has not been accepted yet, makes this
  // review unsafe to apply to the prior context. Recovery can re-evaluate it.
  if (
    requests.some((e) => !accepted.has(e.data.requestId) && e.seq > current.seq)
  )
    throw new Error("A new input is awaiting provider acceptance");
  const recentEvidence = events
    .filter(
      (e) =>
        ![
          "client/turn/requested",
          "client/thread/start",
          "client/turn/start",
          "provider.env-resolved",
        ].includes(e.type),
    )
    .slice(-60)
    .map((e) => ({ seq: e.seq, type: e.type, scope: e.scope, data: e.data }));
  const input = {
    userRequests,
    recentEvidence,
    operation: interaction.payload,
  };
  if (Buffer.byteLength(JSON.stringify(input)) > 96000)
    throw new Error(
      "Context exceeds 96 KiB; leaving request pending without truncation",
    );
  return input;
}

export async function readContext(
  sdk: PluginBbSdk,
  interaction: Interaction,
  signal: AbortSignal,
): Promise<ReviewInput> {
  // A bounded recent history, paged to a genuine human request. Never reinterpret
  // a provider's userMessage item (which can contain agent messages) as authority.
  let events: Event[] = [];
  let beforeSeq: string | undefined;
  for (let page = 0; page < 10; page++) {
    const batch = await sdk.threads.events.list({
      threadId: interaction.threadId,
      order: "desc",
      limit: "100",
      beforeSeq,
      signal,
    });
    events = [...batch].reverse().concat(events);
    if (!batch.length) break;
    beforeSeq = String(Math.min(...batch.map((e) => e.seq)));
    const requests = events.filter((e) => e.type === "client/turn/requested");
    // Include the latest 12 human requests when available, or the complete history
    // for shorter threads. This preserves recent constraints across turns.
    if (
      batch.length < 100 ||
      requests.filter(
        (e) => e.data.initiator === "user" && e.data.senderThreadId === null,
      ).length >= 12
    )
      return buildContext(events, interaction);
  }
  throw new Error("Recent history cannot be recovered within 1,000 events");
}
