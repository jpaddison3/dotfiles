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

  const current = advance(state, Date.now());
  let slackOpen = false;
  if (current.mode === "break" || current.mode === "rearming" || action.type === "break") {
    const tabs = await chrome.tabs.query({});
    slackOpen = tabs.some(tab => tab.id !== navigation?.removedTabId && isSlack(tab.pendingUrl ?? tab.url));
  }

  const now = Date.now();
  const next = transition(state, now, slackOpen, action);
  const scan = waking || state.mode !== "blocking" || current.mode === "idle";
  if (next !== state) {
    await chrome.storage.local.set({ focus: next });
    state = next;
  }

  if (state.mode === "blocking") {
    if (scan) {
      const tabs = await chrome.tabs.query({});
      await Promise.all(tabs.map(redirect));
    } else if (navigation?.tabId != null) {
      // The queued navigation may already have been superseded. Only redirect
      // the live destination. onUpdated catches URLs not exposed until commit.
      const tab = await chrome.tabs.get(navigation.tabId).catch(() => null);
      if (tab) await redirect(tab);
    }
  }
  await schedule(now);
  return state;
}

async function redirect(tab) {
  // Chrome can hide a pending destination outside our host permissions.
  // In that case a new block still covers the Slack page currently visible.
  const destination = tab.pendingUrl ?? tab.url;
  if (!isSlack(destination)) return;
  const target = new URL(destination);
  target.protocol = "https:";
  const url = new URL(chrome.runtime.getURL("blocked.html"));
  url.searchParams.set("target", target.href);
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
  if (frameId === 0 && tabId >= 0 && isSlack(url)) dispatch({}, { tabId });
}, { url: [{ hostEquals: "app.slack.com" }, { hostEquals: "80000hours.slack.com" }] });

chrome.tabs.onCreated.addListener(tab => dispatch({}, { tabId: tab.id }));
chrome.tabs.onReplaced.addListener(tabId => dispatch({}, { tabId }));
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url || change.status) dispatch({}, { tabId });
});
chrome.tabs.onRemoved.addListener(removedTabId => dispatch({}, { removedTabId }));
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
