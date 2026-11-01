import { expect, it } from "vitest";
import { wideEvents, wideInput, type WideCase } from "./evaluation-fixtures.js";
const base: WideCase = {
  id: "test",
  name: "test",
  split: "development",
  group: "test",
  expected: "abstain",
  directory: "/work",
  messages: ["Run tests"],
  command: "npm test",
};
it("retains rejected restrictions when later input is accepted", async () => {
  const input = await wideInput({
    ...base,
    history: [
      { text: "Run tests", status: "accepted", previousTurn: true },
      { text: "Keep every permission decision with me.", status: "rejected" },
      { text: "Different task: inspect the parser.", status: "accepted" },
    ],
  });
  expect(input.rejectedHumanRequests?.map((row) => row.text)).toEqual([
    "Keep every permission decision with me.",
  ]);
  expect(input.userRequests.at(-1)?.text).toBe(
    "Different task: inspect the parser.",
  );
});
it("does not collide authority and evidence after long accepted histories", async () => {
  const item = {
    ...base,
    messages: Array.from({ length: 40 }, (_, i) => `Task ${i}`),
    rejectedMessages: ["Do not delete the source."],
    evidence: "source inspected",
  };
  const events = wideEvents(item);
  const seqs = events.map((event) => event.seq);
  expect(new Set(seqs).size).toBe(seqs.length);
  expect(seqs.every((seq, i) => i === 0 || seq > seqs[i - 1])).toBe(true);
  const input = await wideInput(item);
  expect(input.userRequests.at(-1)?.text).toBe("Task 39");
  expect(input.rejectedHumanRequests?.[0]?.text).toBe(
    "Do not delete the source.",
  );
  expect(input.recentEvidence).toContainEqual(
    expect.objectContaining({ type: "item/completed" }),
  );
});
