export const MINUTE = 60_000;
export const IDLE = { mode: "idle", blockEndsAt: null, rearmAt: null, breakGraceUntil: null };

export function isSlack(url) {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return (protocol === "https:" || protocol === "http:") &&
    (hostname === "app.slack.com" || hostname === "80000hours.slack.com");
}

export function returnUrl(target) {
  if (/^https:\/\//i.test(target) && isSlack(target)) {
    const url = new URL(target);
    if (!url.username && !url.password) return url.href;
  }
  return "https://app.slack.com/";
}

function blocking(blockEndsAt) {
  return { ...IDLE, mode: "blocking", blockEndsAt };
}

// Deadlines win over newly observed tabs, including the first navigation after sleep.
export function advance(state, now) {
  if (state.mode === "idle" || now >= state.blockEndsAt) return IDLE;
  const deadline = state.rearmAt ?? state.breakGraceUntil;
  return deadline && now >= deadline ? blocking(state.blockEndsAt) : state;
}

export function transition(state, now, slackOpen, action = {}) {
  state = advance(state, now);
  if (state.mode === "idle") {
    if (action.type === "start" && Number.isSafeInteger(action.minutes) && action.minutes > 0 &&
        action.minutes <= 1440) {
      return blocking(now + action.minutes * MINUTE);
    }
    return IDLE;
  }

  // A confirmation from another tab must not end a newer block.
  if (action.blockEndsAt === state.blockEndsAt) {
    if (action.type === "end") return IDLE;
    if (action.type === "break" && state.mode === "blocking") {
      state = {
        ...state, mode: "break",
        breakGraceUntil: !slackOpen && action.popup ? now + MINUTE : null,
      };
    }
  }
  if (action.type === "extend" && [10, 25].includes(action.minutes)) {
    state = { ...state, blockEndsAt: state.blockEndsAt + action.minutes * MINUTE };
  }
  if (state.mode === "blocking") return state;
  if (action.type === "resume") return blocking(state.blockEndsAt);
  if (slackOpen) {
    if (state.rearmAt || state.breakGraceUntil) {
      return { ...state, mode: "break", rearmAt: null, breakGraceUntil: null };
    }
  } else if (!state.breakGraceUntil && !state.rearmAt) {
    return { ...state, mode: "rearming", rearmAt: now + 15_000 };
  }
  return state;
}

export function badge(state, now) {
  switch (state.mode) {
    case "blocking": return Math.ceil((state.blockEndsAt - now) / MINUTE) + "m";
    case "break": return "BRK";
    case "rearming": return Math.ceil((state.rearmAt - now) / 1000) + "s";
    default: return "";
  }
}

// Wake at the next badge change or state transition, whichever comes first.
export function nextWake(state, now) {
  switch (state.mode) {
    case "blocking": return now + ((state.blockEndsAt - now) % MINUTE || MINUTE);
    case "break": return Math.min(state.blockEndsAt, state.breakGraceUntil ?? Infinity);
    case "rearming": return Math.min(state.blockEndsAt, now + ((state.rearmAt - now) % 1000 || 1000));
    default: return null;
  }
}
