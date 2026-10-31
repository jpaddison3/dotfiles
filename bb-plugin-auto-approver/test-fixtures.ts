import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import type { Interaction, Event } from "./types.js";
export function interaction(): Interaction {
  return {
    id: "int_test",
    threadId: "thr_test",
    turnId: "turn_test",
    providerId: "acp-opencode",
    providerThreadId: "session",
    providerRequestId: "req",
    createdAt: 1,
    status: "pending",
    statusReason: null,
    resolvedAt: null,
    resolution: null,
    payload: {
      kind: "approval",
      reason: null,
      availableDecisions: ["allow_once", "deny"],
      subject: {
        kind: "command",
        command: "npm test",
        cwd: "/work",
        itemId: "tool1",
        sessionGrant: null,
        actions: [],
      },
    },
  };
}
export function events(): Event[] {
  return [
    {
      seq: 1,
      type: "client/turn/requested",
      data: {
        requestId: "creq1",
        initiator: "user",
        senderThreadId: null,
        execution: { permissionMode: "accept-edits" },
        input: [{ type: "text", text: "Fix the parser and run tests." }],
      },
      scope: { kind: "thread" },
    },
    {
      seq: 2,
      type: "turn/input/accepted",
      data: { clientRequestId: "creq1" },
      scope: { kind: "turn", turnId: "turn_test" },
    },
  ] as Event[];
}

export function eventPage(
  history: Event[],
  args: Parameters<PluginBbSdk["threads"]["events"]["list"]>[0],
): Event[] {
  let selected = history.filter(
    (e) =>
      (!args.types || (args.types as readonly string[]).includes(e.type)) &&
      (!args.beforeSeq || e.seq < Number(args.beforeSeq)) &&
      (!args.afterSeq || e.seq > Number(args.afterSeq)),
  );
  selected = [...selected].sort((a, b) =>
    args.order === "desc" ? b.seq - a.seq : a.seq - b.seq,
  );
  return selected.slice(0, Number(args.limit ?? 100));
}
