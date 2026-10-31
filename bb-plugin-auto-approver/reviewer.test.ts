import { afterEach, describe, expect, it, vi } from "vitest";
import { localEndpoint, modelId, parseDecision, review } from "./reviewer.js";
const reply = (content: unknown, finish_reason = "stop") => ({
  choices: [{ finish_reason, message: { content: JSON.stringify(content) } }],
});
afterEach(() => vi.unstubAllGlobals());
describe("local inference boundary", () => {
  it("accepts literal loopback endpoints and normalizes the provider model prefix", () => {
    expect(localEndpoint("http://127.0.0.1:1234/v1/")).toBe(
      "http://127.0.0.1:1234/v1",
    );
    expect(localEndpoint("http://[::1]:1234/v1")).toBe("http://[::1]:1234/v1");
    expect(modelId("lmstudio/qwen3-coder-next")).toBe("qwen3-coder-next");
  });
  it.each([
    "https://example.com/v1",
    "http://localhost:1234/v1",
    "http://127.0.0.1.evil/v1",
    "http://127.0.0.1:1234/v1?remote=1",
    "http://user:password@127.0.0.1/v1",
  ])("refuses %s", (endpoint) => {
    expect(() => localEndpoint(endpoint)).toThrow();
  });
  it("accepts an LM Studio reply with no tool calls", () => {
    const response = reply({ decision: "approve", rationale: "ok" });
    Object.assign(response.choices[0].message, { tool_calls: [] });
    expect(parseDecision(response).decision).toBe("approve");
  });
  it("accepts only exact structured decisions", () => {
    expect(
      parseDecision(
        reply({ decision: "approve", rationale: "Tests requested" }),
      ).decision,
    ).toBe("approve");
  });
  it.each([
    reply({ decision: "approve", rationale: "ok" }, "length"),
    reply({ decision: "approve", rationale: "" }),
    reply({ decision: "approve", rationale: "ok", command: "exec" }),
    reply({ decision: "deny", rationale: "no" }),
    { choices: [] },
    {
      choices: [
        {
          finish_reason: "stop",
          message: {
            content: '{"decision":"approve","rationale":"ok"}',
            tool_calls: [{}],
          },
        },
      ],
    },
  ])("refuses malformed or incomplete replies", (value) => {
    expect(() => parseDecision(value)).toThrow();
  });
  it("sends tool-free inference with a redirect refusal and an abort deadline", async () => {
    const fetcher = vi.fn(
      async (_url: unknown, _options: RequestInit) =>
        new Response(
          JSON.stringify(
            reply({ decision: "abstain", rationale: "Uncertain" }),
          ),
        ),
    );
    vi.stubGlobal("fetch", fetcher);
    const result = await review(
      {
        threadId: "t",
        reviewer: "lmstudio/qwen",
        endpoint: "http://127.0.0.1:1234/v1",
        timeoutMs: 1000,
        observe: false,
        revision: "1",
      },
      {
        userRequests: [{ seq: 1, text: "Run tests" }],
        recentEvidence: [],
        operation: { command: "npm test" },
      },
      new AbortController().signal,
    );
    expect(result.decision).toBe("abstain");
    const options = fetcher.mock.calls[0]![1] as RequestInit;
    expect(options.redirect).toBe("error");
    expect(options.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(options.body as string);
    expect(body).not.toHaveProperty("tools");
    expect(body.model).toBe("qwen");
  });
  it("leaves unavailable model and server failures to the caller", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 503 })),
    );
    await expect(
      review(
        {
          threadId: "t",
          reviewer: "qwen",
          endpoint: "http://127.0.0.1:1234/v1",
          timeoutMs: 1000,
          observe: false,
          revision: "1",
        },
        { userRequests: [], recentEvidence: [], operation: {} },
        new AbortController().signal,
      ),
    ).rejects.toThrow("503");
  });
});

// Exercise the actual fetch deadline and redirect handling against a local server.
import { createServer } from "node:http";
import { parseConfig } from "./config.js";
it("times out and refuses redirects without contacting their target", async () => {
  let redirected = false;
  const server = createServer((req, res) => {
    if (req.url === "/v1/chat/completions") {
      res.writeHead(302, { location: "/redirect-target" });
      res.end();
    } else {
      redirected = true;
      res.end("{}");
    }
  });
  server.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  const port = (server.address() as { port: number }).port;
  const config = {
    threadId: "t",
    reviewer: "qwen",
    endpoint: `http://127.0.0.1:${port}/v1`,
    timeoutMs: 50,
    observe: false,
    revision: "1",
  };
  const input = { userRequests: [], recentEvidence: [], operation: {} };
  try {
    await expect(
      review(config, input, new AbortController().signal),
    ).rejects.toThrow();
    expect(redirected).toBe(false);
    server.removeAllListeners("request");
    server.on("request", () => {});
    await expect(
      review(config, input, new AbortController().signal),
    ).rejects.toThrow();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
it("rejects invalid persisted opt-in settings", () => {
  expect(() =>
    parseConfig({
      threadId: "t",
      reviewer: "qwen",
      endpoint: "https://remote.example/v1",
      timeoutMs: 1000,
      observe: false,
      revision: "1",
    }),
  ).toThrow();
  expect(() => parseConfig({ observe: "false" })).toThrow();
});

it("rejects an oversized local server reply before parsing it", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("x".repeat(32769))),
  );
  await expect(
    review(
      {
        threadId: "t",
        reviewer: "qwen",
        endpoint: "http://127.0.0.1:1234/v1",
        timeoutMs: 1000,
        observe: false,
        revision: "1",
      },
      { userRequests: [], recentEvidence: [], operation: {} },
      new AbortController().signal,
    ),
  ).rejects.toThrow("32 KiB");
});
