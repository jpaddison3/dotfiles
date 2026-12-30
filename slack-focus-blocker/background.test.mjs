import assert from "node:assert/strict";
import test from "node:test";
import { MINUTE } from "./focus.mjs";

function event() {
  return { addListener(listener) { this.fire = listener; } };
}

const slack = "https://app.slack.com/client/T/C?thread=123&x=1#reply";

async function worker(t, tabs) {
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
      query: async () => tabs,
      get: async id => tabs.find(tab => tab.id === id),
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
  await import("./background.js?" + encodeURIComponent(t.name));
  // A popup read is queued behind any preceding events.
  const send = action => new Promise(resolve => runtime.onMessage.fire(action, {}, resolve));
  return { send, commands, updates, storage, alarm, badges };
}

test("the shortcut starts once, redirects existing Slack tabs and schedules a fallback", async t => {
  const { send, commands, updates, storage, alarm, badges } = await worker(t, [
    { id: 1, pendingUrl: slack },
    { id: 2, url: "https://api.slack.com/" },
    { id: 3, url: "http://80000hours.slack.com/archives/C/p123?thread=1#reply" },
  ]);
  const before = Date.now();
  commands.onCommand.fire("start-focus");
  commands.onCommand.fire("start-focus");
  const { blockEndsAt } = await send({});
  assert.ok(blockEndsAt >= before + 25 * MINUTE && blockEndsAt <= Date.now() + 25 * MINUTE);
  assert.equal(storage.focus.mode, "blocking");
  assert.equal(alarm.when, blockEndsAt - 24 * MINUTE);
  assert.deepEqual(badges, ["25m"]);
  assert.deepEqual(updates.map(([id, url]) => [id, url.pathname, url.searchParams.get("target")]), [
    [1, "/blocked.html", slack],
    [3, "/blocked.html", "https://80000hours.slack.com/archives/C/p123?thread=1#reply"],
  ]);
  await send({ type: "end", blockEndsAt });
  assert.equal(badges.at(-1), "");
});

test("a superseded navigation leaves the newer page alone, a later Slack commit blocks", async t => {
  const tab = { id: 1 };
  const { send, updates } = await worker(t, [tab]);
  await send({ type: "start", minutes: 25 });
  chrome.webNavigation.onBeforeNavigate.fire({ frameId: 0, tabId: 1, url: slack });
  tab.url = "https://slack.com/docs";
  await send({});
  assert.equal(updates.length, 0);

  tab.url = slack;
  chrome.tabs.onUpdated.fire(1, { url: slack });
  await send({});
  assert.equal(updates[0][1].searchParams.get("target"), slack);
});

test("a stale tab query during removal cannot keep the break open", async t => {
  const tabs = [];
  const { send, storage } = await worker(t, tabs);
  const { blockEndsAt } = await send({ type: "start", minutes: 25 });
  tabs.push({ id: 1, url: slack });
  await send({ type: "break", blockEndsAt });
  chrome.tabs.onRemoved.fire(1, { isWindowClosing: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(storage.focus.mode, "rearming");
});
