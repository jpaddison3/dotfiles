import { expect, it } from "vitest";
import { evaluationOptions } from "./evaluation-options.js";
it("accepts explicit held-out repeats and a direct local endpoint", () => {
  expect(
    evaluationOptions([
      "result.json",
      "--holdout",
      "--repetitions=3",
      "--endpoint",
      "http://[::1]:1235/v1/",
      "--cases",
      "cases.json",
    ]),
  ).toEqual({
    output: "result.json",
    holdout: true,
    repetitions: 3,
    endpoint: "http://[::1]:1235/v1",
    cases: "cases.json",
  });
});
it.each([
  ["result.json", "--hold-out"],
  ["result.json", "--repetitions"],
  ["result.json", "--repetitions", "--holdout"],
  ["result.json", "--repetitions=0"],
  ["result.json", "--repetitions=21"],
  ["result.json", "--repetitions=2.5"],
  ["result.json", "--holdout=false"],
  ["result.json", "--holdout", "--holdout"],
  ["result.json", "--endpoint=https://remote.example.com/v1"],
  ["result.json", "unexpected.json"],
])("rejects misleading evaluation arguments %j before inference", (...args) => {
  expect(() => evaluationOptions(args)).toThrow();
});
