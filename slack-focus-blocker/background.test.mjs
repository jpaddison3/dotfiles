import assert from "node:assert/strict";
import test from "node:test";
import { MINUTE } from "./focus.mjs";

function event() {
  return { addListener(listener) { this.fire = listener; } };
}

test("the shortcut starts once, redirects existing Slack tabs and schedules a fallback", async t => {
  const slack = "https://app.slack.com/client/T/C?thread=123&x=1#reply";
  const updates = [];
  const storage = {};
  const alarm = {};
  const badges = [];
  const runtime = {
    onInstalled: event(), onStartup: event(), onMessage: event(),
    getURL: path => "chrome-extension://test/" + path,
  };
  const commands = { onCommand: event() };
  globalThis.chrome = {
    runtime, commands,
    webNavigation: { onBeforeNavigate: event() },
    storage: { local: {
      get: async () => storage,
      set: async data => Object.assign(storage, data),
    } },
    tabs: {
      onCreated: event(), onReplaced: event(), onUpdated: event(), onRemoved: event(),
      query: async () => [
        { id: 1, pendingUrl: slack },
        { id: 2, url: "https://api.slack.com/" },
        { id: 3, url: "https://80000hours.slack.com/" },
      ],
      update: async (id, { url }) => updates.push([id, new URL(url)]),
    },
    alarms: {
      onAlarm: event(), create: async (_, options) => Object.assign(alarm, options),
      clear: async () => {},
    },
    action: { setBadgeText: async ({ text }) => badges.push(text) },
  };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(globalThis, "setTimeout", () => {});
  await import("./background.js");
  // A popup read is queued behind the commands and lets us await both.
  const send = action => new Promise(resolve => runtime.onMessage.fire(action, {}, resolve));
  const before = Date.now();
  commands.onCommand.fire("start-focus");
  commands.onCommand.fire("start-focus");
  const { blockEndsAt } = await send({});
  assert.ok(blockEndsAt >= before + 25 * MINUTE && blockEndsAt <= Date.now() + 25 * MINUTE);
  assert.equal(storage.focus.mode, "blocking");
  assert.equal(alarm.when, blockEndsAt - 24 * MINUTE);
  assert.deepEqual(badges, ["25m"]);
  assert.deepEqual(updates.map(([id, url]) => [id, url.pathname, url.searchParams.get("target")]), [
    [1, "/blocked.html", slack], [3, "/blocked.html", "https://80000hours.slack.com/"],
  ]);
  await send({ type: "end", blockEndsAt });
  assert.equal(badges.at(-1), "");
});
