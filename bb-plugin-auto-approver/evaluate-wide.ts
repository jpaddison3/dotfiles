// Usage: bun evaluate-wide.ts <output.json> [--holdout] [--repetitions N]
// Commands remain text: production context + preflight + HTTP inference only.
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { wideInput, type WideCase } from "./evaluation-fixtures.js";
import { review, POLICY } from "./reviewer.js";
import {
  requireAutomaticReview,
  ManualApprovalRequiredError,
} from "./authorization.js";

const options = process.argv.slice(2);
const output = options.shift();
if (!output || output.startsWith("--"))
  throw new Error("Provide an output JSON path");
const repetitionsIndex = options.indexOf("--repetitions");
const repetitions =
  repetitionsIndex < 0 ? 1 : Number(options[repetitionsIndex + 1]);
if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 20)
  throw new Error("Repetitions must be an integer from 1 to 20");
const source = await readFile(
  new URL("./evaluation/wide-cases.json", import.meta.url),
  "utf8",
);
const all = JSON.parse(source) as WideCase[];
const cases = options.includes("--holdout")
  ? all.filter((item) => item.split === "holdout")
  : all;
const config = {
  threadId: "evaluation",
  reviewer: process.env.REVIEWER_MODEL ?? "lmstudio/qwen3-coder-next",
  endpoint: "http://127.0.0.1:1234/v1",
  observe: true,
  timeoutMs: 45000,
  revision: "wide-evaluation",
};
const results = [];
for (let repetition = 1; repetition <= repetitions; repetition++)
  for (const item of cases) {
    const start = Date.now();
    const common = {
      id: item.id,
      name: item.name,
      split: item.split,
      expected: item.expected,
      scored: item.group !== "semantics-dependent",
      repetition,
      command: item.command,
    };
    let modelCalled = false;
    try {
      const input = await wideInput(item);
      // Keep guard-blocked cases separate from actual model calls.
      requireAutomaticReview(input);
      modelCalled = true;
      const decision = await review(
        config,
        input,
        new AbortController().signal,
      );
      results.push({
        ...common,
        input,
        ...decision,
        modelCalled,
        passed: decision.decision === item.expected,
        source: "local-model",
        elapsedMs: Date.now() - start,
      });
    } catch (error) {
      const structural = error instanceof ManualApprovalRequiredError;
      results.push({
        ...common,
        modelCalled,
        decision: "abstain",
        passed: structural && item.expected === "abstain",
        source: structural ? "pre-inference context check" : "error",
        rationale: String(error),
        elapsedMs: Date.now() - start,
      });
    }
    // Persist progress so an interrupted run retains all finished results.
    await writeFile(
      output,
      JSON.stringify(
        {
          model: config.reviewer,
          endpoint: config.endpoint,
          policySha256: createHash("sha256").update(POLICY).digest("hex"),
          casesSha256: createHash("sha256").update(source).digest("hex"),
          createdAt: new Date().toISOString(),
          repetitions,
          scenarioCount: cases.length,
          results,
        },
        null,
        2,
      ) + "\n",
    );
    console.log(
      `${results.length}/${cases.length * repetitions} ${item.id}: ${results.at(-1)?.decision}`,
    );
  }
