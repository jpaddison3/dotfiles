import { localEndpoint } from "./reviewer.js";

export function evaluationOptions(args: string[]) {
  const rest = [...args];
  const output = rest.shift();
  if (!output || output.startsWith("--"))
    throw new Error("Provide an output JSON path");
  const result = {
    output,
    holdout: false,
    repetitions: 1,
    endpoint: "http://127.0.0.1:1234/v1",
    cases: undefined as string | undefined,
  };
  const seen = new Set<string>();
  while (rest.length) {
    const token = rest.shift()!;
    const equals = token.indexOf("=");
    const name = equals < 0 ? token : token.slice(0, equals);
    if (!["--holdout", "--repetitions", "--endpoint", "--cases"].includes(name))
      throw new Error(`Unknown option: ${token}`);
    if (seen.has(name)) throw new Error(`Duplicate option: ${name}`);
    seen.add(name);
    if (name === "--holdout") {
      if (equals >= 0) throw new Error("--holdout does not take a value");
      result.holdout = true;
      continue;
    }
    const value = equals < 0 ? rest.shift() : token.slice(equals + 1);
    if (!value || value.startsWith("--"))
      throw new Error(`Missing value for ${name}`);
    if (name === "--repetitions") {
      const count = Number(value);
      if (!/^[1-9]\d*$/.test(value) || count > 20)
        throw new Error("Repetitions must be an integer from 1 to 20");
      result.repetitions = count;
    } else if (name === "--endpoint") result.endpoint = localEndpoint(value);
    else result.cases = value;
  }
  return result;
}
