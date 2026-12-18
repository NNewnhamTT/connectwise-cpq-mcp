/**
 * Identity from Microsoft Entra ID over the real HTTP transport, CPQ fork.
 * Token validation is stubbed (no network, no jose): `validateToken` is
 * replaced, the same approach as the IT Glue fork's test. Everything after it
 * is real: the identity mapping, the CPQ.Write / CPQ.Admin app roles, the
 * audit line and the access policy.
 */

import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { Server as HttpServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthError, type EntraIdentity } from "../auth/types.js";

const validate = vi.hoisted(() => ({
  fn: undefined as undefined | ((token: string) => Promise<EntraIdentity>),
}));

vi.mock("../auth/middleware.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/middleware.js")>();
  return {
    ...actual,
    validateToken: (token: string) => {
      if (!validate.fn) throw new Error("validateToken stub not set");
      return validate.fn(token);
    },
  };
});

import { startHttpTransport } from "../index.js";

const S2S_SECRET = "s2s-do-not-log-7f3a9c-entra-test";
const STATIC_TOKEN = "static-bearer-token-for-cli-0123456789";
const servers: HttpServer[] = [];
let stderrLines: string[];
let cpqCalls: { method: string; url: string }[];

function s2s(): string {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=${createHmac("sha256", S2S_SECRET).update(`t=${t}`).digest("hex")}`;
}

function post(port: number, headers: Record<string, string>, body: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: "/mcp",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

const call = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});
const UPDATE = call("cpq_update_quote", { id: "q-1", fields: { name: "Renamed" } });
const READ = call("cpq_list_templates", {});
const DELETE = call("cpq_delete_quote_item", { quoteId: "q-1", id: "qi-1", confirm_destructive_action: true });

async function listen(): Promise<number> {
  const server = await startHttpTransport();
  servers.push(server);
  const info = server.address();
  if (!info || typeof info === "string") throw new Error("expected a TCP address");
  return info.port;
}

function audits(): Record<string, unknown>[] {
  return stderrLines.filter((l) => l.startsWith('{"type":"audit"')).map((l) => JSON.parse(l));
}

function identity(upn: string, roles: string[]): EntraIdentity {
  return { upn, roles, oid: "oid-1" };
}

const BEARER = { authorization: "Bearer fake.jwt.value" };

beforeEach(() => {
  stderrLines = [];
  cpqCalls = [];
  validate.fn = undefined;
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderrLines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      cpqCalls.push({ method: init?.method ?? "GET", url: String(input) });
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ id: "q-1", name: "Quote" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  vi.stubEnv("MCP_HTTP_PORT", "0");
  vi.stubEnv("MCP_HTTP_HOST", "127.0.0.1");
  vi.stubEnv("MCP_ALLOW_INSECURE_DEV", "");
  vi.stubEnv("CONDUIT_S2S_SECRET", S2S_SECRET);
  vi.stubEnv("AUTH_MODE", "env");
  vi.stubEnv("CPQ_ACCESS_KEY", "test-access-key");
  vi.stubEnv("CPQ_PUBLIC_KEY", "test-public-key");
  vi.stubEnv("CPQ_PRIVATE_KEY", "test-private-key");
  vi.stubEnv("MCP_OAUTH_ENABLED", "true");
  vi.stubEnv("MCP_SERVER_URL", "https://mcp.example.com");
  vi.stubEnv("AZURE_TENANT_ID", "tenant-id");
  vi.stubEnv("AZURE_CLIENT_ID", "client-id");
  vi.stubEnv("AZURE_AUDIENCE", "api://client-id");
  vi.stubEnv("AZURE_REQUIRED_ROLE", "");
  vi.stubEnv("AZURE_EXTRA_AUDIENCES", "");
  vi.stubEnv("MCP_BEARER_TOKEN", STATIC_TOKEN);
  vi.stubEnv("MCP_AUDIT", "on");
  vi.stubEnv("MCP_POLICY", "read");
  vi.stubEnv("PII_MODE", "off");
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Entra bearer is required when MCP_OAUTH_ENABLED=true", () => {
  it("answers 401 with a WWW-Authenticate pointer and no tool call when the token is missing", async () => {
    validate.fn = async () => {
      throw new Error("must not be called without a token");
    };
    const port = await listen();
    const res = await new Promise<{ status: number; www: string | undefined }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port,
          method: "POST",
          path: "/mcp",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-gateway-s2s": s2s() },
        },
        (r) => {
          r.resume();
          r.on("end", () => resolve({ status: r.statusCode ?? 0, www: r.headers["www-authenticate"] as string | undefined }));
        },
      );
      req.on("error", reject);
      req.write(JSON.stringify(READ));
      req.end();
    });
    expect(res.status).toBe(401);
    expect(res.www).toContain("https://mcp.example.com/.well-known/oauth-protected-resource");
    expect(cpqCalls).toHaveLength(0);
    expect(audits()).toHaveLength(0);
  });

  it("answers 401 with no tool call and no audit line when the token is rejected", async () => {
    validate.fn = async () => {
      throw new AuthError("Token expired", 401);
    };
    const port = await listen();
    const bad = await post(port, { "x-gateway-s2s": s2s(), ...BEARER }, READ);
    expect(bad.status).toBe(401);
    expect(bad.body).toContain("auth_failed");
    expect(audits()).toHaveLength(0);
    expect(cpqCalls).toHaveLength(0);
  });

  it("answers 403 when the token lacks the required app role", async () => {
    validate.fn = async () => {
      throw new AuthError("Missing required role", 403);
    };
    const port = await listen();
    const res = await post(port, { "x-gateway-s2s": s2s(), ...BEARER }, READ);
    expect(res.status).toBe(403);
    expect(cpqCalls).toHaveLength(0);
  });

  it("still requires X-Gateway-S2S before looking at the bearer", async () => {
    validate.fn = async () => identity("nick@tektrendz.com", ["CPQ.Access"]);
    const port = await listen();
    const res = await post(port, { ...BEARER }, READ);
    expect(res.status).toBe(401);
    expect(res.body).toContain("X-Gateway-S2S");
    expect(cpqCalls).toHaveLength(0);
  });

  it("in gateway mode a valid token still needs the three X-CPQ-* headers", async () => {
    vi.stubEnv("AUTH_MODE", "gateway");
    validate.fn = async () => identity("nick@tektrendz.com", ["CPQ.Access"]);
    const port = await listen();
    const res = await post(port, { "x-gateway-s2s": s2s(), ...BEARER }, READ);
    expect(res.status).toBe(401);
    expect(res.body).toContain("Missing credentials");
    expect(cpqCalls).toHaveLength(0);
  });
});

describe("Entra identity", () => {
  it("names the caller from the validated token", async () => {
    validate.fn = async () => identity("nick@tektrendz.com", ["CPQ.Access"]);
    const port = await listen();
    const res = await post(port, { "x-gateway-s2s": s2s(), ...BEARER }, READ);
    expect(res.status).toBe(200);
    expect(audits()[0]).toMatchObject({
      user: "nick@tektrendz.com",
      role: null,
      source: "entra",
      tool: "cpq_list_templates",
      status: "ok",
    });
  });

  it("CPQ.Access alone cannot write when the server default is read", async () => {
    validate.fn = async () => identity("nick@tektrendz.com", ["CPQ.Access"]);
    const port = await listen();
    const res = await post(port, { "x-gateway-s2s": s2s(), ...BEARER }, UPDATE);
    expect(res.body).toContain("Blocked by access policy");
    expect(cpqCalls).toHaveLength(0);
    expect(audits()[0]).toMatchObject({ status: "denied", reason: "policy:read" });
  });

  it("CPQ.Write adds write access, CPQ.Admin adds delete", async () => {
    validate.fn = async () => identity("nick@tektrendz.com", ["CPQ.Access", "CPQ.Write"]);
    const port = await listen();
    await post(port, { "x-gateway-s2s": s2s(), ...BEARER }, UPDATE);
    expect(cpqCalls.some((c) => c.method === "PATCH")).toBe(true);
    expect(audits()[0]).toMatchObject({ role: "write", source: "entra", status: "ok" });

    cpqCalls.length = 0;
    const blocked = await post(port, { "x-gateway-s2s": s2s(), ...BEARER }, DELETE);
    expect(blocked.body).toContain("Blocked by access policy");
    expect(cpqCalls).toHaveLength(0);

    validate.fn = async () => identity("sam@tektrendz.com", ["CPQ.Access", "CPQ.Admin"]);
    await post(port, { "x-gateway-s2s": s2s(), ...BEARER }, DELETE);
    expect(cpqCalls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("ignores X-Mcp-User and X-Mcp-Role when an Entra token validated", async () => {
    validate.fn = async () => identity("nick@tektrendz.com", ["CPQ.Access"]);
    const port = await listen();
    await post(port, { "x-gateway-s2s": s2s(), ...BEARER, "x-mcp-user": "mallory", "x-mcp-role": "admin" }, UPDATE);
    expect(audits()[0]).toMatchObject({ user: "nick@tektrendz.com", role: null, status: "denied" });
    expect(cpqCalls).toHaveLength(0);
  });

  it("logs the shared MCP_BEARER_TOKEN as cli-user without calling validateToken", async () => {
    validate.fn = async () => {
      throw new Error("must not be called for the static token");
    };
    const port = await listen();
    await post(port, { "x-gateway-s2s": s2s(), authorization: `Bearer ${STATIC_TOKEN}` }, READ);
    expect(audits()[0]).toMatchObject({ user: "cli-user", source: "static-token", role: null, status: "ok" });
  });

  it("does not put the Entra token, the S2S secret or the CPQ keys in any log line", async () => {
    validate.fn = async () => identity("nick@tektrendz.com", ["CPQ.Access"]);
    const port = await listen();
    await post(port, { "x-gateway-s2s": s2s(), ...BEARER }, READ);
    const all = stderrLines.join("\n");
    expect(all).not.toContain("fake.jwt.value");
    expect(all).not.toContain(S2S_SECRET);
    expect(all).not.toContain(STATIC_TOKEN);
    expect(all).not.toContain("test-private-key");
  });
});

describe("proxy in entra mode while OAuth is off", () => {
  it("refuses every /mcp request with auth_misconfigured", async () => {
    vi.stubEnv("MCP_OAUTH_ENABLED", "false");
    const port = await listen();
    const res = await post(port, { "x-gateway-s2s": s2s(), "x-mcp-auth": "entra" }, READ);
    expect(res.status).toBe(500);
    expect(res.body).toContain("auth_misconfigured");
    expect(cpqCalls).toHaveLength(0);
  });
});
