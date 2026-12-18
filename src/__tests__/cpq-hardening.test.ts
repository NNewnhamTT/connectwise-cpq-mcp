/**
 * End-to-end hardening checks for the CPQ server on SDK v1: PII masking,
 * access policy, missing credentials, and audit lines. An in-memory MCP client
 * talks to the real createMcpServer. Only the network edge is stubbed: global
 * fetch (which the CPQ HTTP client uses), so no real call leaves the process.
 *
 * ASSUMPTION: stubbing global fetch is used instead of vi.mock of CpqClient
 * because it exercises the real handlers and the real request paths too.
 * ASSUMPTION: the CPQ response shapes below are copied from the type
 * definitions the field rules cite, not from a live CPQ response.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, type CpqCredentials } from "../mcp-server.js";

const CREDS: CpqCredentials = {
  accessKey: "test-access-key",
  publicKey: "test-public-key",
  privateKey: "test-private-key",
};
const PII_KEY = "unit-test-pii-key-not-a-secret-0123456789";

interface FetchCall {
  url: string;
  method: string;
  body: string | undefined;
}

let fetchCalls: FetchCall[];
let stderrLines: string[];
/** Test-supplied router: (url, method) -> JSON payload. */
let route: (url: string, method: string) => unknown;

function installFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      fetchCalls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
      if (method === "DELETE") return new Response(null, { status: 204 });
      return new Response(JSON.stringify(route(url, method)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
}

async function connect(credentials: CpqCredentials | null = CREDS): Promise<Client> {
  const server = createMcpServer(credentials ?? undefined);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

type CallResult = { isError?: boolean; content: { type: string; text?: string }[] };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallResult> {
  return (await client.callTool({ name, arguments: args })) as unknown as CallResult;
}

const textOf = (r: CallResult): string => r.content.map((c) => c.text ?? "").join("\n");

function audits(): Record<string, unknown>[] {
  return stderrLines.filter((l) => l.startsWith('{"type":"audit"')).map((l) => JSON.parse(l));
}

const CUSTOMER = {
  id: "qc-1",
  companyName: "Contoso Industrial Supply",
  firstName: "Jane",
  lastName: "Doe",
  email: "jane.doe@contoso.example",
  phone: "555-010-1234",
  address1: "100 Example Street",
};

beforeEach(() => {
  fetchCalls = [];
  stderrLines = [];
  route = () => [];
  installFetch();
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderrLines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  });
  vi.stubEnv("PII_MODE", "off");
  vi.stubEnv("PII_KEY", "");
  vi.stubEnv("MCP_AUDIT", "off");
  vi.stubEnv("MCP_POLICY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PII masking", () => {
  beforeEach(() => {
    vi.stubEnv("PII_MODE", "on");
    vi.stubEnv("PII_KEY", PII_KEY);
    route = (url) => (url.includes("/customers") ? [CUSTOMER] : []);
  });

  it("replaces person fields with tokens and leaves the company name readable", async () => {
    const client = await connect();
    const res = await call(client, "cpq_list_quote_customers", { quoteId: "q-1" });
    expect(res.isError).toBeFalsy();
    const text = textOf(res);

    for (const real of [CUSTOMER.firstName, CUSTOMER.lastName, CUSTOMER.email, CUSTOMER.phone, CUSTOMER.address1]) {
      expect(text, `${real} must not appear`).not.toContain(real);
    }
    const parsed = JSON.parse(text) as { customers: Record<string, string>[] };
    const c = parsed.customers[0];
    expect(c.firstName).toMatch(/^<PERSON_[^>]+>$/);
    expect(c.lastName).toMatch(/^<PERSON_[^>]+>$/);
    expect(c.email).toMatch(/^<EMAIL_[^>]+>$/);
    expect(c.phone).toMatch(/^<PHONE_[^>]+>$/);
    expect(c.address1).toMatch(/^<ADDRESS_[^>]+>$/);
    expect(c.companyName).toBe("Contoso Industrial Supply");
    expect(c.id).toBe("qc-1");
  });

  it("unmasks a token passed back in a tool argument before the CPQ client sees it", async () => {
    const client = await connect();
    const listed = JSON.parse(textOf(await call(client, "cpq_list_quote_customers", { quoteId: "q-1" }))) as {
      customers: Record<string, string>[];
    };
    const token = listed.customers[0].firstName;
    fetchCalls.length = 0;
    route = () => ({ id: "qc-1" });

    const res = await call(client, "cpq_update_quote_customer", {
      quoteId: "q-1",
      id: "qc-1",
      fields: { firstName: token },
    });
    expect(res.isError).toBeFalsy();
    const patch = fetchCalls.find((f) => f.method === "PATCH");
    expect(patch, "a PATCH reached the CPQ layer").toBeDefined();
    expect(patch!.body).toContain("Jane");
    expect(patch!.body).not.toContain("<PERSON_");
  });

  it("refuses an unknown token and never calls CPQ", async () => {
    const client = await connect();
    const res = await call(client, "cpq_update_quote_customer", {
      quoteId: "q-1",
      id: "qc-1",
      fields: { firstName: "<PERSON_0123456789>" },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("Unknown or expired PII token");
    expect(fetchCalls).toHaveLength(0);
  });

  it("leaves data readable when PII_MODE is off", async () => {
    vi.stubEnv("PII_MODE", "off");
    const client = await connect();
    const res = await call(client, "cpq_list_quote_customers", { quoteId: "q-1" });
    expect(textOf(res)).toContain("Jane");
    expect(textOf(res)).toContain("jane.doe@contoso.example");
  });

  it("fails closed on a PII_KEY that is too short", () => {
    vi.stubEnv("PII_KEY", "short");
    expect(() => createMcpServer(CREDS)).toThrow(/PII_KEY/);
  });

  it("strips the quote card link from tools/list only when PII is on", async () => {
    const onTools = (await (await connect()).listTools()).tools;
    const getQuoteOn = onTools.find((t) => t.name === "cpq_get_quote")!;
    expect(getQuoteOn._meta?.["ui/resourceUri"]).toBeUndefined();
    expect(getQuoteOn._meta?.ui).toBeUndefined();

    vi.stubEnv("PII_MODE", "off");
    const offTools = (await (await connect()).listTools()).tools;
    const getQuoteOff = offTools.find((t) => t.name === "cpq_get_quote")!;
    expect(getQuoteOff._meta?.["ui/resourceUri"]).toEqual(expect.stringContaining("ui://"));
  });
});

describe("access policy", () => {
  it("MCP_POLICY=read refuses cpq_update_quote and never calls CPQ", async () => {
    vi.stubEnv("MCP_POLICY", "read");
    const client = await connect();
    const res = await call(client, "cpq_update_quote", { id: "q-1", fields: { name: "Renamed" } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("Blocked by access policy");
    expect(textOf(res)).toContain("Nothing was sent");
    expect(fetchCalls).toHaveLength(0);
  });

  it("MCP_POLICY=read still allows a read tool", async () => {
    vi.stubEnv("MCP_POLICY", "read");
    route = () => [{ id: "t-1", name: "Template" }];
    const client = await connect();
    const res = await call(client, "cpq_list_templates");
    expect(res.isError).toBeFalsy();
    expect(fetchCalls.some((f) => f.method === "GET" && f.url.endsWith("/api/templates"))).toBe(true);
  });

  it("MCP_POLICY=write allows cpq_update_quote but refuses cpq_delete_quote", async () => {
    vi.stubEnv("MCP_POLICY", "write");
    route = () => ({ id: "q-1" });
    const client = await connect();

    const upd = await call(client, "cpq_update_quote", { id: "q-1", fields: { name: "Renamed" } });
    expect(upd.isError).toBeFalsy();
    expect(fetchCalls.some((f) => f.method === "PATCH")).toBe(true);

    fetchCalls.length = 0;
    const del = await call(client, "cpq_delete_quote", { id: "q-1", confirm_destructive_action: true });
    expect(del.isError).toBe(true);
    expect(textOf(del)).toContain("Blocked by access policy");
    expect(fetchCalls).toHaveLength(0);
  });

  it("MCP_POLICY=admin lets cpq_delete_quote reach the handler, which still needs explicit confirmation", async () => {
    vi.stubEnv("MCP_POLICY", "admin");
    route = () => ({ id: "q-1", name: "Quote A" });
    const client = await connect();

    // Without the confirm argument: past the guard, blocked by the consent gate, no DELETE.
    const blocked = await call(client, "cpq_delete_quote", { id: "q-1" });
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked)).toContain("Confirmation required");
    expect(textOf(blocked)).not.toContain("Blocked by access policy");
    expect(fetchCalls.some((f) => f.method === "DELETE")).toBe(false);

    const done = await call(client, "cpq_delete_quote", { id: "q-1", confirm_destructive_action: true });
    expect(done.isError).toBeFalsy();
    expect(fetchCalls.some((f) => f.method === "DELETE")).toBe(true);
  });

  it("fails closed on a bad MCP_POLICY value", () => {
    vi.stubEnv("MCP_POLICY", "readonly");
    expect(() => createMcpServer(CREDS)).toThrow(/MCP_POLICY/);
  });
});

describe("missing credentials", () => {
  it("returns isError with a clear message and makes no CPQ request", async () => {
    const client = await connect(null);
    const res = await call(client, "cpq_list_templates");
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toContain("Missing ConnectWise CPQ credentials");
    expect(text).toContain("CPQ_ACCESS_KEY");
    expect(text).toContain("X-CPQ-Access-Key");
    expect(fetchCalls).toHaveLength(0);
  });

  it("still serves tools/list without credentials", async () => {
    const client = await connect(null);
    expect((await client.listTools()).tools).toHaveLength(25);
  });

  it("returns isError for a blank credential value and makes no CPQ request", async () => {
    const client = await connect({ ...CREDS, privateKey: "   " });
    const res = await call(client, "cpq_list_templates");
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("Invalid ConnectWise CPQ credentials");
    expect(fetchCalls).toHaveLength(0);
  });
});

describe("audit lines", () => {
  beforeEach(() => {
    vi.stubEnv("MCP_AUDIT", "on");
  });

  it("log tool, class and argument lengths but no string argument values or credentials", async () => {
    const secretish = 'name = "Fabrikam Confidential Customer"';
    const client = await connect();
    await call(client, "cpq_search_quotes", { conditions: secretish, pageSize: 5 });

    const lines = audits();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      tool: "cpq_search_quotes",
      class: "read",
      status: "ok",
      args: { conditions: { len: secretish.length }, pageSize: 5 },
    });
    const raw = stderrLines.join("\n");
    expect(raw).not.toContain("Fabrikam");
    expect(raw).not.toContain(CREDS.accessKey);
    expect(raw).not.toContain(CREDS.publicKey);
    expect(raw).not.toContain(CREDS.privateKey);
  });

  it("log a denied call with its reason and no string values", async () => {
    vi.stubEnv("MCP_POLICY", "read");
    const client = await connect();
    await call(client, "cpq_update_quote", { id: "quote-guid-value", fields: { name: "Fabrikam Renamed" } });

    const lines = audits();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      tool: "cpq_update_quote",
      class: "write",
      status: "denied",
      reason: "policy:read",
      args: { id: { len: "quote-guid-value".length }, fields: "object" },
    });
    expect(stderrLines.join("\n")).not.toContain("quote-guid-value");
    expect(stderrLines.join("\n")).not.toContain("Fabrikam");
  });

  it("log PII tokens passed in arguments, never the real value", async () => {
    vi.stubEnv("PII_MODE", "on");
    vi.stubEnv("PII_KEY", PII_KEY);
    route = (url) => (url.includes("/customers") ? [CUSTOMER] : { id: "qc-1" });
    const client = await connect();
    const listed = JSON.parse(textOf(await call(client, "cpq_list_quote_customers", { quoteId: "q-1" }))) as {
      customers: Record<string, string>[];
    };
    const token = listed.customers[0].lastName;
    await call(client, "cpq_update_quote_customer", { quoteId: "q-1", id: "qc-1", fields: { lastName: token } });

    const update = audits().find((l) => l.tool === "cpq_update_quote_customer");
    expect(update).toBeDefined();
    expect(update!.tokens).toContain(token);
    expect(stderrLines.join("\n")).not.toContain("Doe");
    expect(stderrLines.join("\n")).not.toContain("jane.doe");
  });
});
