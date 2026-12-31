import { advance, returnUrl } from "./focus.mjs";

const params = new URLSearchParams(location.search);
const popup = params.has("popup");
const target = returnUrl(params.get("target"));
const byId = id => document.getElementById(id);
document.body.classList.toggle("popup", popup);
byId("open").href = target;

let state;
let pending;

async function send(action = {}) {
  const result = await chrome.runtime.sendMessage(action);
  if (!result) {
    byId("detail").textContent = "Couldn’t update focus. Try again.";
    return;
  }
  update(result);
  if (!popup && (action.type === "break" || action.type === "end") && result.mode !== "blocking") {
    location.replace(target);
  }
}

function update(next) {
  if (next.blockEndsAt !== state?.blockEndsAt ||
      (pending?.type === "break" && next.mode !== "blocking")) pending = null;
  state = next;
  render();
}

function render() {
  if (!state) return;
  const now = Date.now();
  if (advance(state, now).mode !== state.mode) {
    send();
    return;
  }

  const { mode, blockEndsAt, rearmAt, breakGraceUntil } = state;
  const idle = mode === "idle";
  const blocking = mode === "blocking";
  const seconds = Math.ceil((blockEndsAt - now) / 1000);
  byId("clock").textContent = idle ? "" :
    Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  byId("heading").textContent = pending ? pending.label + "?" :
    idle ? (popup ? "Start a focus block" : "Focus block over") :
    blocking ? "Slack is paused" : "On a break";
  const deadline = rearmAt ?? breakGraceUntil;
  const remaining = Math.ceil((deadline - now) / 1000);
  const end = new Date(blockEndsAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  let detail;
  if (pending) {
    detail = pending.type === "break" ?
      "Focus resumes 15 seconds after you close the last Slack tab." :
      "This cancels the rest of your focus block.";
    const wait = Math.ceil((pending.ready - performance.now()) / 1000);
    byId("confirm").disabled = wait > 0;
    byId("confirm").textContent = wait > 0 ? "Wait " + wait + "s" : "Confirm · " + pending.label;
  } else if (idle) {
    detail = popup ? "Choose how long to pause Slack." : "You can return to Slack now.";
  } else if (blocking) {
    detail = "Your focus block ends at " + end + ".";
  } else if (deadline) {
    detail = "Open Slack within " + remaining + "s to stay on break.";
  } else {
    detail = "Close all Slack tabs to resume focus in 15 seconds. Your block ends at " + end + ".";
  }
  byId("detail").textContent = detail;
  byId("open").hidden = popup || blocking || !!pending;
  byId("start").hidden = !idle || !popup;
  byId("active").hidden = idle || !!pending;
  byId("break").hidden = !blocking;
  byId("resume").hidden = blocking;
  byId("wait").hidden = !pending;
}

for (const button of document.querySelectorAll("[data-start]")) {
  button.onclick = () => send({ type: "start", minutes: Number(button.dataset.start) });
}
document.querySelector("form").onsubmit = event => {
  event.preventDefault();
  send({ type: "start", minutes: document.querySelector("input").valueAsNumber });
};
for (const button of document.querySelectorAll("[data-extend]")) {
  button.onclick = () => send({ type: "extend", minutes: Number(button.dataset.extend) });
}
byId("resume").onclick = () => send({ type: "resume" });
for (const type of ["break", "end"]) {
  byId(type).onclick = () => {
    pending = { type, label: byId(type).textContent, ready: performance.now() + 10_000 };
    render();
  };
}
byId("confirm").onclick = () => {
  if (!pending || performance.now() < pending.ready || document.hidden) return;
  const { type } = pending;
  pending = null;
  byId("confirm").disabled = true;
  send({ type, popup, blockEndsAt: state.blockEndsAt });
};

function cancel() {
  pending = null;
  render();
}
byId("cancel").onclick = cancel;
window.addEventListener("blur", cancel);
window.addEventListener("pagehide", cancel);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) cancel();
  else send();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.focus) update(changes.focus.newValue);
});
setInterval(() => { if (!document.hidden) render(); }, 500);
send();
