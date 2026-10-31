import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { Engine, type Record, type Store } from "./engine.js";
import { localEndpoint, modelId } from "./reviewer.js";
import type { Config } from "./types.js";
import { parseConfig } from "./config.js";

export default function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    "CREATE TABLE configs (threadId TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "CREATE TABLE reviews (id TEXT PRIMARY KEY, threadId TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL, rationale TEXT NOT NULL, updatedAt INTEGER NOT NULL)",
    "CREATE INDEX reviews_thread ON reviews(threadId, updatedAt)",
  ]);
  const decode = (row: { value: string } | undefined): Config | undefined => {
    if (!row) return undefined;
    try {
      return parseConfig(JSON.parse(row.value));
    } catch {
      bb.log.warn(
        "Invalid stored opt-in ignored; re-enable this thread to replace it.",
      );
      return undefined;
    }
  };
  const store: Store = {
    config(threadId) {
      const row = db
        .prepare("SELECT value FROM configs WHERE threadId = ?")
        .get(threadId) as { value: string } | undefined;
      return decode(row);
    },
    configs() {
      return (
        db.prepare("SELECT value FROM configs").all() as { value: string }[]
      )
        .map(decode)
        .filter((config): config is Config => !!config);
    },
    get(id) {
      return db.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as
        Record | undefined;
    },
    put(row) {
      db.prepare(
        "INSERT OR REPLACE INTO reviews (id,threadId,fingerprint,state,rationale,updatedAt) VALUES (@id,@threadId,@fingerprint,@state,@rationale,@updatedAt)",
      ).run(row);
    },
  };
  const engine = new Engine(bb.sdk, store, (message) => bb.log.info(message));
  bb.onDispose(() => engine.dispose());
  bb.events.on("interaction.pending", ({ interaction }) =>
    engine.scan(interaction.threadId),
  );
  for (const event of [
    "thread.archived",
    "thread.deleted",
    "thread.failed",
    "thread.idle",
  ] as const)
    bb.events.on(event, ({ thread }) => engine.cancel(thread.id));
  bb.background.service("recover-pending", {
    async start(signal) {
      try {
        while (!signal.aborted) {
          // Only opted-in threads are read; no global thread or interaction scan.
          for (const config of store.configs()) {
            if (signal.aborted) break;
            await engine.scan(config.threadId);
          }
          await delay(5000, undefined, { signal });
        }
      } finally {
        engine.dispose();
      }
    },
  });
  const positionals = [
    { name: "thread", description: "Exact OpenCode thread ID", required: true },
  ] as const;
  const json = (value: unknown) => ({
    exitCode: 0,
    stdout: JSON.stringify(value, null, 2),
  });
  bb.cli.register(
    defineCli({
      name: "auto-approver",
      summary: "Opt-in local review of OpenCode approvals (default off)",
      commands: {
        enable: cliCommand({
          summary: "Enable review for one thread; requires accept-edits",
          positionals,
          options: {
            reviewer: {
              type: "string",
              default: "lmstudio/qwen3-coder-next",
              description: "LM Studio model ID (lmstudio/ prefix is optional)",
            },
            endpoint: {
              type: "string",
              default: "http://127.0.0.1:1234/v1",
              description: "Loopback LM Studio OpenAI endpoint; no redirects",
            },
            observe: {
              type: "boolean",
              description: "Record proposed decisions without approving",
            },
            "timeout-ms": {
              type: "integer",
              min: 1000,
              max: 120000,
              default: 45000,
              description: "Inference deadline, 1,000–120,000 milliseconds",
            },
          },
          async run(input) {
            const threadId = input.positionals.thread;
            const thread = await bb.sdk.threads.get({ threadId });
            if (thread.providerId !== "acp-opencode")
              throw new Error("Only acp-opencode threads are supported");
            const endpoint = localEndpoint(input.options.endpoint);
            modelId(input.options.reviewer);
            const timeoutMs = input.options["timeout-ms"];
            if (
              !Number.isInteger(timeoutMs) ||
              timeoutMs < 1000 ||
              timeoutMs > 120000
            )
              throw new Error(
                "timeout-ms must be an integer from 1,000 to 120,000",
              );
            const config: Config = {
              threadId,
              reviewer: input.options.reviewer,
              endpoint,
              observe: input.options.observe ?? false,
              timeoutMs,
              revision: randomUUID(),
            };
            engine.cancel(threadId);
            db.prepare(
              "INSERT OR REPLACE INTO configs (threadId,value) VALUES (?,?)",
            ).run(threadId, JSON.stringify(config));
            return json({
              ...config,
              note: "Use accept-edits in the BB permission picker, or pass --permission-mode accept-edits on your next bb thread tell. Other modes are left untouched and will not be reviewed. Existing terminal decisions require retry; approval intents cannot be retried.",
            });
          },
        }),
        disable: cliCommand({
          summary: "Disable one thread and cancel its in-flight inference",
          positionals,
          async run(input) {
            engine.cancel(input.positionals.thread);
            db.prepare("DELETE FROM configs WHERE threadId = ?").run(
              input.positionals.thread,
            );
            return json({ threadId: input.positionals.thread, enabled: false });
          },
        }),
        status: cliCommand({
          summary:
            "Show enabled threads and the 50 most recent decision records",
          async run() {
            return json({
              enabled: store.configs().slice(0, 200),
              note: "At most 200 enabled threads and 50 reviews are shown.",
              reviews: db
                .prepare(
                  "SELECT * FROM reviews ORDER BY updatedAt DESC LIMIT 50",
                )
                .all(),
            });
          },
        }),
        retry: cliCommand({
          summary:
            "Retry a pending failed/abstained/observed/stale request once",
          positionals: [
            ...positionals,
            {
              name: "interaction",
              description: "Pending interaction ID",
              required: true,
            },
          ],
          async run(input) {
            const threadId = input.positionals.thread;
            const id = input.positionals.interaction;
            if (!store.config(threadId))
              throw new Error("Enable this thread first");
            const item = await bb.sdk.threads.interactions.get({
              threadId,
              interactionId: id,
            });
            const row = store.get(id);
            if (
              item.status !== "pending" ||
              (row &&
                !["failed", "abstained", "observed", "stale"].includes(
                  row.state,
                ))
            )
              throw new Error(
                "Only a pending terminal review without an approval attempt may be retried",
              );
            db.prepare("DELETE FROM reviews WHERE id = ? AND threadId = ?").run(
              id,
              threadId,
            );
            await engine.scan(threadId);
            return json(
              store.get(id) ?? { note: "Queued for the recovery sweep" },
            );
          },
        }),
      },
    }),
  );
}
