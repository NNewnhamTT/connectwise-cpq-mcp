/**
 * HTTP transport fail-closed auth (CWE-306), CPQ fork.
 *
 * Startup requires a real CONDUIT_S2S_SECRET. Empty and known placeholders
 * refuse to listen. MCP_ALLOW_INSECURE_DEV=1 is the empty-secret bypass: it
 * binds 127.0.0.1 and refuses a non-loopback MCP_HTTP_HOST.
 * /mcp rejects a missing or invalid X-Gateway-S2S header.
 * AUTH_MODE=gateway rejects requests that omit the three X-CPQ-* credential
 * headers and must not fall back to CPQ_* in process.env.
 *
 * Adapted from the IT Glue fork's test. No real network: CPQ calls are served
 * by a stubbed global fetch.
 */

import { createHmac } from "node:crypto";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startHttpTransport } from "../index.js";

const S2S_SECRET = "s2s-do-not-log-7f3a";
const ENV_ACCESS = "env-access-key-must-not-be-used";
const ENV_PUBLIC = "env-public-key-must-not-be-used";
const ENV_PRIVATE = "env-private-key-must-not-be-used";
const HDR_ACCESS = "header-access-key-do-not-log";
const HDR_PUBLIC = "header-public-key-do-not-log";
const HDR_PRIVATE = "header-private-key-do-not-log";

const servers: Server[] = [];

function mintS2sHeader(secret: string, unixSeconds = Math.floor(Date.now() / 1000)): string {
  const message = `t=${unixSeconds}`;
  const hex = createHmac("sha256", secret).update(message).digest("hex");
  return `${message},v1=${hex}`;
}

function captureStderr(): { text: () => string } {
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  });
  return { text: () => lines.join("\n") };
}

interface HttpResult {
  status: number;
  body: string;
}

function sendHttp(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.setTimeout(5000, () => {
      req.destroy(new Error(`timeout ${options.method} ${options.path}`));
    });
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function listen(): Promise<{ port: number; address: string }> {
  const server = await startHttpTransport();
  servers.push(server);
  const bound = server.address() as AddressInfo | null;
  if (!bound || typeof bound === "string") throw new Error("HTTP server did not bind a TCP port");
  return { port: bound.port, address: bound.address };
}

function mcpHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...extra,
  };
}

const templatesCall = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "cpq_list_templates", arguments: {} },
});

function exitSpy() {
  return vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${String(code)}`);
  }) as typeof process.exit);
}

function basic(access: string, pub: string, priv: string): string {
  return `Basic ${Buffer.from(`${access}+${pub}:${priv}`, "utf8").toString("base64")}`;
}

beforeEach(() => {
  // An empty string counts as unset for every variable this transport reads.
  vi.stubEnv("MCP_HTTP_PORT", "0");
  vi.stubEnv("MCP_HTTP_HOST", "127.0.0.1");
  vi.stubEnv("CONDUIT_S2S_SECRET", "");
  vi.stubEnv("MCP_ALLOW_INSECURE_DEV", "");
  vi.stubEnv("AUTH_MODE", "");
  vi.stubEnv("MCP_OAUTH_ENABLED", "");
  vi.stubEnv("MCP_AUDIT", "off");
  vi.stubEnv("MCP_POLICY", "");
  vi.stubEnv("PII_MODE", "off");
  vi.stubEnv("CPQ_ACCESS_KEY", "");
  vi.stubEnv("CPQ_PUBLIC_KEY", "");
  vi.stubEnv("CPQ_PRIVATE_KEY", "");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (servers.length > 0) {
    const server = servers.pop();
    if (!server?.listening) continue;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
  vi.unstubAllEnvs();
});

describe("HTTP startup", () => {
  it("refuses to start when CONDUIT_S2S_SECRET is empty", async () => {
    const logs = captureStderr();
    const exit = exitSpy();
    await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    expect(logs.text()).toContain("Refusing to start HTTP transport");
    expect(logs.text()).toContain("CONDUIT_S2S_SECRET is empty");
  });

  it("refuses to start when CONDUIT_S2S_SECRET is whitespace", async () => {
    vi.stubEnv("CONDUIT_S2S_SECRET", "   ");
    const logs = captureStderr();
    const exit = exitSpy();
    await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    expect(logs.text()).toContain("CONDUIT_S2S_SECRET is empty");
  });

  it.each(["changeme", "ChangeMe", "secret", "your-s2s-secret", "replace-me", "s2s-secret", "replace-with-a-real-secret"])(
    "refuses to start when CONDUIT_S2S_SECRET is the placeholder %s, even with the dev flag",
    async (placeholder) => {
      vi.stubEnv("CONDUIT_S2S_SECRET", placeholder);
      vi.stubEnv("MCP_ALLOW_INSECURE_DEV", "1");
      const logs = captureStderr();
      const exit = exitSpy();
      await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
      expect(exit).toHaveBeenCalledWith(1);
      const text = logs.text();
      expect(text).toContain("Refusing to start HTTP transport");
      expect(text).toContain("known placeholder");
      expect(text).not.toContain(`=${placeholder}`);
      expect(text).not.toContain(`"${placeholder}"`);
      expect(text).not.toContain("SECURITY WARNING");
    },
  );

  it("still refuses when MCP_ALLOW_INSECURE_DEV is not exactly 1", async () => {
    vi.stubEnv("MCP_ALLOW_INSECURE_DEV", "true");
    const logs = captureStderr();
    const exit = exitSpy();
    await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    expect(logs.text()).toContain("CONDUIT_S2S_SECRET is empty");
  });

  it("allows startup with a warning when MCP_ALLOW_INSECURE_DEV=1 and binds 127.0.0.1", async () => {
    vi.stubEnv("MCP_ALLOW_INSECURE_DEV", "1");
    vi.stubEnv("MCP_HTTP_HOST", "");
    const logs = captureStderr();
    const exit = exitSpy();
    const server = await listen();
    expect(exit).not.toHaveBeenCalled();
    expect(server.address).toBe("127.0.0.1");
    expect(logs.text()).toContain("SECURITY WARNING");
    expect(logs.text()).toContain("DISABLED");
  });

  it("forces 127.0.0.1 when the dev bypass host is loopback", async () => {
    vi.stubEnv("MCP_ALLOW_INSECURE_DEV", "1");
    vi.stubEnv("MCP_HTTP_HOST", "localhost");
    captureStderr();
    const server = await listen();
    expect(server.address).toBe("127.0.0.1");
  });

  it.each(["0.0.0.0", "10.1.2.3"])("refuses the dev bypass when MCP_HTTP_HOST is %s", async (host) => {
    vi.stubEnv("MCP_ALLOW_INSECURE_DEV", "1");
    vi.stubEnv("MCP_HTTP_HOST", host);
    const logs = captureStderr();
    const exit = exitSpy();
    await expect(startHttpTransport()).rejects.toThrow("process.exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    expect(logs.text()).toContain("not loopback");
    expect(logs.text()).not.toContain("SECURITY WARNING");
  });

  it("honors a non-loopback MCP_HTTP_HOST when CONDUIT_S2S_SECRET is set, and never logs the secret", async () => {
    vi.stubEnv("CONDUIT_S2S_SECRET", S2S_SECRET);
    vi.stubEnv("MCP_HTTP_HOST", "0.0.0.0");
    const logs = captureStderr();
    const server = await listen();
    expect(server.address).toBe("0.0.0.0");
    expect(logs.text()).not.toContain(S2S_SECRET);
  });

  it("keeps the 0.0.0.0 bind when a secret is set and MCP_HTTP_HOST is unset", async () => {
    vi.stubEnv("CONDUIT_S2S_SECRET", S2S_SECRET);
    vi.stubEnv("MCP_HTTP_HOST", "");
    captureStderr();
    const server = await listen();
    expect(server.address).toBe("0.0.0.0");
  });
});

describe("HTTP /mcp authentication", () => {
  beforeEach(() => {
    vi.stubEnv("CONDUIT_S2S_SECRET", S2S_SECRET);
    vi.stubEnv("AUTH_MODE", "gateway");
    vi.stubEnv("CPQ_ACCESS_KEY", ENV_ACCESS);
    vi.stubEnv("CPQ_PUBLIC_KEY", ENV_PUBLIC);
    vi.stubEnv("CPQ_PRIVATE_KEY", ENV_PRIVATE);
  });

  it("returns 401 when the S2S header is missing or invalid and does not log or echo secrets", async () => {
    const logs = captureStderr();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const server = await listen();
    const creds = {
      "x-cpq-access-key": HDR_ACCESS,
      "x-cpq-public-key": HDR_PUBLIC,
      "x-cpq-private-key": HDR_PRIVATE,
    };
    const missing = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders(creds),
      body: templatesCall,
    });
    const invalid = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders({ ...creds, "x-gateway-s2s": mintS2sHeader("wrong-secret") }),
      body: templatesCall,
    });

    for (const res of [missing, invalid]) {
      expect(res.status).toBe(401);
      expect(res.body).toContain("X-Gateway-S2S");
      for (const secret of [S2S_SECRET, ENV_ACCESS, ENV_PRIVATE, HDR_ACCESS, HDR_PRIVATE]) {
        expect(res.body).not.toContain(secret);
      }
    }
    expect(logs.text()).not.toContain(S2S_SECRET);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 401 in gateway mode without the X-CPQ-* headers and does not use env credentials", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const server = await listen();
    const response = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders({ "x-gateway-s2s": mintS2sHeader(S2S_SECRET) }),
      body: templatesCall,
    });

    expect(response.status).toBe(401);
    expect(response.body).toContain("Missing credentials");
    expect(response.body).toContain("X-CPQ-Access-Key");
    expect(response.body).toContain("X-CPQ-Public-Key");
    expect(response.body).toContain("X-CPQ-Private-Key");
    for (const secret of [ENV_ACCESS, ENV_PUBLIC, ENV_PRIVATE, S2S_SECRET]) {
      expect(response.body).not.toContain(secret);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 401 when only some of the three headers are present", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const server = await listen();
    const response = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders({
        "x-gateway-s2s": mintS2sHeader(S2S_SECRET),
        "x-cpq-access-key": HDR_ACCESS,
        "x-cpq-public-key": HDR_PUBLIC,
      }),
      body: templatesCall,
    });
    expect(response.status).toBe(401);
    expect(response.body).toContain("X-CPQ-Private-Key");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects whitespace-only gateway credential headers", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const server = await listen();
    const response = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders({
        "x-gateway-s2s": mintS2sHeader(S2S_SECRET),
        "x-cpq-access-key": "   ",
        "x-cpq-public-key": "   ",
        "x-cpq-private-key": "   ",
      }),
      body: templatesCall,
    });
    expect(response.status).toBe(401);
    expect(response.body).toContain("Missing credentials");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a valid S2S header plus the three headers and uses those credentials, not env", async () => {
    const logs = captureStderr();
    const calls: Array<{ url: string; authorization: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify([{ id: "t-1", name: "Template One" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    const server = await listen();
    const response = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders({
        "x-gateway-s2s": mintS2sHeader(S2S_SECRET),
        "x-cpq-access-key": HDR_ACCESS,
        "x-cpq-public-key": HDR_PUBLIC,
        "x-cpq-private-key": HDR_PRIVATE,
      }),
      body: templatesCall,
    });

    expect(response.status).toBe(200);
    expect(response.body).toContain("Template One");
    for (const secret of [S2S_SECRET, ENV_ACCESS, ENV_PRIVATE, HDR_ACCESS, HDR_PRIVATE]) {
      expect(response.body).not.toContain(secret);
      expect(logs.text()).not.toContain(secret);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/api/templates");
    expect(calls[0].authorization).toBe(basic(HDR_ACCESS, HDR_PUBLIC, HDR_PRIVATE));
  });

  it("serves /health and /healthz without authentication and without reading credentials", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const server = await listen();
    for (const path of ["/health", "/healthz"]) {
      const response = await sendHttp({ port: server.port, method: "GET", path });
      expect(response.status).toBe(200);
      const body = JSON.parse(response.body) as { status?: string; authMode?: string };
      expect(body.status).toBe("ok");
      expect(body.authMode).toBe("gateway");
      for (const secret of [S2S_SECRET, ENV_ACCESS, ENV_PUBLIC, ENV_PRIVATE]) {
        expect(response.body).not.toContain(secret);
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 405 for a GET on /mcp with a valid S2S header, and 404 elsewhere", async () => {
    const server = await listen();
    const get = await sendHttp({
      port: server.port,
      method: "GET",
      path: "/mcp",
      headers: { "x-gateway-s2s": mintS2sHeader(S2S_SECRET) },
    });
    expect(get.status).toBe(405);
    const other = await sendHttp({ port: server.port, method: "GET", path: "/nope" });
    expect(other.status).toBe(404);
  });
});

describe("HTTP env mode", () => {
  it("answers a clear tool error, not a crash, when no CPQ_* credentials are set", async () => {
    vi.stubEnv("CONDUIT_S2S_SECRET", S2S_SECRET);
    vi.stubEnv("AUTH_MODE", "env");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const server = await listen();
    const response = await sendHttp({
      port: server.port,
      method: "POST",
      path: "/mcp",
      headers: mcpHeaders({ "x-gateway-s2s": mintS2sHeader(S2S_SECRET) }),
      body: templatesCall,
    });
    expect(response.status).toBe(200);
    const payload = JSON.parse(response.body) as { result?: { isError?: boolean; content?: { text?: string }[] } };
    expect(payload.result?.isError).toBe(true);
    expect(payload.result?.content?.[0]?.text).toContain("Missing ConnectWise CPQ credentials");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
