import assert from "node:assert/strict";
import test from "node:test";
import { IDLE, MINUTE, advance, badge, isSlack, nextWake, returnUrl, transition } from "./focus.mjs";

const now = 123456789;
const start = { type: "start", minutes: 25 };
const focus = transition(IDLE, now, false, start);
const { blockEndsAt } = focus;
const pause = { type: "break", blockEndsAt };
const onBreak = transition(focus, now, true, pause);
const grace = transition(focus, now, false, { ...pause, popup: true });
const countdown = transition(onBreak, now, false);

test("matches just the two browser hosts, including a pending HTTP upgrade", () => {
  for (const host of ["app.slack.com", "80000hours.slack.com"]) {
    assert.ok(isSlack("https://" + host + "/client/a/b?thread_ts=42#latest"));
    assert.ok(isSlack("http://" + host.toUpperCase()));
  }
  for (const url of [
    undefined, null, "", "broken", "slack://app.slack.com", "https://slack.com/help",
    "https://api.slack.com", "https://other.slack.com", "https://sub.app.slack.com",
    "https://app.slack.com.evil.test", "https://app.slack.com@evil.test",
  ]) assert.equal(isSlack(url), false, String(url));
});

test("only returns to validated HTTPS Slack destinations, preserving deep links", () => {
  for (const target of [
    "https://app.slack.com/client/T/C/thread/C-123?x=%2B&y=a+b#message",
    "https://80000hours.slack.com/archives/ABC/p123",
  ]) assert.equal(returnUrl(target), target);
  for (const target of [
    null, "not a URL", "//app.slack.com/channel", "http://app.slack.com/channel",
    "https:app.slack.com/channel", "https://evil.test/?https://80000hours.slack.com/",
    "https://app.slack.com@evil.test", "javascript:alert(1)", "https://user@app.slack.com/x",
  ]) assert.equal(returnUrl(target), "https://app.slack.com/");
});

test("start works with or without existing tabs and never restarts an active block", () => {
  assert.deepEqual(focus, { ...IDLE, mode: "blocking", blockEndsAt: now + 25 * MINUTE });
  assert.deepEqual(transition(IDLE, now, true, start), focus);
  assert.equal(transition(focus, now + 1, true, start), focus);
  assert.equal(transition(onBreak, now + 1, true, start), onBreak);
  assert.equal(transition(countdown, now + 1, false, start), countdown);
  for (const minutes of [1, 15, 37, 45, 60, 1440]) {
    assert.equal(transition(IDLE, now, false, { ...start, minutes }).blockEndsAt, now + minutes * MINUTE);
  }
  for (const minutes of [-1, 0, 0.1, 1441, Infinity, NaN, "25"]) {
    assert.equal(transition(IDLE, now, false, { ...start, minutes }), IDLE);
  }
});

test("break keeps the original deadline and counts down only with zero Slack tabs", () => {
  assert.deepEqual(onBreak, { ...focus, mode: "break" });
  assert.deepEqual(transition(focus, now, true, { ...pause, popup: true }), onBreak);
  assert.equal(transition(onBreak, now + MINUTE, true), onBreak);
  assert.deepEqual(countdown, { ...focus, mode: "rearming", rearmAt: now + 15_000 });
  assert.equal(transition(countdown, now + 14_999, false), countdown);
  const reopened = transition(countdown, now + 14_999, true);
  assert.deepEqual(reopened, onBreak);
  assert.equal(transition(reopened, now + 20_000, false).rearmAt, now + 35_000);
});

test("a blocked page has 15 seconds to navigate back, even if closed during confirmation", () => {
  const returning = transition(focus, now, false, pause);
  assert.deepEqual(returning, countdown);
  assert.deepEqual(transition(returning, now + 1, true), onBreak);
});

test("popup grace lasts one minute or until the first Slack tab opens", () => {
  assert.deepEqual(grace, { ...onBreak, breakGraceUntil: now + MINUTE });
  assert.equal(transition(grace, now + 59_999, false), grace);
  const opened = transition(grace, now + 2000, true);
  assert.deepEqual(opened, onBreak);
  assert.equal(transition(opened, now + 3000, false).rearmAt, now + 18_000);
});

test("late wake applies re-arm and grace deadlines before a new tab can cancel them", () => {
  for (const state of [countdown, grace]) {
    const persisted = JSON.parse(JSON.stringify(state));
    const deadline = state.rearmAt ?? state.breakGraceUntil;
    for (const open of [true, false]) {
      assert.deepEqual(transition(persisted, deadline, open), focus);
      assert.deepEqual(transition(persisted, deadline + 5000, open), focus);
    }
  }
});

test("expiry wins in every mode, including when deadlines coincide", () => {
  for (const state of [focus, onBreak, grace, countdown]) {
    assert.equal(transition(state, blockEndsAt, true), IDLE);
    assert.equal(advance(state, blockEndsAt + 1), IDLE);
    assert.equal(transition(state, blockEndsAt, true, start).blockEndsAt, blockEndsAt + 25 * MINUTE);
  }
  assert.equal(transition({ ...countdown, blockEndsAt: countdown.rearmAt }, countdown.rearmAt, true), IDLE);
});

test("extend, resume and end work across modes, stale confirmations are ignored", () => {
  for (const state of [focus, onBreak, grace, countdown]) {
    const open = state === onBreak;
    for (const minutes of [10, 25]) {
      const extended = transition(state, now, open, { type: "extend", minutes });
      assert.deepEqual(extended, { ...state, blockEndsAt: blockEndsAt + minutes * MINUTE });
      assert.equal(transition(extended, now, open, { type: "end", blockEndsAt }), extended);
    }
    assert.equal(transition(state, now, open, { type: "end", blockEndsAt }), IDLE);
    assert.deepEqual(transition(state, now, open, { type: "resume" }), focus);
  }
  assert.equal(transition(focus, now, false, { type: "break" }), focus);
  assert.equal(transition(focus, now, false, { type: "extend", minutes: -10 }), focus);
  assert.equal(transition(IDLE, now, false, pause), IDLE);
});

test("badge and next wake track wall time, including sub-second and final ticks", () => {
  assert.equal(badge(IDLE, now), "");
  assert.equal(nextWake(IDLE, now), null);
  assert.equal(badge(focus, now + 1), "25m");
  assert.equal(nextWake(focus, now), now + MINUTE);
  assert.equal(nextWake(focus, now + 1234), now + MINUTE);
  assert.equal(badge(focus, blockEndsAt - 1), "1m");
  assert.equal(badge(onBreak, now), "BRK");
  assert.equal(nextWake(onBreak, now), blockEndsAt);
  assert.equal(nextWake(grace, now), now + MINUTE);
  assert.equal(badge(countdown, now + 4000), "11s");
  assert.equal(nextWake(countdown, now + 4500), now + 5000);
  for (const state of [grace, countdown]) {
    assert.equal(nextWake({ ...state, blockEndsAt: now + 50 }, now), now + 50);
  }
});
