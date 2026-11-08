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
  ])("keeps %s manual", (command) => {
    expect(() => requireAutomaticReview(op(command))).toThrow(
      ManualApprovalRequiredError,
    );
  });
  it.each([
    "cd /repo && npm test",
    "cd /repo && rg -n plugin src",
    "cd /repo && bb thread list",
    "cd /repo && git commit -m 'Add plugin loader'",
  ])("still reviews %s", (command) => {
    expect(() => requireAutomaticReview(op(command))).not.toThrow();
  });
});
