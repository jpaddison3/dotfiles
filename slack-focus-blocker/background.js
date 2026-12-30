import { IDLE, advance, badge, isSlack, nextWake, transition } from "./focus.mjs";

let timer;
let alarmAt;
let lastBadge;
let state;
let queue = Promise.resolve();

// Tab events, commands and timers can arrive while a storage write is in flight.
function dispatch(action = {}, navigation) {
  const result = queue.then(() => reconcile(action, navigation));
  queue = result.catch(console.error);
  return result;
}

async function reconcile(action, navigation) {
  const waking = !state;
  if (waking) {
    const saved = await chrome.storage.local.get("focus");
    state = saved.focus ?? IDLE;
  }

  // During a break look across all windows. While blocking, only a new block
  // or worker restart needs to check more than the tab that's navigating.
  const current = advance(state, Date.now());
  const starting = current.mode === "idle" && action.type === "start";
  const scan = current.mode === "break" || current.mode === "rearming" ||
    (current.mode === "blocking" && (waking || current !== state || action.type === "break"));
  let tabs = [];
  if (scan || starting) {
    tabs = await chrome.tabs.query({});
  } else if (navigation && current.mode === "blocking") {
    const tab = await chrome.tabs.get(navigation.tabId).catch(() => null);
    if (tab) tabs = [tab];
  }

  const slack = tabs.filter(tab => isSlack(tab.pendingUrl ?? tab.url));
  const now = Date.now();
  const next = transition(state, now, slack.length > 0 || !!navigation?.incoming, action);
  if (next !== state) {
    await chrome.storage.local.set({ focus: next });
    state = next;
  }

  if (state.mode === "blocking") {
    // Chrome may not expose a pending URL yet for a link clicked in another site.
    if (navigation?.incoming && !slack.some(tab => tab.id === navigation.tabId)) {
      slack.push({ id: navigation.tabId, url: navigation.incoming });
    }
    await Promise.all(slack.map(redirect));
  }
  await schedule(now);
  return state;
}

async function redirect(tab) {
  const url = new URL(chrome.runtime.getURL("blocked.html"));
  url.searchParams.set("target", tab.pendingUrl ?? tab.url);
  try {
    await chrome.tabs.update(tab.id, { url: url.href });
  } catch (error) {
    // Closing a tab between the query and redirect is harmless.
    if (!error.message.includes("No tab with id")) console.warn(error);
  }
}

async function schedule(now) {
  const text = badge(state, now);
  if (text !== lastBadge) {
    await chrome.action.setBadgeText({ text });
    lastBadge = text;
  }
  clearTimeout(timer);
  const when = nextWake(state, now);
  if (!when) {
    if (alarmAt !== null) await chrome.alarms.clear("focus");
    alarmAt = null;
    return;
  }
  timer = setTimeout(() => dispatch(), Math.max(0, when - Date.now()));
  // Keep an earlier fallback rather than postponing it on every tab event.
  const fallback = Math.max(when, now + 30_000);
  if (!alarmAt || alarmAt <= now || fallback < alarmAt) {
    await chrome.alarms.create("focus", { when: fallback });
    alarmAt = fallback;
  }
}

chrome.commands.onCommand.addListener(command => {
  if (command === "start-focus") dispatch({ type: "start", minutes: 25 });
});
chrome.webNavigation.onBeforeNavigate.addListener(({ frameId, tabId, url }) => {
  if (frameId === 0 && tabId >= 0 && isSlack(url)) dispatch({}, { tabId, incoming: url });
}, { url: [{ hostEquals: "app.slack.com" }, { hostEquals: "80000hours.slack.com" }] });

chrome.tabs.onCreated.addListener(tab => dispatch({}, { tabId: tab.id }));
chrome.tabs.onReplaced.addListener(tabId => dispatch({}, { tabId }));
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url || change.status) dispatch({}, { tabId });
});
chrome.tabs.onRemoved.addListener(() => dispatch());
chrome.runtime.onStartup.addListener(() => dispatch());
chrome.runtime.onInstalled.addListener(() => dispatch());
chrome.alarms.onAlarm.addListener(() => {
  alarmAt = null;
  dispatch();
});
chrome.runtime.onMessage.addListener((action, sender, respond) => {
  dispatch(action).then(respond, () => respond(null));
  return true;
});
