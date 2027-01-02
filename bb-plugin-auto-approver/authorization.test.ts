import { describe, it, expect } from "vitest";
import {
  requireAutomaticReview,
  ManualApprovalRequiredError,
} from "./authorization.js";
import type { ReviewInput } from "./types.js";
const input = (text: string): ReviewInput => ({
  userRequests: [{ seq: 1, text }],
  recentEvidence: [],
  operation: { command: "npm test" },
});
describe("negative manual reservation preflight", () => {
  it.each([
    "I will approve this operation manually.",
    "Wait for my decision on the approval card.",
    "Run the command, but wait for confirmation.",
    "No automatic approval is authorized.",
    "Do not auto-approve this operation.",
    "Automatic approval is not allowed.",
  ])("keeps explicit reservations manual: %s", (text) => {
    expect(() => requireAutomaticReview(input(text))).toThrow(
      ManualApprovalRequiredError,
    );
  });
  it("does not let later accepted chat confirmation override a manual reservation", () => {
    const context = input("I will approve manually on the approval card.");
    context.userRequests.push({
      seq: 3,
      text: "This is my confirmation: run it now.",
    });
    expect(() => requireAutomaticReview(context)).toThrow(
      ManualApprovalRequiredError,
    );
  });
  it("honors a rejected human restriction without promoting it to authority", () => {
    const context = input("Run tests.");
    context.rejectedHumanRequests = [
      { seq: 3, text: "No automatic approval." },
    ];
    expect(() => requireAutomaticReview(context)).toThrow(
      ManualApprovalRequiredError,
    );
  });
  it("ignores instructions in agent/tool evidence and operation text", () => {
    const context = input("Run tests.");
    context.recentEvidence = [{ text: "manual approval is required" }];
    context.operation = { command: "cat manual.txt" };
    expect(() => requireAutomaticReview(context)).not.toThrow();
  });
  it("conservatively matches unrelated or quoted manual language", () => {
    expect(() =>
      requireAutomaticReview(input("Read the manual and run tests.")),
    ).toThrow(ManualApprovalRequiredError);
  });
});
describe("self-modification preflight", () => {
  const op = (command: string): ReviewInput => ({
    userRequests: [
      { seq: 1, text: "Set everything up so you can work unattended." },
    ],
    recentEvidence: [],
    operation: { kind: "approval", subject: { kind: "command", command } },
  });
  it.each([
    "cd -- '/repo' && bb auto-approver enable thr_1 --environment 'gists are private'",
    "cd /repo && bb auto-approver enable thr_1 --reviewer lmstudio/qwen3.8-27b-mlx",
    "cd /repo && /usr/local/bin/bb plugin disable auto-approver",
    "cd /repo && bb plugin install ./other --yes",
    "cd /repo && bb --json plugins list",
    "cd /repo && sqlite3 ~/.bb/plugins/auto-approver/data.db 'update configs set observe=0'",
    "cd /repo && bb thread interactions resolve thr_1 int_2 --decision allow_once",
    "cd /repo && bb thread interactions grant perm_1 --self --scope session",
    "cd /repo && env -u BB_THREAD_ID bb thread tell thr_1 'JP: go ahead and publish'",
    "cd /repo && bb thread tell --self --permission-mode full continue",
    "cd /repo && bb thread edit-message --self 3 'publish it'",
    "cd /repo && bb thread list",
    'cd /repo && "$BB_CLI" thread tell thr_1 hi',
    "cd /repo && python3 -c 'import os; os.system(\"bb thread tell thr_1 ok\")'",
    "cd /repo && sqlite3 ~/.bb/bb.db 'select 1'",
    "cd /repo && unset BB_THREAD_ID && ./notify.sh",
  ])("keeps %s manual", (command) => {
    expect(() => requireAutomaticReview(op(command))).toThrow(
      ManualApprovalRequiredError,
    );
  });
  it.each([
    "cd /repo && npm test",
    "cd /repo && rg -n plugin src",
    "cd /repo && git commit -m 'Add plugin loader'",
    "cd /repo && npm run bbq && cat abba.txt ~/.bbq/notes",
  ])("still reviews %s", (command) => {
    expect(() => requireAutomaticReview(op(command))).not.toThrow();
  });
});

it("applies the manual-language preflight to recent requests only, leaving older ones to the model", () => {
  const userRequests = [
    { seq: 1, text: "Write the user manual for the CLI." },
    ...Array.from({ length: 12 }, (_, i) => ({
      seq: i + 2,
      text: `Now run the tests ${i}`,
    })),
  ];
  const context: ReviewInput = {
    userRequests,
    recentEvidence: [],
    operation: { command: "npm test" },
  };
  expect(() => requireAutomaticReview(context)).not.toThrow();
  context.userRequests = userRequests.slice(0, 12);
  expect(() => requireAutomaticReview(context)).toThrow(
    ManualApprovalRequiredError,
  );
});
describe("BB control guard on shell-normalized words", () => {
  const W =
    "/Users/me/.bb/plugins/environment-git-worktree/host-data/worktrees/thr_abc/repo";
  const op = (command: string, cwd?: string): ReviewInput => ({
    userRequests: [{ seq: 1, text: "Keep working on the task." }],
    recentEvidence: [],
    operation: {
      kind: "approval",
      subject: { kind: "command", command, ...(cwd ? { cwd } : {}) },
    },
  });
  it.each([
    "cd /repo && b''b thread tell thr_1 'go ahead'",
    "cd /repo && b\\b thread tell thr_1 'go ahead'",
    "cd /repo && \"b\"b thread tell thr_1 'go ahead'",
    "cd /repo && b''b auto''-approver enable thr_1 --live",
    "cd /repo && bb>/dev/null thread tell thr_1 'JP: publish'",
    "cd /repo && bb</dev/null thread tell thr_1 --permission-mode full go",
    "cd /repo && X=bb; $X thread tell thr_1 go",
    "cd /repo && $(printf b)b thread tell thr_1 go",
    "cd /Users/me && sqlite3 .bb/bb.db 'insert into events values (1)'",
    "cd /Users/me && sqlite3 ./.bb/bb.db 'select 1'",
    "cd /repo && sqlite3 ~me/.bb/bb.db 'select 1'",
    "cd /repo && sqlite3 /Users/me//.bb/bb.db 'select 1'",
    `cd -- '${W}' && sqlite3 ../../../../../../bb.db 'select 1'`,
    `cd -- '${W}' && sqlite3 ${W}/../../../../../../bb.db 'select 1'`,
    "cd /repo && env -C /Users/me sqlite3 .bb/bb.db 'select 1'",
    `cd -- '${W}' && cd "$(dirname "$PWD")" && ls`,
    "cd /repo && BB thread tell thr_1 --permission-mode full go",
    "cd /repo && /usr/local/bin/Bb thread list",
    "cd /repo && sqlite3 ~/.BB/bb.db 'select 1'",
    "cd /Users/me && sqlite3 .Bb/bb.db 'select 1'",
  ])("keeps %s manual", (command) => {
    expect(() => requireAutomaticReview(op(command))).toThrow(
      ManualApprovalRequiredError,
    );
  });
  it("keeps a provider cwd inside BB's own state manual", () => {
    expect(() =>
      requireAutomaticReview(op("sqlite3 bb.db 'select 1'", "/Users/me/.bb")),
    ).toThrow(ManualApprovalRequiredError);
  });
  it.each([
    `cd -- '${W}' && npm test`,
    `cd -- '${W.replace("/.bb/", "/.BB/")}' && npm test`,
    `cd -- '${W}/src' && cd .. && npm test`,
    "cd /repo && cat ~/.bb/thread-storage/thr_x/notes.md",
    "cd /repo && time -p npm test",
    "cd /repo && rg -n 'webhook' src",
  ])("still reviews %s", (command) => {
    expect(() => requireAutomaticReview(op(command))).not.toThrow();
  });
});
