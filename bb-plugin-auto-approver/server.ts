import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { Engine, type Record, type Store } from "./engine.js";
import type { Config } from "./types.js";
import { parseConfig } from "./config.js";

export default function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    "CREATE TABLE configs (threadId TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "CREATE TABLE reviews (id TEXT PRIMARY KEY, threadId TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL, rationale TEXT NOT NULL, updatedAt INTEGER NOT NULL)",
    "CREATE INDEX reviews_thread ON reviews(threadId, updatedAt)",
  ]);
  const warnedInvalid = new Set<string>();
  const decode = (
    row: { threadId: string; value: string } | undefined,
  ): Config | undefined => {
    if (!row) return undefined;
    try {
      const config = parseConfig(JSON.parse(row.value));
      if (config.threadId !== row.threadId)
        throw new Error("Stored opt-in thread mismatch");
      warnedInvalid.delete(row.threadId);
      return config;
    } catch {
      if (!warnedInvalid.has(row.threadId)) {
        warnedInvalid.add(row.threadId);
        bb.log.warn(
          `Invalid stored opt-in for ${row.threadId} ignored; re-enable that thread to replace it.`,
        );
      }
      return undefined;
    }
  };
  const forget = (threadId: string) => {
    db.prepare("DELETE FROM configs WHERE threadId = ?").run(threadId);
    warnedInvalid.delete(threadId);
  };
  const store: Store = {
    forget,
    config(threadId) {
      const row = db
        .prepare("SELECT threadId, value FROM configs WHERE threadId = ?")
        .get(threadId) as { threadId: string; value: string } | undefined;
      return decode(row);
    },
    configs() {
      return (
        db.prepare("SELECT threadId, value FROM configs").all() as {
          threadId: string;
          value: string;
        }[]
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
  bb.agents.configure((context) => {
    if (
      context.provider.id !== "acp-opencode" ||
      !store.config(context.thread.id)
    )
      return { tools: [], skills: [] };
    return {
      tools: [],
      skills: [],
      instructions:
        "Local approval review is enabled for this thread. BB's ACP bridge may omit the per-command working directory. For proposed POSIX shell operations intended for automatic review, establish the actual intended directory in the command itself: begin with cd -- '/absolute/intended/directory' && followed by the complete operation. Choose the directory from the real task context, never guess or copy a human-requested path without checking your intended target. This exposes the directory for review; it does not grant authorization. Preserve the user's restrictions and manual-only decisions. Do not repackage a pending operation to bypass manual review. If a literal prefix is unsuitable, leave the request for manual approval.",
    };
  });
  bb.events.on("interaction.pending", ({ interaction }) =>
    engine.scan(interaction.threadId),
  );
  for (const event of ["thread.archived", "thread.deleted"] as const)
    bb.events.on(event, ({ thread }) => {
      engine.cancel(thread.id);
      forget(thread.id);
    });
  for (const event of ["thread.failed", "thread.idle"] as const)
    bb.events.on(event, ({ thread }) => engine.cancel(thread.id));
  bb.background.service("recover-pending", {
    async start(signal) {
      try {
        while (!signal.aborted) {
          for (const config of store.configs()) {
            if (signal.aborted) break;
            void engine.scan(config.threadId);
          }
          await delay(5000, undefined, { signal });
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
      // A service run may be restarted without reloading the plugin. Only the
      // plugin's onDispose hook owns permanent engine disposal.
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
            environment: {
              type: "string",
              description:
                "Human-supplied trusted services, accounts/workspaces and audiences; no secrets (max 8,000 bytes). Kept from the thread's current setting when omitted; pass '' to clear",
            },
            reviewer: {
              type: "string",
              description:
                "LM Studio model ID (lmstudio/ prefix is optional); default lmstudio/qwen3.8-27b-mlx, or the thread's current setting",
            },
            endpoint: {
              type: "string",
              description:
                "Loopback LM Studio OpenAI endpoint, no redirects; default http://127.0.0.1:1234/v1, or the thread's current setting",
            },
            observe: {
              type: "boolean",
              description:
                "Record proposed decisions without approving (the default for a new opt-in); stays on until --live",
            },
            live: {
              type: "boolean",
              description:
                "Approve authorized operations automatically; required to leave observation, including on a new opt-in",
            },
            "timeout-ms": {
              type: "integer",
              min: 1000,
              max: 180000,
              description:
                "Inference deadline, 1,000–180,000 milliseconds; default 180,000, or the thread's current setting",
            },
          },
          async run(input) {
            const threadId = input.positionals.thread;
            const thread = await bb.sdk.threads.get({ threadId });
            if (thread.providerId !== "acp-opencode")
              throw new Error("Only acp-opencode threads are supported");
            if (thread.archivedAt || thread.deletedAt)
              throw new Error("Unarchive this thread before enabling review");
            // Re-enabling (for example observe -> automatic) keeps settings the
            // human doesn't repeat, so observations keep predicting live behavior.
            // Observation is sticky too: leaving it takes an explicit --live, so
            // re-enabling to change one setting never starts live approval.
            if (input.options.live && input.options.observe)
              throw new Error("Pass either --observe or --live, not both");
            const current = store.config(threadId);
            const config = parseConfig({
              threadId,
              reviewer:
                input.options.reviewer ??
                current?.reviewer ??
                "lmstudio/qwen3.8-27b-mlx",
              endpoint:
                input.options.endpoint ??
                current?.endpoint ??
                "http://127.0.0.1:1234/v1",
              observe: input.options.live
                ? false
                : // An omitted boolean flag arrives as false, not undefined.
                  input.options.observe === true || (current?.observe ?? true),
              timeoutMs:
                input.options["timeout-ms"] ?? current?.timeoutMs ?? 180000,
              revision: randomUUID(),
              environment: input.options.environment ?? current?.environment,
            });
            engine.cancel(threadId);
            db.prepare(
              "INSERT OR REPLACE INTO configs (threadId,value) VALUES (?,?)",
            ).run(threadId, JSON.stringify(config));
            return json({
              ...config,
              note: "Use accept-edits in the BB permission picker, or pass --permission-mode accept-edits on your next bb thread tell. Other modes are left untouched and will not be reviewed. The pending operation must provide its actual cwd or begin with cd -- '/absolute/intended/directory' &&. Opted-in OpenCode agents receive formatting guidance on subsequent configuration passes. Existing terminal decisions require retry; approval intents cannot be retried.",
            });
          },
        }),
        disable: cliCommand({
          summary: "Disable one thread and cancel its in-flight inference",
          positionals,
          async run(input) {
            engine.cancel(input.positionals.thread);
            forget(input.positionals.thread);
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
