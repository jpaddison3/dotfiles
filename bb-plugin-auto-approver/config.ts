import { localEndpoint, modelId } from "./reviewer.js";
import type { Config } from "./types.js";
/** Persisted configuration is input, too. An invalid row never enables review. */
export function parseConfig(value: unknown): Config {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid stored configuration");
  const c = value as Partial<Config>;
  if (
    typeof c.threadId !== "string" ||
    !c.threadId ||
    c.threadId.length > 200 ||
    typeof c.reviewer !== "string" ||
    typeof c.endpoint !== "string" ||
    typeof c.observe !== "boolean" ||
    typeof c.revision !== "string" ||
    !c.revision ||
    typeof c.timeoutMs !== "number" ||
    !Number.isInteger(c.timeoutMs) ||
    c.timeoutMs < 1000 ||
    c.timeoutMs > 120000
  )
    throw new Error("Invalid stored configuration");
  modelId(c.reviewer);
  return {
    threadId: c.threadId,
    reviewer: c.reviewer,
    endpoint: localEndpoint(c.endpoint),
    observe: c.observe,
    timeoutMs: c.timeoutMs,
    revision: c.revision,
  };
}
