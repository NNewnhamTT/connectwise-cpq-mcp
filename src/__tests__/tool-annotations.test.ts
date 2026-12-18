/**
 * Every tool lists a title and read/write hints, with and without the PII and
 * guard wrappers. A tool missing from the table in tool-annotations.ts fails
 * here, so a new tool has to be classified.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp-server.js";
import { TOOL_CLASSES } from "../tool-annotations.js";

type ListedTool = {
  name: string;
  title?: string;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
};

async function listTools(): Promise<ListedTool[]> {
  const server = createMcpServer({ accessKey: "test-access-key", publicKey: "test-public-key", privateKey: "test-private-key" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  const res = await client.listTools();
  return res.tools as ListedTool[];
}

afterEach(() => {
  vi.unstubAllEnvs();
});

function checkAll(tools: ListedTool[]): void {
  expect(tools.length).toBe(25);
  for (const tool of tools) {
    const entry = TOOL_CLASSES.get(tool.name);
    expect(entry, `${tool.name} is missing from the table in src/tool-annotations.ts`).toBeDefined();
    expect(typeof tool.title, `${tool.name} title`).toBe("string");
    expect(tool.title!.length, `${tool.name} title`).toBeGreaterThan(0);
    expect(tool.annotations?.title, `${tool.name} annotations.title`).toBe(tool.title);
    expect(typeof tool.annotations?.readOnlyHint, `${tool.name} readOnlyHint`).toBe("boolean");
    expect(tool.annotations?.openWorldHint, `${tool.name} openWorldHint`).toBeUndefined();

    if (entry!.class === "read") {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.annotations?.idempotentHint, tool.name).toBe(true);
    } else {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(false);
      expect(typeof tool.annotations?.destructiveHint, `${tool.name} destructiveHint`).toBe("boolean");
      expect(tool.annotations?.destructiveHint, tool.name).toBe(entry!.class === "modify");
    }
  }
  // The table has no stale names.
  const listed = new Set(tools.map((t) => t.name));
  for (const name of TOOL_CLASSES.keys()) expect(listed.has(name), `${name} in table but not listed`).toBe(true);
  expect(TOOL_CLASSES.size).toBe(listed.size);
}

describe("tool annotations", () => {
  it("every tool has a title and read/write hints", async () => {
    checkAll(await listTools());
  });

  it("survives the PII and guard wrappers", async () => {
    vi.stubEnv("PII_MODE", "on");
    vi.stubEnv("PII_KEY", "e2e-test-key-not-a-secret");
    vi.stubEnv("MCP_AUDIT", "on");
    vi.stubEnv("MCP_POLICY", "admin");
    checkAll(await listTools());
  });

  it("the five cpq_delete_* tools are destructive, and only they plus the updates", async () => {
    const tools = await listTools();
    const deletes = tools.filter((t) => t.name.startsWith("cpq_delete_"));
    expect(deletes.map((t) => t.name).sort()).toEqual([
      "cpq_delete_quote",
      "cpq_delete_quote_customer",
      "cpq_delete_quote_item",
      "cpq_delete_quote_term",
      "cpq_delete_quote_version",
    ]);
    for (const t of deletes) {
      expect(t.annotations?.destructiveHint, t.name).toBe(true);
      expect(t.annotations?.readOnlyHint, t.name).toBe(false);
    }
    // Creates are additive (not destructive).
    for (const t of tools.filter((t) => t.name.startsWith("cpq_create_"))) {
      expect(t.annotations, t.name).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
    // Updates modify existing data.
    for (const t of tools.filter((t) => t.name.startsWith("cpq_update_"))) {
      expect(t.annotations, t.name).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
  });

  it("every get/search/list tool and cpq_test_connection is read-only", async () => {
    const tools = await listTools();
    const reads = tools.filter((t) => /^cpq_(get|search|list)_|^cpq_test_connection$/.test(t.name));
    expect(reads.length).toBe(13);
    for (const t of reads) {
      expect(t.annotations, t.name).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    }
  });
});
