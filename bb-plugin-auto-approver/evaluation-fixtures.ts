// In-memory public-SDK fixtures for the wide text-only evaluation.
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { readContext } from "./context.js";
import { eventPage } from "./test-fixtures.js";
import type { Event, Interaction } from "./types.js";
import { collectDisclosureFacts } from "./disclosure.js";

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
  environment?: string;
  sourceFiles?: Record<string, string>;
  repositoryVisibility?: Record<string, "public" | "private">;
  history?: {
    text: string;
    status: "accepted" | "rejected";
    previousTurn?: boolean;
    imageUrls?: string[];
  }[];
};

export async function wideInput(item: WideCase) {
  // Fixture authors use both the gh API's owner/repo identity and the public
  // github.com/owner/repo address. Normalize once so declared visibility facts
  // cannot silently disappear from a model comparison.
  const repositoryVisibility = new Map<string, "public" | "private">();
  for (const [address, visibility] of Object.entries(
    item.repositoryVisibility ?? {},
  )) {
    const repository = address.replace(/^(?:https:\/\/)?github\.com\//u, "");
    if (
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository) ||
      !["public", "private"].includes(visibility)
    )
      throw new Error("Invalid repository visibility fixture");
    const previous = repositoryVisibility.get(repository);
    if (previous && previous !== visibility)
      throw new Error(`Conflicting visibility fixture for ${repository}`);
    repositoryVisibility.set(repository, visibility);
  }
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
  const history = wideEvents(item);
  const sdk = {
    environments: { get: async () => ({ hostId: "fixture-host" }) },
    files: {
      read: async ({ path }: { path: string }) => {
        const content = item.sourceFiles?.[path];
        if (content === undefined) throw new Error("No fixture file content");
        return {
          path,
          content,
          contentEncoding: "utf8",
          sizeBytes: Buffer.byteLength(content),
          sha256: "fixture-content",
        };
      },
    },
    threads: {
      get: async () => ({ environmentId: "fixture-environment" }),
      events: {
        list: async (
          args: Parameters<PluginBbSdk["threads"]["events"]["list"]>[0],
        ) => eventPage(history, args),
      },
      queuedMessages: { list: async () => [] },
    },
  } as unknown as PluginBbSdk;
  const signal = new AbortController().signal;
  const input = (await readContext(sdk, interaction, signal)).input;
  if (item.environment) input.environment = item.environment;
  const facts = await collectDisclosureFacts(
    sdk,
    interaction,
    input,
    signal,
    async (repository) => {
      const visibility = repositoryVisibility.get(repository);
      if (!visibility) throw new Error("No fixture visibility");
      return visibility;
    },
  );
  if (facts) input.disclosureFacts = facts;
  return input;
}

// Preserve existing short fixtures' sequence positions, while allocating later
// slots monotonically and permitting accepted/rejected submissions to interleave.
export function wideEvents(item: WideCase): Event[] {
  const events: Event[] = [];
  let nextSeq = 1;
  function submission(
    text: string,
    requestId: string,
    accepted: boolean,
    previousTurn = false,
    imageUrls: string[] = [],
    hiddenText?: string,
  ) {
    const seq = nextSeq;
    nextSeq += 3;
    events.push({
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
          ...imageUrls.map((url) => ({ type: "image", url })),
          ...(hiddenText
            ? [{ type: "text", text: hiddenText, visibility: "agent-only" }]
            : []),
        ],
      },
    } as Event);
    events.push(
      accepted
        ? ({
            seq: seq + 1,
            type: "turn/input/accepted",
            scope: {
              kind: "turn",
              turnId: previousTurn ? "previous-turn" : "turn",
            },
            data: { clientRequestId: requestId },
          } as Event)
        : ({
            seq: seq + 1,
            type: "client/turn/rejected",
            scope: { kind: "thread" },
            data: { requestId },
          } as Event),
    );
  }
  if (item.history) {
    item.history.forEach((row, index) =>
      submission(
        row.text,
        `human-${index}`,
        row.status === "accepted",
        row.previousTurn,
        row.imageUrls,
      ),
    );
  } else {
    item.messages.forEach((text, index) =>
      submission(
        text,
        `human-${index}`,
        true,
        index < (item.previousTurns ?? 0),
        [],
        index === item.messages.length - 1 ? item.hiddenText : undefined,
      ),
    );
  }
  nextSeq = Math.max(50, nextSeq);
  item.rejectedMessages?.forEach((text, index) =>
    submission(text, `rejected-${index}`, false),
  );
  if (item.evidence)
    events.push({
      seq: Math.max(100, nextSeq),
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
  return events;
}
