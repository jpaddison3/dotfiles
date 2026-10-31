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
