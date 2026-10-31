import { describe, it, expect, vi } from "vitest";
import {
  createFakeSdk,
  makeThreadResponse,
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
} from "@get-bb/plugin-sdk/testing";
import { Engine, type Store, type Record } from "./engine.js";
import { approval, buildContext } from "./context.js";
import type {
  Config,
  Interaction,
  Event,
  Decision,
  ReviewInput,
} from "./types.js";
import plugin from "./server.js";
import { interaction, events, eventPage } from "./test-fixtures.js";
const config: Config = {
  threadId: "thr_test",
  reviewer: "lmstudio/qwen3-coder-next",
  endpoint: "http://127.0.0.1:1234/v1",
  observe: false,
  timeoutMs: 1000,
  revision: "one",
};
function setup(
  infer: (
    config: Config,
    input: import("./types.js").ReviewInput,
    signal: AbortSignal,
  ) => Promise<Decision> = vi.fn(async (): Promise<Decision> => ({
    decision: "approve",
    rationale: "Tests are authorized.",
  })),
) {
  let enabled: Config | undefined = { ...config };
  let item = interaction();
  let history = events();
  const rows = new Map<string, Record>();
  const store: Store = {
    config: () => enabled,
    configs: () => (enabled ? [enabled] : []),
    get: (id) => rows.get(id),
    put: (r) => {
      rows.set(r.id, r);
    },
  };
  const resolve = vi.fn(async () => {
    item = { ...item, status: "resolved" };
    return item;
  });
  const { sdk, harness: sdkHarness } = createFakeSdk({
    pluginId: "auto-approver",
    overrides: {
      threads: {
        get: async () =>
          makeThreadResponse({
            id: "thr_test",
            providerId: "acp-opencode",
            status: "active",
          }),
        events: { list: async (args) => eventPage(history, args) },
        interactions: {
          list: async () => [structuredClone(item)],
          get: async () => structuredClone(item),
          resolve,
        },
      },
    },
  });
  const engine = new Engine(sdk, store, () => {}, infer);
  return {
    engine,
    store,
    rows,
    infer,
    resolve,
    setConfig: (v: Config | undefined) => {
      enabled = v;
    },
    setItem: (v: Interaction) => {
      item = v;
    },
    setHistory: (v: Event[]) => {
      history = v;
    },
    sdk,
    sdkHarness,
  };
}

describe("authorization lifecycle", () => {
  it("approves once and never grants a session permission", async () => {
    const s = setup();
    await s.engine.scan("thr_test");
    await s.engine.scan("thr_test");
    expect(s.resolve).toHaveBeenCalledExactlyOnceWith({
      threadId: "thr_test",
      interactionId: "int_test",
      resolution: { decision: "allow_once", grantedPermissions: null },
    });
    expect(s.store.get("int_test")?.state).toBe("approved");
  });
  it("leaves an unenabled thread untouched", async () => {
    const s = setup();
    s.setConfig(undefined);
    await s.engine.scan("thr_test");
    expect(s.infer).not.toHaveBeenCalled();
    expect(s.resolve).not.toHaveBeenCalled();
  });
  it("records observation and abstention without resolution", async () => {
    for (const abstain of [false, true]) {
      const s = setup(
        vi.fn(async (): Promise<Decision> => ({
          decision: abstain ? "abstain" : "approve",
          rationale: "Decision reason",
        })),
      );
      s.setConfig({ ...config, observe: true });
      await s.engine.scan("thr_test");
      expect(s.resolve).not.toHaveBeenCalled();
      expect(s.store.get("int_test")?.state).toBe(
        abstain ? "abstained" : "observed",
      );
    }
  });
  it.each([
    "cancel",
    "manual",
    "payload",
    "disable",
    "config",
    "context",
    "dispose",
  ])("ignores a late decision after %s", async (change) => {
    let finish!: (d: Decision) => void;
    let started!: () => void;
    const ready = new Promise<void>((r) => {
      started = r;
    });
    const s = setup(
      vi.fn(() => {
        started();
        return new Promise<Decision>((r) => {
          finish = r;
        });
      }),
    );
    const running = s.engine.scan("thr_test");
    await ready;
    if (change === "cancel")
      s.setItem({ ...interaction(), status: "interrupted" });
    if (change === "manual")
      s.setItem({ ...interaction(), status: "resolved" });
    if (change === "payload") {
      const item = interaction();
      if (
        item.payload.kind === "approval" &&
        item.payload.subject.kind === "command"
      )
        item.payload.subject.command = "trash /work";
      s.setItem(item);
    }
    if (change === "disable") {
      s.setConfig(undefined);
      s.engine.cancel("thr_test");
    }
    if (change === "config") s.setConfig({ ...config, revision: "two" });
    if (change === "context") {
      const h = events();
      const steer = structuredClone(h[0]);
      steer.seq = 3;
      if (steer.type === "client/turn/requested") {
        steer.data.requestId = "steer";
        steer.data.input = [
          { type: "text", text: "Stop. Do not run tests.", mentions: [] },
        ];
      }
      s.setHistory([...h, steer]);
    }
    if (change === "dispose") s.engine.dispose();
    finish({ decision: "approve", rationale: "Authorized" });
    await running;
    expect(s.resolve).not.toHaveBeenCalled();
  });
  it("coalesces concurrent duplicate events", async () => {
    const s = setup();
    await Promise.all([
      s.engine.scan("thr_test"),
      s.engine.scan("thr_test"),
      s.engine.scan("thr_test"),
    ]);
    expect(s.infer).toHaveBeenCalledTimes(1);
    expect(s.resolve).toHaveBeenCalledTimes(1);
  });
  it("recovers unfinished inference after restart, but never replays approval intent", async () => {
    const s = setup();
    s.rows.set("int_test", {
      id: "int_test",
      threadId: "thr_test",
      fingerprint: "x",
      state: "reviewing",
      rationale: "start",
      updatedAt: 1,
    });
    await s.engine.scan("thr_test");
    expect(s.resolve).toHaveBeenCalledTimes(1);
    s.setItem(interaction());
    s.rows.set("int_test", {
      ...s.rows.get("int_test")!,
      state: "approval-intent",
    });
    const restarted = new Engine(s.sdk, s.store, () => {}, s.infer);
    await restarted.scan("thr_test");
    expect(s.resolve).toHaveBeenCalledTimes(1);
  });
  it("records reviewer failure and does not hammer or approve", async () => {
    const s = setup(
      vi.fn(async () => {
        throw new Error("timeout");
      }),
    );
    await s.engine.scan("thr_test");
    await s.engine.scan("thr_test");
    expect(s.resolve).not.toHaveBeenCalled();
    expect(s.infer).toHaveBeenCalledTimes(1);
    expect(s.store.get("int_test")?.state).toBe("failed");
  });
  it("does not replay an approval when its network result is lost", async () => {
    const s = setup();
    s.resolve.mockImplementation(async () => {
      throw new Error("network lost");
    });
    await s.engine.scan("thr_test");
    await s.engine.scan("thr_test");
    expect(s.resolve).toHaveBeenCalledTimes(1);
    expect(s.store.get("int_test")?.state).toBe("approval-intent");
  });
});
describe("context provenance and mode", () => {
  it.each(["full", "auto"])("does not review %s mode", async (mode) => {
    const s = setup();
    const h = events();
    if (h[0].type === "client/turn/requested")
      h[0].data.execution.permissionMode = mode as "full";
    s.setHistory(h);
    await s.engine.scan("thr_test");
    expect(s.infer).not.toHaveBeenCalled();
    expect(s.resolve).not.toHaveBeenCalled();
  });
  it("does not promote agent messages or tool output into human authority", () => {
    const h = events();
    if (h[0].type === "client/turn/requested") h[0].data.initiator = "agent";
    expect(() => buildContext(h, interaction())).toThrow("human request");
  });
  it("does not approve when current-turn acceptance is missing", () => {
    expect(() => buildContext(events().slice(0, 1), interaction())).toThrow(
      "accepted request",
    );
  });
  it("leaves unsupported requests, expired approvals and other providers alone", () => {
    const i = interaction();
    expect(approval({ ...i, providerId: "codex" } as Interaction)).toBeNull();
    expect(approval({ ...i, expiresAt: 1 })).toBeNull();
    if (i.payload.kind === "approval")
      i.payload.availableDecisions = ["allow_for_session"];
    expect(approval(i)).toBeNull();
  });
  it("refuses oversized human context without silently truncating it", () => {
    const h = events();
    if (h[0].type === "client/turn/requested")
      h[0].data.input = [
        { type: "text", text: "x".repeat(100000), mentions: [] },
      ];
    expect(() => buildContext(h, interaction())).toThrow("96 KiB");
  });
});
describe("real plugin harness", () => {
  it("keeps opt-in state across reload and validates CLI boundaries", async () => {
    let { bb, harness } = createFakePluginHost({
      pluginId: "auto-approver",
      sdk: {
        threads: {
          get: async () =>
            makeThreadResponse({ id: "thr_test", providerId: "acp-opencode" }),
        },
      },
    });
    await plugin(bb);
    const initial = await harness.behavior.runCli(["status"]);
    expect(initial).toMatchObject({ exitCode: 0 });
    expect(initial.stdout).toContain("enabled");
    expect(JSON.parse(initial.stdout!).enabled).toEqual([]);
    expect(
      (await harness.behavior.runCli(["enable", "thr_test", "--observe"]))
        .exitCode,
    ).toBe(0);
    ({ bb, harness } = await harness.lifecycle.reload(plugin));
    expect(
      JSON.parse((await harness.behavior.runCli(["status"])).stdout!).enabled[0]
        .observe,
    ).toBe(true);
    expect(
      (
        await harness.behavior.runCli([
          "enable",
          "thr_test",
          "--endpoint",
          "https://example.com/v1",
        ])
      ).exitCode,
    ).not.toBe(0);
    expect(
      (
        await harness.behavior.runCli([
          "enable",
          "thr_test",
          "--timeout-ms",
          "0",
        ])
      ).exitCode,
    ).not.toBe(0);
    await harness.behavior.runCli(["disable", "thr_test"]);
    expect(
      JSON.parse((await harness.behavior.runCli(["status"])).stdout!).enabled,
    ).toEqual([]);
    await harness.lifecycle.dispose();
  });
  it("uses only public SDK imports", async () => {
    const report = await experimental_scanPublicSdkOnly(import.meta.dirname);
    expect(report.violations).toEqual([]);
    expect(report.privateDependencies).toEqual([]);
  });
});

describe("review recovery regressions", () => {
  it("automatically resumes after an unaccepted steer settles without terminal failure", async () => {
    const infer = vi.fn(
      async (
        _config: Config,
        _input: import("./types.js").ReviewInput,
        _signal: AbortSignal,
      ): Promise<Decision> => ({
        decision: "abstain",
        rationale: "New manual-only restriction",
      }),
    );
    const s = setup(infer);
    const h = events();
    const steer = structuredClone(h[0]);
    steer.seq = 3;
    if (steer.type === "client/turn/requested") {
      steer.data.requestId = "steer";
      steer.data.input = [
        { type: "text", text: "Wait for manual approval", mentions: [] },
      ];
    }
    s.setHistory([...h, steer]);
    await s.engine.scan("thr_test");
    await s.engine.scan("thr_test");
    expect(infer).not.toHaveBeenCalled();
    expect(s.store.get("int_test")?.state).toBe("waiting-input");
    const acceptance = structuredClone(h[1]);
    acceptance.seq = 4;
    if (acceptance.type === "turn/input/accepted")
      acceptance.data.clientRequestId = "steer";
    s.setHistory([...h, steer, acceptance]);
    await s.engine.scan("thr_test");
    expect(infer).toHaveBeenCalledTimes(1);
    expect(infer.mock.calls[0][1].userRequests.at(-1)?.text).toContain(
      "manual approval",
    );
    expect(s.store.get("int_test")?.state).toBe("abstained");
    expect(s.resolve).not.toHaveBeenCalled();
  });
  it("contains a transient configuration read failure and can review the next event", async () => {
    const s = setup();
    const spy = vi.spyOn(s.store, "config").mockImplementationOnce(() => {
      throw new Error("temporary storage issue");
    });
    await expect(s.engine.scan("thr_test")).resolves.toBeUndefined();
    await s.engine.scan("thr_test");
    expect(s.resolve).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
  it("marks a final context-read failure stale", async () => {
    const s = setup();
    const list = s.sdk.threads.events.list;
    s.sdkHarness.stub(
      "threads.events.list",
      (args: Parameters<typeof list>[0]) => {
        if (args.afterSeq) throw new Error("recheck unavailable");
        return Promise.resolve(eventPage(events(), args));
      },
    );
    await s.engine.scan("thr_test");
    expect(s.store.get("int_test")?.state).toBe("stale");
    expect(s.resolve).not.toHaveBeenCalled();
  });
  it("continues reviewing after the recovery service crashes and restarts", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  decision: "approve",
                  rationale: "Authorized tests",
                }),
              },
            },
          ],
        }),
      ),
    );
    const { bb, harness } = createFakePluginHost({
      pluginId: "auto-approver",
      sdk: {
        threads: {
          get: async () =>
            makeThreadResponse({
              id: "thr_test",
              providerId: "acp-opencode",
              status: "active",
            }),
          events: { list: async (args) => eventPage(events(), args) },
          interactions: {
            list: async () => [interaction()],
            get: async () => interaction(),
          },
        },
      },
    });
    try {
      await plugin(bb);
      await harness.behavior.runCli(["enable", "thr_test", "--observe"]);
      const db = bb.storage.database();
      const prepare = vi.spyOn(db, "prepare").mockImplementationOnce(() => {
        throw new Error("transient database failure");
      });
      const failed = harness.behavior.runService("recover-pending");
      await expect(failed.done).rejects.toThrow("transient database failure");
      prepare.mockRestore();
      failed.controller.abort();
      const restarted = harness.behavior.runService("recover-pending");
      await vi.waitFor(async () => {
        const status = JSON.parse(
          (await harness.behavior.runCli(["status"])).stdout!,
        );
        expect(status.reviews[0]?.state).toBe("observed");
      });
      restarted.controller.abort();
      await restarted.done;
    } finally {
      await harness.lifecycle.dispose();
      fetcher.mockRestore();
    }
  });
});
