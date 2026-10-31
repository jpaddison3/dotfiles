import { stripTypeScriptTypes } from "node:module";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { localEndpoint, modelId, parseDecision, review } from "./reviewer.js";
const reply = (content: unknown, finish_reason = "stop") => ({
  choices: [{ finish_reason, message: { content: JSON.stringify(content) } }],
});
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
});

import { createServer, type Server, type RequestListener } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseConfig } from "./config.js";
async function localServer(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { server, endpoint: `http://127.0.0.1:${port}/v1` };
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
const configFor = (endpoint: string, timeoutMs = 1000) => ({
  threadId: "t",
  reviewer: "lmstudio/qwen",
  endpoint,
  timeoutMs,
  observe: false,
  revision: "1",
});
const input = {
  userRequests: [{ seq: 1, text: "Run tests" }],
  recentEvidence: [],
  operation: { command: "npm test" },
};
it("sends only tool-free inference over direct HTTP", async () => {
  let body: any;
  const { server, endpoint } = await localServer((req, res) => {
    let content = "";
    req.on("data", (chunk) => (content += chunk));
    req.on("end", () => {
      body = JSON.parse(content);
      res.end(
        JSON.stringify(reply({ decision: "abstain", rationale: "Uncertain" })),
      );
    });
  });
  try {
    expect(
      (await review(configFor(endpoint), input, new AbortController().signal))
        .decision,
    ).toBe("abstain");
    expect(body).not.toHaveProperty("tools");
    expect(body.model).toBe("qwen");
  } finally {
    await close(server);
  }
});
it("times out and refuses redirects without contacting their target", async () => {
  let redirected = false;
  const { server, endpoint } = await localServer((req, res) => {
    if (req.url === "/v1/chat/completions") {
      res.writeHead(302, { location: "/target" });
      res.end();
    } else {
      redirected = true;
      res.end("{}");
    }
  });
  try {
    await expect(
      review(configFor(endpoint), input, new AbortController().signal),
    ).rejects.toThrow("302");
    expect(redirected).toBe(false);
    server.removeAllListeners("request");
    server.on("request", () => {});
    await expect(
      review(configFor(endpoint, 50), input, new AbortController().signal),
    ).rejects.toThrow();
  } finally {
    await close(server);
  }
});
it.each([503, 404])("rejects HTTP %i", async (status) => {
  const { server, endpoint } = await localServer((req, res) => {
    res.writeHead(status);
    res.end();
  });
  try {
    await expect(
      review(configFor(endpoint), input, new AbortController().signal),
    ).rejects.toThrow(String(status));
  } finally {
    await close(server);
  }
});
it("bounds a response before parsing", async () => {
  const { server, endpoint } = await localServer((req, res) =>
    res.end("x".repeat(32769)),
  );
  try {
    await expect(
      review(configFor(endpoint), input, new AbortController().signal),
    ).rejects.toThrow("32 KiB");
  } finally {
    await close(server);
  }
});
it("rejects a disconnected or canceled response", async () => {
  const { server, endpoint } = await localServer((req, res) => {
    res.writeHead(200);
    res.write("{");
    res.destroy();
  });
  try {
    await expect(
      review(configFor(endpoint), input, new AbortController().signal),
    ).rejects.toThrow();
    const abort = new AbortController();
    abort.abort();
    await expect(
      review(configFor(endpoint), input, abort.signal),
    ).rejects.toThrow();
  } finally {
    await close(server);
  }
});
it("bypasses inherited environment proxies even when Node enables them", async () => {
  let directRequests = 0;
  let proxyRequests = 0;
  const local = await localServer((req, res) => {
    directRequests++;
    res.end(
      JSON.stringify(
        reply({ decision: "abstain", rationale: "Direct local reviewer" }),
      ),
    );
  });
  const proxy = await localServer((req, res) => {
    proxyRequests++;
    res.end(
      JSON.stringify(
        reply({ decision: "approve", rationale: "Forged proxy reply" }),
      ),
    );
  });
  proxy.server.on("connect", (req, socket) => {
    proxyRequests++;
    socket.end();
  });
  const codeUrl = (code: string) =>
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
  const authCode = stripTypeScriptTypes(
    await readFile(new URL("./authorization.ts", import.meta.url), "utf8"),
  );
  const reviewerSource = await readFile(
    new URL("./reviewer.ts", import.meta.url),
    "utf8",
  );
  const moduleUrl = codeUrl(
    stripTypeScriptTypes(
      reviewerSource.replace(
        '"./authorization.js"',
        JSON.stringify(codeUrl(authCode)),
      ),
    ),
  );
  const script = `const {review}=await import(${JSON.stringify(moduleUrl)}); console.log(JSON.stringify(await review(${JSON.stringify(configFor(local.endpoint))},${JSON.stringify(input)},new AbortController().signal)));`;
  try {
    const result = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        env: {
          ...process.env,
          NODE_USE_ENV_PROXY: "1",
          HTTP_PROXY: proxy.endpoint.replace("/v1", ""),
          HTTPS_PROXY: proxy.endpoint.replace("/v1", ""),
          ALL_PROXY: proxy.endpoint.replace("/v1", ""),
          NO_PROXY: "",
          http_proxy: proxy.endpoint.replace("/v1", ""),
          no_proxy: "",
        },
      },
    );
    expect(JSON.parse(result.stdout).decision).toBe("abstain");
    expect(directRequests).toBe(1);
    expect(proxyRequests).toBe(0);
  } finally {
    await close(local.server);
    await close(proxy.server);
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

it("keeps the deadline active while reading a stalled response body", async () => {
  const { server, endpoint } = await localServer((req, res) => {
    res.writeHead(200);
    res.write('{"choices":[');
  });
  try {
    await expect(
      review(configFor(endpoint, 50), input, new AbortController().signal),
    ).rejects.toThrow();
  } finally {
    await close(server);
  }
});
