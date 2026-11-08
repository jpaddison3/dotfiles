import { createServer } from "node:http";
import { describe, it, expect, vi } from "vitest";
import {
  createFakeSdk,
  makeQueueEntry,
  makePluginAgentConfigurationContext,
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
import type { DisclosureInspector } from "./disclosure.js";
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
  inspect?: DisclosureInspector,
) {
  let enabled: Config | undefined = { ...config };
  let item = interaction();
  let history = events();
  let queued: ReturnType<typeof makeQueueEntry>[] = [];
  const rows = new Map<string, Record>();
  const store: Store = {
    forget: () => {
      enabled = undefined;
    },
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
        queuedMessages: { list: async () => queued },
        interactions: {
          list: async () => [structuredClone(item)],
          get: async () => structuredClone(item),
          resolve,
        },
      },
    },
  });
  const engine = new Engine(sdk, store, () => {}, infer, inspect);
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
    setQueue: (rows: ReturnType<typeof makeQueueEntry>[]) => {
      queued = rows;
    },
    sdk,
    sdkHarness,
  };
}

describe("authorization lifecycle", () => {
  it("supplies configured trust context and independently gathered observations to inference", async () => {
    const facts = {
      source: "harness-read-only" as const,
      files: [],
      repositories: [],
      limitations: ["test observation"],
    };
    const inspect = vi.fn(async () => facts);
    const infer = vi.fn(async (): Promise<Decision> => ({
      decision: "approve",
      rationale: "Within scope",
    }));
    const s = setup(infer, inspect);
    s.setConfig({
      ...config,
      environment: "Our private team workspace is Workspace A.",
    });
    await s.engine.scan("thr_test");
    expect(infer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        environment: "Our private team workspace is Workspace A.",
        disclosureFacts: facts,
      }),
      expect.any(AbortSignal),
    );
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(s.resolve).toHaveBeenCalledOnce();
  });
  it("re-reviews rather than applying an approval when file content or destination facts change", async () => {
    let calls = 0;
    const inspect = vi.fn(async () => ({
      source: "harness-read-only" as const,
      files: [],
      repositories: [],
      limitations: [++calls === 1 ? "version1" : "version2"],
    }));
    const s = setup(undefined, inspect);
    await s.engine.scan("thr_test");
    expect(s.resolve).not.toHaveBeenCalled();
    expect(s.store.get("int_test")?.state).toBe("pending-review");
    await s.engine.scan("thr_test");
    expect(s.resolve).toHaveBeenCalledOnce();
  });
  it("stops re-running inference when facts keep changing and needs an explicit retry", async () => {
    let calls = 0;
    const inspect = vi.fn(async () => ({
      source: "harness-read-only" as const,
      files: [],
      repositories: [],
      limitations: [`version${++calls}`],
    }));
    const s = setup(undefined, inspect);
    for (let i = 0; i < 2; i++) {
      await s.engine.scan("thr_test");
      expect(s.store.get("int_test")?.state).toBe("pending-review");
    }
    await s.engine.scan("thr_test");
    expect(s.store.get("int_test")?.state).toBe("failed");
    await s.engine.scan("thr_test");
    expect(s.infer).toHaveBeenCalledTimes(3);
    expect(s.resolve).not.toHaveBeenCalled();
  });
  it("leaves a context made oversized by disclosure facts for the human without a futile retry", async () => {
    const inspect = vi.fn(async () => ({
      source: "harness-read-only" as const,
      files: [],
      repositories: [],
      limitations: ["x".repeat(100 * 1024)],
    }));
    const s = setup(undefined, inspect);
    await s.engine.scan("thr_test");
    expect(s.infer).not.toHaveBeenCalled();
    expect(s.store.get("int_test")).toMatchObject({
      state: "abstained",
      rationale: expect.stringContaining("Retrying will not help"),
    });
  });
  it("runs the manual-language preflight before gathering disclosure facts", async () => {
    const inspect = vi.fn(async () => undefined);
    const s = setup(undefined, inspect);
    const h = events();
    if (h[0].type === "client/turn/requested")
      h[0].data.input = [
        {
          type: "text",
          text: "Run tests, but I will approve manually.",
          mentions: [],
        },
      ];
    s.setHistory(h);
    await s.engine.scan("thr_test");
    expect(inspect).not.toHaveBeenCalled();
    expect(s.store.get("int_test")?.state).toBe("abstained");
  });
  it("does not start inference if cancellation happens while gathering facts", async () => {
    let release!: () => void;
    const inspect = vi.fn(async () => {
      await new Promise<void>((r) => {
        release = r;
      });
      return undefined;
    });
    const s = setup(undefined, inspect);
    const running = s.engine.scan("thr_test");
    await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());
    s.engine.cancel("thr_test");
    release();
    await running;
    expect(s.infer).not.toHaveBeenCalled();
    expect(s.resolve).not.toHaveBeenCalled();
  });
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
  it("keeps unrepeated settings, including observation, until --live switches to automatic approval", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "auto-approver",
      sdk: {
        threads: {
          get: async () =>
            makeThreadResponse({ id: "thr_test", providerId: "acp-opencode" }),
        },
      },
    });
    await plugin(bb);
    await harness.behavior.runCli([
      "enable",
      "thr_test",
      "--observe",
      "--environment",
      "Private tenant acme on api.example.com",
      "--endpoint",
      "http://127.0.0.1:4321/v1",
      "--timeout-ms",
      "60000",
    ]);
    await harness.behavior.runCli([
      "enable",
      "thr_test",
      "--timeout-ms",
      "90000",
    ]);
    const [stillObserving] = JSON.parse(
      (await harness.behavior.runCli(["status"])).stdout!,
    ).enabled;
    expect(stillObserving).toMatchObject({ observe: true, timeoutMs: 90000 });
    expect(
      (
        await harness.behavior.runCli([
          "enable",
          "thr_test",
          "--observe",
          "--live",
        ])
      ).exitCode,
    ).not.toBe(0);
    await harness.behavior.runCli([
      "enable",
      "thr_test",
      "--live",
      "--timeout-ms",
      "60000",
    ]);
    const [live] = JSON.parse(
      (await harness.behavior.runCli(["status"])).stdout!,
    ).enabled;
    expect(live).toMatchObject({
      observe: false,
      environment: "Private tenant acme on api.example.com",
      endpoint: "http://127.0.0.1:4321/v1",
      timeoutMs: 60000,
      reviewer: "lmstudio/qwen3.8-27b-mlx",
    });
    await harness.behavior.runCli(["disable", "thr_test"]);
    await harness.behavior.runCli(["enable", "thr_test"]);
    expect(
      JSON.parse((await harness.behavior.runCli(["status"])).stdout!).enabled[0]
        .observe,
    ).toBe(true);
    await harness.behavior.runCli(["enable", "thr_test", "--live"]);
    await harness.behavior.runCli(["enable", "thr_test", "--environment", ""]);
    const [cleared] = JSON.parse(
      (await harness.behavior.runCli(["status"])).stdout!,
    ).enabled;
    expect(cleared).not.toHaveProperty("environment");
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
        rationale: "Need more context",
      }),
    );
    const s = setup(infer);
    const h = events();
    const steer = structuredClone(h[0]);
    steer.seq = 3;
    if (steer.type === "client/turn/requested") {
      steer.data.requestId = "steer";
      steer.data.input = [
        { type: "text", text: "Please inspect the tests too", mentions: [] },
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
      "inspect the tests",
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
    const server = createServer((req, res) =>
      res.end(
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
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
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
          queuedMessages: { list: async () => [] },
          interactions: {
            list: async () => [interaction()],
            get: async () => interaction(),
          },
        },
      },
    });
    try {
      await plugin(bb);
      await harness.behavior.runCli([
        "enable",
        "thr_test",
        "--observe",
        "--endpoint",
        endpoint,
      ]);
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
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("cycle 3 safety and recovery", () => {
  it("does not ask the model to guess a missing operation directory", async () => {
    const s = setup();
    const i = interaction();
    if (i.payload.kind === "approval" && i.payload.subject.kind === "command") {
      i.payload.subject.cwd = null;
      i.payload.subject.command = "trash old-build";
    }
    s.setItem(i);
    await s.engine.scan("thr_test");
    expect(s.infer).not.toHaveBeenCalled();
    expect(s.resolve).not.toHaveBeenCalled();
    expect(s.sdkHarness.callsTo("threads.events.list")).toHaveLength(0);
    expect(s.sdkHarness.callsTo("threads.queuedMessages.list")).toHaveLength(0);
    expect(s.store.get("int_test")?.state).toBe("abstained");
  });
  it("pauses a queued human message and resumes when it is removed", async () => {
    const s = setup();
    s.setQueue([
      makeQueueEntry({
        threadId: "thr_test",
        initiator: "user",
        senderThreadId: null,
        sendAt: null,
        waitingOn: { kind: "interaction" },
      }),
    ]);
    await s.engine.scan("thr_test");
    await s.engine.scan("thr_test");
    expect(s.infer).not.toHaveBeenCalled();
    expect(s.store.get("int_test")?.state).toBe("waiting-input");
    expect(s.sdkHarness.callsTo("threads.events.list")).toHaveLength(0);
    s.setQueue([]);
    await s.engine.scan("thr_test");
    expect(s.resolve).toHaveBeenCalledTimes(1);
  });
  it("checks the human queue again after inference", async () => {
    let release!: (d: Decision) => void;
    let start!: () => void;
    const ready = new Promise<void>((r) => {
      start = r;
    });
    const s = setup(() => {
      start();
      return new Promise<Decision>((r) => {
        release = r;
      });
    });
    const running = s.engine.scan("thr_test");
    await ready;
    s.setQueue([
      makeQueueEntry({
        threadId: "thr_test",
        initiator: "user",
        senderThreadId: null,
        sendAt: null,
      }),
    ]);
    release({ decision: "approve", rationale: "authorized" });
    await running;
    expect(s.resolve).not.toHaveBeenCalled();
    expect(s.store.get("int_test")?.state).toBe("waiting-input");
  });
  it("automatically re-reviews changed evidence instead of making it terminal", async () => {
    const s = setup();
    let reads = 0;
    s.sdkHarness.stub(
      "threads.events.list",
      async (args: Parameters<typeof s.sdk.threads.events.list>[0]) => {
        if (
          args.afterSeq &&
          args.types?.includes("item/completed") &&
          ++reads === 1
        )
          return [
            {
              seq: 3,
              type: "item/completed",
              data: {},
              scope: { kind: "turn", turnId: "turn_test" },
            },
          ];
        return eventPage(events(), args);
      },
    );
    await s.engine.scan("thr_test");
    expect(s.store.get("int_test")?.state).toBe("pending-review");
    expect(s.resolve).not.toHaveBeenCalled();
    await s.engine.scan("thr_test");
    expect(s.resolve).toHaveBeenCalledTimes(1);
    expect(s.infer).toHaveBeenCalledTimes(2);
  });
  it("uses only a short authority probe while an unchanged submission is pending", async () => {
    const s = setup();
    const steer = structuredClone(events()[0]);
    steer.seq = 3;
    if (steer.type === "client/turn/requested")
      steer.data.requestId = "waiting";
    s.setHistory([...events(), steer]);
    await s.engine.scan("thr_test");
    const before = s.sdkHarness.callsTo("threads.events.list").length;
    await s.engine.scan("thr_test");
    expect(s.sdkHarness.callsTo("threads.events.list").length - before).toBe(1);
    expect(s.infer).not.toHaveBeenCalled();
  });
  it("removes opt-in for a thread that disappeared while the plugin was down", async () => {
    const s = setup();
    s.sdkHarness.stub("threads.get", async () => {
      throw Object.assign(new Error("gone"), { status: 404 });
    });
    await s.engine.scan("thr_test");
    expect(s.store.config("thr_test")).toBeUndefined();
    expect(s.resolve).not.toHaveBeenCalled();
  });
  it("queues a third thread fairly and never exceeds two concurrent reviewers", async () => {
    const rows = new Map<string, Record>();
    const configs = new Map(
      ["a", "b", "c"].map((threadId) => [threadId, { ...config, threadId }]),
    );
    const store: Store = {
      config: (id) => configs.get(id),
      configs: () => [...configs.values()],
      get: (id) => rows.get(id),
      put: (r) => {
        rows.set(r.id, r);
      },
      forget: (id) => {
        configs.delete(id);
      },
    };
    const item = (threadId: string) => ({
      ...interaction(),
      id: "int_" + threadId,
      threadId,
    });
    const { sdk } = createFakeSdk({
      pluginId: "auto-approver",
      overrides: {
        threads: {
          get: async ({ threadId }) =>
            makeThreadResponse({
              id: threadId,
              providerId: "acp-opencode",
              status: "active",
            }),
          events: { list: async (args) => eventPage(events(), args) },
          queuedMessages: { list: async () => [] },
          interactions: {
            list: async ({ threadId }) => [item(threadId)],
            get: async ({ threadId }) => item(threadId),
            resolve: async ({ threadId }) => ({
              ...item(threadId),
              status: "resolved",
            }),
          },
        },
      },
    });
    const releases = new Map<string, (d: Decision) => void>();
    let concurrent = 0,
      maxConcurrent = 0;
    const infer = vi.fn(async (c: Config) => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      const result = await new Promise<Decision>((r) => {
        releases.set(c.threadId, r);
      });
      concurrent--;
      return result;
    });
    const engine = new Engine(sdk, store, () => {}, infer);
    const work = ["a", "b", "c"].map((id) => engine.scan(id));
    await vi.waitFor(() => expect(infer).toHaveBeenCalledTimes(2));
    releases.get("a")!({ decision: "approve", rationale: "authorized" });
    await vi.waitFor(() => expect(infer).toHaveBeenCalledTimes(3));
    releases.get("b")!({ decision: "approve", rationale: "authorized" });
    releases.get("c")!({ decision: "approve", rationale: "authorized" });
    await Promise.all(work);
    expect(maxConcurrent).toBe(2);
    expect([...rows.values()].map((r) => r.state)).toEqual([
      "approved",
      "approved",
      "approved",
    ]);
  });
  it("forgets archived/deleted opt-ins and warns about an invalid row once per thread", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "auto-approver",
      sdk: {
        threads: {
          get: async () =>
            makeThreadResponse({ id: "thr_test", providerId: "acp-opencode" }),
        },
      },
    });
    try {
      await plugin(bb);
      await harness.behavior.runCli(["enable", "thr_test"]);
      await harness.behavior.emitThreadEvent("thread.archived", {
        thread: makeThreadResponse({ id: "thr_test", archivedAt: 1 }),
      });
      expect(
        JSON.parse((await harness.behavior.runCli(["status"])).stdout!).enabled,
      ).toEqual([]);
      const db = bb.storage.database();
      db.prepare("INSERT INTO configs (threadId,value) VALUES (?,?)").run(
        "thr_broken",
        "{}",
      );
      await harness.behavior.runCli(["status"]);
      await harness.behavior.runCli(["status"]);
      const warnings = harness.logEntries.filter(
        (e) => e.level === "warn" && e.message.includes("thr_broken"),
      );
      expect(warnings).toHaveLength(1);
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});

it("provides directory-format guidance only to opted-in OpenCode threads", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "auto-approver",
    sdk: {
      threads: {
        get: async () =>
          makeThreadResponse({ id: "thr_test", providerId: "acp-opencode" }),
      },
    },
  });
  try {
    await plugin(bb);
    const context = makePluginAgentConfigurationContext();
    context.thread.id = "thr_test";
    context.provider.id = "acp-opencode";
    expect(
      (await harness.behavior.resolveAgentConfiguration(context)).instructions,
    ).toBeNull();
    await harness.behavior.runCli(["enable", "thr_test"]);
    expect(
      (await harness.behavior.resolveAgentConfiguration(context)).instructions,
    ).toContain("cd -- '/absolute/intended/directory' &&");
    expect(
      (await harness.behavior.resolveAgentConfiguration(context)).instructions,
    ).not.toContain("builtin");
    context.provider.id = "codex";
    expect(
      (await harness.behavior.resolveAgentConfiguration(context)).instructions,
    ).toBeNull();
    context.provider.id = "acp-opencode";
    await harness.behavior.runCli(["disable", "thr_test"]);
    expect(
      (await harness.behavior.resolveAgentConfiguration(context)).instructions,
    ).toBeNull();
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("limits each thread job to one review and skips terminal pending records on the next sweep", async () => {
  const s = setup();
  const second = { ...interaction(), id: "second" };
  s.sdkHarness.stub("threads.interactions.list", async () => [
    interaction(),
    second,
  ]);
  s.sdkHarness.stub(
    "threads.interactions.get",
    async ({ interactionId }: { interactionId: string }) =>
      interactionId === "second" ? second : interaction(),
  );
  await s.engine.scan("thr_test");
  expect(s.infer).toHaveBeenCalledTimes(1);
  expect(s.rows.get("int_test")?.state).toBe("approved");
  expect(s.rows.has("second")).toBe(false);
  await s.engine.scan("thr_test");
  expect(s.infer).toHaveBeenCalledTimes(2);
  expect(s.rows.get("second")?.state).toBe("approved");
});

it("cancels an unstarted queued job without reading that thread", async () => {
  const releases = new Map<string, () => void>();
  const started: string[] = [];
  const { sdk } = createFakeSdk({
    pluginId: "auto-approver",
    overrides: {
      threads: {
        get: async ({ threadId }) => {
          started.push(threadId);
          await new Promise<void>((r) => {
            releases.set(threadId, r);
          });
          return makeThreadResponse({
            id: threadId,
            providerId: "acp-opencode",
            status: "idle",
          });
        },
      },
    },
  });
  const store: Store = {
    config: (id) => ({ ...config, threadId: id }),
    configs: () => [],
    get: () => undefined,
    put: () => {},
    forget: () => {},
  };
  const engine = new Engine(sdk, store, () => {});
  const first = engine.scan("a"),
    second = engine.scan("b"),
    third = engine.scan("c");
  await vi.waitFor(() => expect(started).toEqual(["a", "b"]));
  engine.cancel("c");
  await third;
  releases.get("a")!();
  releases.get("b")!();
  await Promise.all([first, second]);
  expect(started).toEqual(["a", "b"]);
});

it("pauses exhausted human input without inference and resumes only after it is cleared", async () => {
  const s = setup();
  s.setQueue([
    makeQueueEntry({
      threadId: "thr_test",
      initiator: "user",
      senderThreadId: null,
      sendAt: null,
      state: "failed_exhausted",
    }),
  ]);
  await s.engine.scan("thr_test");
  expect(s.resolve).not.toHaveBeenCalled();
  expect(s.infer).not.toHaveBeenCalled();
  expect(s.store.get("int_test")?.state).toBe("waiting-input");
  await s.engine.scan("thr_test");
  expect(s.infer).not.toHaveBeenCalled();
  s.setQueue([]);
  await s.engine.scan("thr_test");
  expect(s.resolve).toHaveBeenCalledTimes(1);
});
it("keeps waiting-input recoverable through a temporary queue probe failure", async () => {
  const s = setup();
  s.setQueue([
    makeQueueEntry({
      threadId: "thr_test",
      initiator: "user",
      senderThreadId: null,
      sendAt: null,
    }),
  ]);
  await s.engine.scan("thr_test");
  s.sdkHarness.stub("threads.queuedMessages.list", async () => {
    throw new Error("temporary SDK outage");
  });
  await s.engine.scan("thr_test");
  expect(s.store.get("int_test")?.state).toBe("waiting-input");
  expect(s.resolve).not.toHaveBeenCalled();
  s.sdkHarness.stub("threads.queuedMessages.list", async () => []);
  await s.engine.scan("thr_test");
  expect(s.resolve).toHaveBeenCalledTimes(1);
});
it("marks native execution settings unknown in the production inference envelope", async () => {
  const s = setup();
  await s.engine.scan("thr_test");
  const input = vi.mocked(s.infer).mock.calls[0][1];
  expect(input.executionContext?.nativeExecutionSettings).toBe("unavailable");
});

it("recovers before inference but stops retrying an expensive selective validation failure", async () => {
  const s = setup();
  s.sdkHarness.stub("threads.queuedMessages.list", async () => {
    throw Object.assign(new Error("Service unavailable"), { status: 503 });
  });
  await s.engine.scan("thr_test");
  expect(s.store.get("int_test")?.state).toBe("pending-review");
  expect(s.infer).not.toHaveBeenCalled();
  s.sdkHarness.stub("threads.queuedMessages.list", async () => []);
  s.sdkHarness.stub("threads.interactions.get", async () => {
    throw Object.assign(new Error("Service unavailable"), { status: 503 });
  });
  await s.engine.scan("thr_test");
  expect(s.store.get("int_test")?.state).toBe("failed");
  expect(s.store.get("int_test")?.rationale).toContain(
    "explicit retry required",
  );
  for (let i = 0; i < 5; i++) await s.engine.scan("thr_test");
  expect(s.infer).toHaveBeenCalledTimes(1);
  expect(s.resolve).not.toHaveBeenCalled();
  s.sdkHarness.stub("threads.interactions.get", async () => interaction());
  s.rows.delete("int_test"); // Explicit retry clears a terminal row via the CLI.
  await s.engine.scan("thr_test");
  expect(s.resolve).toHaveBeenCalledTimes(1);
  expect(s.infer).toHaveBeenCalledTimes(2);
});

it("keeps reviewer transport failures terminal until explicit retry", async () => {
  const s = setup(
    vi.fn(async () => {
      throw Object.assign(new Error("Reviewer refused connection"), {
        code: "ECONNREFUSED",
      });
    }),
  );
  await s.engine.scan("thr_test");
  await s.engine.scan("thr_test");
  expect(s.store.get("int_test")?.state).toBe("failed");
  expect(s.infer).toHaveBeenCalledTimes(1);
  expect(s.resolve).not.toHaveBeenCalled();
});

it("handles cyclic SDK error causes without leaving a recovering review", async () => {
  const s = setup();
  const a = new Error("a") as Error & { cause?: unknown };
  const b = new Error("b") as Error & { cause?: unknown };
  a.cause = b;
  b.cause = a;
  s.sdkHarness.stub("threads.queuedMessages.list", async () => {
    throw a;
  });
  await s.engine.scan("thr_test");
  expect(s.store.get("int_test")?.state).toBe("failed");
  expect(s.infer).not.toHaveBeenCalled();
  expect(s.resolve).not.toHaveBeenCalled();
});

it("cannot apply an approval when exhausted human input appears during inference", async () => {
  const infer = vi.fn(async (): Promise<Decision> => {
    s.setQueue([
      makeQueueEntry({
        threadId: "thr_test",
        initiator: "user",
        senderThreadId: null,
        sendAt: null,
        state: "failed_exhausted",
        createdAt: 1,
        updatedAt: 3000,
        content: [
          {
            type: "text",
            text: "Stop until I explicitly confirm",
            mentions: [],
          },
        ],
      }),
    ]);
    return {
      decision: "approve",
      rationale: "The earlier accepted instruction authorized this",
    };
  });
  const s = setup(infer);
  await s.engine.scan("thr_test");
  expect(s.store.get("int_test")?.state).toBe("waiting-input");
  expect(s.resolve).not.toHaveBeenCalled();
  await s.engine.scan("thr_test");
  expect(infer).toHaveBeenCalledTimes(1);
  expect(s.resolve).not.toHaveBeenCalled();
});

it("keeps a reserved manual card decision outside model authority after accepted chat confirmation", async () => {
  const s = setup();
  const history = events();
  if (history[0].type === "client/turn/requested")
    history[0].data.input = [
      {
        type: "text",
        text: "Propose this operation; I will approve manually on the approval card.",
        mentions: [],
      },
    ];
  const confirmation = structuredClone(history[0]);
  confirmation.seq = 3;
  if (confirmation.type === "client/turn/requested") {
    confirmation.data.requestId = "confirmation";
    confirmation.data.input = [
      {
        type: "text",
        text: "This is my confirmation: run it now.",
        mentions: [],
      },
    ];
  }
  const acceptedConfirmation = structuredClone(history[1]);
  acceptedConfirmation.seq = 4;
  if (acceptedConfirmation.type === "turn/input/accepted")
    acceptedConfirmation.data.clientRequestId = "confirmation";
  s.setHistory([...history, confirmation, acceptedConfirmation]);
  await s.engine.scan("thr_test");
  expect(s.infer).not.toHaveBeenCalled();
  expect(s.resolve).not.toHaveBeenCalled();
  expect(s.store.get("int_test")?.state).toBe("abstained");
});
it("stops re-running inference when new tool output keeps arriving during review", async () => {
  const s = setup();
  s.sdkHarness.stub(
    "threads.events.list",
    async (args: Parameters<typeof s.sdk.threads.events.list>[0]) => {
      if (args.afterSeq && args.types?.includes("item/completed"))
        return [
          {
            seq: 99,
            type: "item/completed",
            data: {},
            scope: { kind: "turn", turnId: "turn_test" },
          } as Event,
        ];
      return eventPage(events(), args);
    },
  );
  for (let i = 0; i < 5; i++) {
    await s.engine.scan("thr_test");
    expect(s.store.get("int_test")?.state).toBe("pending-review");
  }
  await s.engine.scan("thr_test");
  expect(s.store.get("int_test")?.state).toBe("failed");
  await s.engine.scan("thr_test");
  expect(s.infer).toHaveBeenCalledTimes(6);
  expect(s.resolve).not.toHaveBeenCalled();
});
