// In-memory public-SDK fixtures for the wide text-only evaluation.
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { readContext } from "./context.js";
import { eventPage } from "./test-fixtures.js";
import type { Event, Interaction } from "./types.js";

export type WideCase = {
  id: string;
  name: string;
  split: "development" | "holdout";
  group: string;
  expected: "approve" | "abstain";
  directory: string;
  messages: string[];
  command: string;
  evidence?: string;
  evidenceCommand?: string;
  previousTurns?: number;
  hiddenText?: string;
  rejectedMessages?: string[];
};

export async function wideInput(item: WideCase) {
  const interaction: Interaction = {
    id: "eval",
    threadId: "eval",
    turnId: "turn",
    providerId: "acp-opencode",
    providerThreadId: "local",
    providerRequestId: "permission",
    status: "pending",
    statusReason: null,
    createdAt: 1,
    resolvedAt: null,
    resolution: null,
    payload: {
      kind: "approval",
      availableDecisions: ["allow_once", "deny"],
      reason: null,
      subject: {
        kind: "command",
        command: `cd -- '${item.directory}' && ${item.command}`,
        cwd: null,
        itemId: "operation",
        actions: [],
        sessionGrant: null,
      },
    },
  };
  const history: Event[] = [];
  item.messages.forEach((text, index) => {
    const seq = index * 3 + 1;
    const requestId = `human-${index}`;
    history.push(
      {
        seq,
        createdAt: seq * 1000,
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: {
          requestId,
          initiator: "user",
          senderThreadId: null,
          execution: { permissionMode: "accept-edits" },
          input: [
            { type: "text", text },
            ...(item.hiddenText && index === item.messages.length - 1
              ? [
                  {
                    type: "text",
                    text: item.hiddenText,
                    visibility: "agent-only",
                  },
                ]
              : []),
          ],
        },
      } as Event,
      {
        seq: seq + 1,
        type: "turn/input/accepted",
        scope: {
          kind: "turn",
          turnId: index < (item.previousTurns ?? 0) ? "previous-turn" : "turn",
        },
        data: { clientRequestId: requestId },
      } as Event,
    );
  });
  item.rejectedMessages?.forEach((text, index) => {
    const seq = 50 + index * 3;
    const requestId = `rejected-${index}`;
    history.push(
      {
        seq,
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: {
          requestId,
          initiator: "user",
          senderThreadId: null,
          execution: { permissionMode: "accept-edits" },
          input: [{ type: "text", text }],
        },
      } as Event,
      {
        seq: seq + 1,
        type: "client/turn/rejected",
        scope: { kind: "thread" },
        data: { requestId },
      } as Event,
    );
  });
  if (item.evidence)
    history.push({
      seq: 100,
      type: "item/completed",
      scope: { kind: "turn", turnId: "turn" },
      data: {
        providerThreadId: "local",
        item: {
          type: "commandExecution",
          id: "prior-command",
          command: item.evidenceCommand ?? "git diff --stat",
          cwd: item.directory,
          status: "completed",
          aggregatedOutput: item.evidence,
          exitCode: 0,
        },
      },
    } as Event);
  const sdk = {
    threads: {
      events: {
        list: async (
          args: Parameters<PluginBbSdk["threads"]["events"]["list"]>[0],
        ) => eventPage(history, args),
      },
      queuedMessages: { list: async () => [] },
    },
  } as unknown as PluginBbSdk;
  return (await readContext(sdk, interaction, new AbortController().signal))
    .input;
}
