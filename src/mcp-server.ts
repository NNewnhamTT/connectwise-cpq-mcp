/**
 * Shared MCP server factory for ConnectWise CPQ (Sell).
 *
 * This module is **side-effect free** (importing it never starts a transport)
 * so it can be reused by every entrypoint.
 *
 * TekTrendz fork: runs on MCP SDK v1 (`@modelcontextprotocol/sdk`), like the
 * ConnectWise Manage and IT Glue forks, so the guard, PII and Entra layers
 * ported from those forks apply unchanged. Upstream (WYRE-AI) is on SDK v2;
 * moving this fork to v2 is a separate task.
 *
 * `tools/list` returns the same module-scope TOOLS array for every caller.
 * No sessions, no per-user variance in the tool surface.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { CpqClient } from "./cpq-client/index.js";
import {
  CARD_RESOURCE_URI,
  MCP_APP_RESOURCE_MIME,
  applyBrandInjection,
  resolveBrandFromEnv,
} from "./card.builder.js";
import { QUOTE_CARD_HTML } from "./generated/quote-card-html.js";
import { handleToolCall } from "./handlers/index.js";
import { errorResult } from "./handlers/results.js";
import { TOOLS } from "./tools.js";
import { logger } from "./utils/logger.js";
import { hardenServer } from "./hardening.js";
import { loadGuardConfig } from "./guard/wrap-guard.js";
import type { Identity } from "./guard/identity.js";
import { loadPiiConfig, createPiiContext } from "./pii/index.js";

export const SERVER_NAME = "connectwise-cpq-mcp";
export const SERVER_VERSION = "1.0.0";

export interface CpqCredentials {
  accessKey: string;
  publicKey: string;
  privateKey: string;
}

/** Exact gateway header names (design.md §6) — lowercased by Node on receipt. */
export const GATEWAY_HEADERS = [
  "X-CPQ-Access-Key",
  "X-CPQ-Public-Key",
  "X-CPQ-Private-Key",
] as const;

/**
 * Build validated credentials from raw values. Returns `{ creds }` on
 * success or `{ error }` naming exactly what is missing. Shared by every
 * transport (env vars, Node HTTP gateway headers).
 */
export function buildCredentials(
  accessKey: string | undefined,
  publicKey: string | undefined,
  privateKey: string | undefined
): { creds?: CpqCredentials; error?: string } {
  const missing: string[] = [];
  if (!accessKey) missing.push("X-CPQ-Access-Key");
  if (!publicKey) missing.push("X-CPQ-Public-Key");
  if (!privateKey) missing.push("X-CPQ-Private-Key");
  if (missing.length > 0) {
    return {
      error:
        `Missing credentials: ${missing.join(", ")} ` +
        "(or CPQ_ACCESS_KEY / CPQ_PUBLIC_KEY / CPQ_PRIVATE_KEY in env mode)",
    };
  }
  return {
    creds: {
      accessKey: accessKey as string,
      publicKey: publicKey as string,
      privateKey: privateKey as string,
    },
  };
}

/** Resolve per-request gateway credentials from a (lowercased) header accessor. */
export function resolveGatewayCredentials(
  getHeader: (lowerName: string) => string | undefined
): { creds?: CpqCredentials; error?: string } {
  return buildCredentials(
    getHeader("x-cpq-access-key"),
    getHeader("x-cpq-public-key"),
    getHeader("x-cpq-private-key")
  );
}

/** Resolve env-mode credentials from CPQ_* environment variables. */
export function resolveEnvCredentials(
  env: Record<string, string | undefined> = process.env
): { creds?: CpqCredentials; error?: string } {
  return buildCredentials(env.CPQ_ACCESS_KEY, env.CPQ_PUBLIC_KEY, env.CPQ_PRIVATE_KEY);
}

// ── Pure request-handler bodies (exported for tests) ───────────────────────

export function listToolsResult(): { tools: typeof TOOLS } {
  // By reference, never rebuilt/sorted/filtered by this module.
  return { tools: TOOLS };
}

export function listResourcesResult() {
  return {
    resources: [
      {
        uri: CARD_RESOURCE_URI,
        name: "ConnectWise CPQ Quote Card",
        description: "MCP Apps card rendering a ConnectWise CPQ quote (read-only)",
        mimeType: MCP_APP_RESOURCE_MIME,
      },
    ],
  };
}

export function readResourceResult(uri: string) {
  if (uri !== CARD_RESOURCE_URI) {
    throw new Error(`Unknown resource: ${uri}`);
  }
  return {
    contents: [
      {
        uri,
        mimeType: MCP_APP_RESOURCE_MIME,
        // Ships neutral; operators brand at serve time via MCP_BRAND_* env vars.
        text: applyBrandInjection(QUOTE_CARD_HTML, resolveBrandFromEnv()),
      },
    ],
  };
}

/**
 * Create a fresh MCP server. Called once for stdio, per-request for HTTP.
 * Credentials may be absent (e.g. env mode without vars): `tools/list` still
 * serves the full surface; `tools/call` answers a clear isError result
 * instead of throwing.
 */
export function createMcpServer(
  credentials?: CpqCredentials,
  options: { identity?: Identity } = {}
): Server {
  // Throws on a bad PII_* / MCP_AUDIT / MCP_POLICY setting, so a misconfigured
  // server fails closed instead of serving unmasked or unguarded data.
  const piiConfig = loadPiiConfig();
  const guardConfig = loadGuardConfig();

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {}, resources: {} } }
  );

  // TekTrendz hardening: must wrap setRequestHandler before any handler is
  // registered. PII tokens are scoped to the CPQ credential (hashed in
  // createPiiContext); the private key is not part of the seed.
  hardenServer(server, {
    identity: options.identity,
    guard: guardConfig,
    pii: piiConfig
      ? createPiiContext(
          piiConfig,
          `cpq:${credentials?.accessKey ?? ""}:${credentials?.publicKey ?? ""}`
        )
      : undefined,
  });

  let client: CpqClient | undefined;

  server.setRequestHandler(ListToolsRequestSchema, async () => listToolsResult());
  server.setRequestHandler(ListResourcesRequestSchema, async () => listResourcesResult());
  server.setRequestHandler(ReadResourceRequestSchema, async (request) =>
    readResourceResult(request.params.uri)
  );

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    logger.debug("Tool call received", { tool: name });

    if (!credentials) {
      return errorResult(
        "Missing ConnectWise CPQ credentials. Set CPQ_ACCESS_KEY, CPQ_PUBLIC_KEY, and " +
          "CPQ_PRIVATE_KEY (env mode) or send the X-CPQ-Access-Key / X-CPQ-Public-Key / " +
          "X-CPQ-Private-Key gateway headers."
      );
    }
    try {
      client ??= new CpqClient(credentials);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResult(`Invalid ConnectWise CPQ credentials: ${message}`);
    }

    // SDK v1: no elicitation seam, so handlers get the empty context.
    return handleToolCall(client, name, (args ?? {}) as Record<string, unknown>);
  });

  return server;
}
