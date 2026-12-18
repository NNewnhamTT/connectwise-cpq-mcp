#!/usr/bin/env node
/**
 * ConnectWise CPQ (Sell) MCP server, TekTrendz fork on MCP SDK v1.
 *
 * Transports:
 * - stdio (default): local Claude Desktop / CLI usage. Env-mode credentials.
 * - http: hosted deployment, stateless (fresh server + transport per request).
 *
 * Credentials via environment variables (env mode):
 *   CPQ_ACCESS_KEY / CPQ_PUBLIC_KEY / CPQ_PRIVATE_KEY
 * Or via gateway headers (AUTH_MODE=gateway), never falling back to env:
 *   X-CPQ-Access-Key / X-CPQ-Public-Key / X-CPQ-Private-Key
 *
 * HTTP transport refuses to start unless CONDUIT_S2S_SECRET is set to a real
 * secret. Known placeholders are rejected. MCP_ALLOW_INSECURE_DEV=1 is a
 * local-only escape hatch for an empty secret: it logs a warning, does not
 * enforce X-Gateway-S2S, and binds 127.0.0.1. A non-loopback MCP_HTTP_HOST
 * is refused in that mode. A configured secret honors MCP_HTTP_HOST; when
 * that variable is unset the process binds 0.0.0.0 (container default).
 * /health and /healthz stay unauthenticated and do not read credentials.
 * stdio does not use S2S auth.
 *
 * TekTrendz additions (ported from the ConnectWise Manage and IT Glue forks):
 *   Caller identity for the audit log and access policy (src/guard/): from the
 *   signing proxy's X-Mcp-User / X-Mcp-Role headers, trusted only after
 *   X-Gateway-S2S verifies, or from a validated Entra token.
 *
 * Entra ID OAuth 2.1 (optional, set MCP_OAUTH_ENABLED=true to activate):
 *   MCP_OAUTH_ENABLED   Enable Entra ID auth (default: false)
 *   MCP_SERVER_URL      Full public URL of this server
 *   AZURE_TENANT_ID     Entra tenant GUID
 *   AZURE_CLIENT_ID     App registration client ID
 *   AZURE_AUDIENCE      Token audience, typically api://<AZURE_CLIENT_ID>
 *   AZURE_REQUIRED_ROLE App role required on every request (default: CPQ.Access)
 *                       CPQ.Write and CPQ.Admin also grant access and raise the level.
 *   MCP_BEARER_TOKEN    Static bearer token fallback (user "cli-user")
 */

import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  GATEWAY_HEADERS,
  type CpqCredentials,
  createMcpServer,
  resolveEnvCredentials,
  resolveGatewayCredentials,
} from "./mcp-server.js";
import { verifyS2sHeader, S2S_HEADER } from "./s2s-verify.js";
import { getEntraConfig, createJwksClient, validateToken } from "./auth/middleware.js";
import {
  handleProtectedResource,
  handleAuthServerMetadata,
  handleRegister,
  handleAuthorize,
  handleToken,
} from "./auth/routes.js";
import { AuthError } from "./auth/types.js";
import {
  ANONYMOUS,
  identityFromEntra,
  identityFromProxyHeaders,
  type Identity,
} from "./guard/identity.js";
import { isValidHostHeader, parseRequestTarget } from "./request-target.js";

/**
 * Public example values. A copied placeholder must not verify as a real secret.
 * Compared case-insensitively after trim.
 */
const KNOWN_PLACEHOLDER_SECRETS = new Set([
  "replace-with-a-real-secret",
  "your-s2s-secret",
  "your-secret",
  "changeme",
  "change-me",
  "placeholder",
  "secret",
  "example",
  "replace-me",
  "s2s-secret",
]);

const LOOPBACK_HOST = "127.0.0.1";

const MISSING_S2S_SECRET_ERROR =
  "Refusing to start HTTP transport: CONDUIT_S2S_SECRET is empty. " +
  "Set CONDUIT_S2S_SECRET to the gateway-provisioned secret (openssl rand -hex 32), " +
  "or set MCP_ALLOW_INSECURE_DEV=1 for local development only.";

const PLACEHOLDER_S2S_SECRET_ERROR =
  "Refusing to start HTTP transport: CONDUIT_S2S_SECRET is a known placeholder. " +
  "Generate a secret with `openssl rand -hex 32` and set CONDUIT_S2S_SECRET to that value.";

const INSECURE_DEV_WARNING =
  "SECURITY WARNING: CONDUIT_S2S_SECRET is empty and MCP_ALLOW_INSECURE_DEV=1. " +
  "HTTP /mcp is starting with service-to-service authentication DISABLED, bound to 127.0.0.1 only. " +
  "Local development only; do not expose this port.";

const S2S_UNAUTHORIZED = {
  error:
    "Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.",
};

function refuseStart(message: string): never {
  console.error(message);
  process.exit(1);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** 127.0.0.1, the rest of 127.0.0.0/8, localhost, and ::1. */
function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.+)\]$/, "$1");
  if (normalized === "localhost" || normalized === "::1") return true;
  const bare = normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;
  const parts = bare.split(".");
  if (parts.length !== 4) return false;
  if (parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  return parts[0] === "127";
}

/**
 * Fail closed. A known placeholder is never a configured secret, including
 * when MCP_ALLOW_INSECURE_DEV=1 is also set. Empty is the only case the dev
 * flag may bypass, and that bypass does not check X-Gateway-S2S.
 * The secret value is never written to logs.
 */
function resolveS2sSecret(env: NodeJS.ProcessEnv = process.env): { secret: string; insecureDev: boolean } {
  const raw = (env.CONDUIT_S2S_SECRET ?? "").trim();
  if (raw && KNOWN_PLACEHOLDER_SECRETS.has(raw.toLowerCase())) {
    refuseStart(PLACEHOLDER_S2S_SECRET_ERROR);
  }
  if (raw) return { secret: raw, insecureDev: false };
  if (env.MCP_ALLOW_INSECURE_DEV === "1") {
    return { secret: "", insecureDev: true };
  }
  refuseStart(MISSING_S2S_SECRET_ERROR);
}

/**
 * No real secret: force 127.0.0.1. A non-loopback MCP_HTTP_HOST refuses to
 * start and is logged. A real secret honors MCP_HTTP_HOST; unset stays
 * 0.0.0.0 so existing container deploys keep their bind.
 */
function resolveBindHost(insecureDev: boolean, env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.MCP_HTTP_HOST ?? "").trim();
  if (!insecureDev) {
    return configured || "0.0.0.0";
  }
  if (configured === "" || isLoopbackBindHost(configured)) {
    return LOOPBACK_HOST;
  }
  refuseStart(
    `Refusing to start HTTP transport: MCP_ALLOW_INSECURE_DEV=1 without CONDUIT_S2S_SECRET ` +
      `only listens on ${LOOPBACK_HOST}. MCP_HTTP_HOST=${configured} is not loopback. ` +
      `Unset MCP_HTTP_HOST or set it to ${LOOPBACK_HOST}.`,
  );
}

export { createMcpServer } from "./mcp-server.js";

/**
 * Start with stdio transport (default for local/CLI usage)
 */
async function startStdioTransport(): Promise<void> {
  // Credentials may be absent: tools/call then answers a clear error.
  const server = createMcpServer(resolveEnvCredentials().creds);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("ConnectWise CPQ MCP server running on stdio");
}

/**
 * Start with HTTP Streamable transport (for Docker/cloud deployment).
 * Supports both env-based and gateway (header-based) credential modes.
 *
 * Returns the listening server so tests can close it. Signal handlers are
 * installed by `main`, not here.
 */
export async function startHttpTransport(): Promise<HttpServer> {
  const { secret: s2sSecret, insecureDev } = resolveS2sSecret();
  const port = parseInt(process.env.MCP_HTTP_PORT || "8080", 10);
  const host = resolveBindHost(insecureDev);
  if (insecureDev) {
    // Logged only after the loopback bind is accepted, so a refused
    // non-loopback host does not claim the server is starting.
    console.error(INSECURE_DEV_WARNING);
  }
  const isGatewayMode = process.env.AUTH_MODE === "gateway";

  // Entra ID auth (optional). Same code as the ConnectWise Manage and IT Glue forks.
  const oauthEnabled = process.env.MCP_OAUTH_ENABLED === "true";
  const entraConfig = oauthEnabled ? getEntraConfig() : null;
  const jwksClient = entraConfig ? createJwksClient(entraConfig) : null;
  if (entraConfig) {
    console.error(
      `[auth] Entra ID OAuth enabled — tenant: ${entraConfig.tenantId}, required role: ${entraConfig.requiredRole}`,
    );
    console.error(`[auth] Entra app registrations: ${entraConfig.mode}`);
    if (entraConfig.bearerToken) {
      console.error("[auth] Static bearer token fallback enabled (CLI/Desktop)");
    }
  }

  const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    // The request target is parsed against a fixed base, never against the
    // client-supplied Host header. A malformed Host or target gets 400: it
    // must not be able to throw here and end the process.
    const url = isValidHostHeader(req.headers.host) ? parseRequestTarget(req.url) : null;
    if (!url) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_request" }));
      return;
    }

    // OAuth discovery and proxy endpoints (only when OAuth is on)
    if (entraConfig) {
      const route = `${req.method} ${url.pathname}`;
      if (route === "GET /.well-known/oauth-protected-resource") {
        handleProtectedResource(res, entraConfig);
        return;
      }
      if (route === "GET /.well-known/oauth-authorization-server") {
        handleAuthServerMetadata(res, entraConfig);
        return;
      }
      if (route === "POST /register") {
        handleRegister(req, res, entraConfig).catch((err) => {
          console.error("[auth] /register error:", err instanceof Error ? err.name : "unknown");
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "internal_error" }));
          }
        });
        return;
      }
      if (route === "GET /authorize") {
        handleAuthorize(req, res, entraConfig);
        return;
      }
      if (route === "POST /token") {
        handleToken(req, res, entraConfig).catch((err) => {
          console.error("[auth] /token error:", err instanceof Error ? err.name : "unknown");
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "token_proxy_error" }));
          }
        });
        return;
      }
    }

    // Health endpoints — shallow, unauthenticated liveness. Must not read
    // vendor credentials: gateway mode has none at process start, and a
    // credential-gated probe would 503 forever.
    if (url.pathname === "/health" || url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          transport: "http",
          authMode: isGatewayMode ? "gateway" : "env",
          oauthEnabled,
          timestamp: new Date().toISOString(),
        })
      );
      return;
    }

    // MCP endpoint — stateless: fresh server + transport per request
    if (url.pathname === "/mcp") {
      // Empty s2sSecret is only reachable when MCP_ALLOW_INSECURE_DEV=1;
      // startup refuses otherwise. A configured secret is always enforced,
      // before any credential extraction.
      if (s2sSecret && !verifyS2sHeader(headerValue(req.headers[S2S_HEADER]), s2sSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify(S2S_UNAUTHORIZED));
        return;
      }

      // Only POST is supported in stateless mode
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method not allowed" },
          id: null,
        }));
        return;
      }

      // The signing proxy in entra mode checks nobody itself and relies on the
      // Entra check below. If OAuth is off here, nothing would check anyone, so
      // refuse. Trusted only because X-Gateway-S2S verified above.
      if (!oauthEnabled && s2sSecret && headerValue(req.headers["x-mcp-auth"]) === "entra") {
        console.error(
          "[auth] The signing proxy is in entra mode (PROXY_AUTH=entra) but MCP_OAUTH_ENABLED is not 'true'. Refusing every /mcp request.",
        );
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "auth_misconfigured",
            message: "The proxy expects Entra sign-in but MCP_OAUTH_ENABLED is not true on the server.",
          }),
        );
        return;
      }

      // Who is calling, for the audit log and the access policy. The proxy's
      // X-Mcp-* headers count only because X-Gateway-S2S verified above: only
      // the proxy holds that secret. Without a secret (insecure dev) they are
      // ignored. A validated Entra identity replaces them below.
      let callerIdentity: Identity =
        (s2sSecret
          ? identityFromProxyHeaders(
              headerValue(req.headers["x-mcp-user"]),
              headerValue(req.headers["x-mcp-role"]),
            )
          : undefined) ?? ANONYMOUS;

      if (entraConfig && jwksClient) {
        const authHeader = req.headers.authorization;
        if (!authHeader?.startsWith("Bearer ")) {
          res.writeHead(401, {
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer resource_metadata="${entraConfig.serverUrl}/.well-known/oauth-protected-resource"`,
          });
          res.end(JSON.stringify({ error: "unauthorized", message: "Bearer token required" }));
          return;
        }
        const token = authHeader.slice(7);
        // Static bearer token (Claude Code CLI / Desktop). Timing-safe compare.
        const staticTokenMatch =
          entraConfig.bearerToken !== undefined &&
          timingSafeEqual(
            createHash("sha256").update(token).digest(),
            createHash("sha256").update(entraConfig.bearerToken).digest(),
          );
        if (staticTokenMatch) {
          callerIdentity = { user: "cli-user", source: "static-token" };
          serveMcp(req, res, isGatewayMode, callerIdentity);
          return;
        }
        validateToken(token, entraConfig, jwksClient)
          .then((identity) => {
            serveMcp(req, res, isGatewayMode, identityFromEntra(identity.upn, identity.roles));
          })
          .catch((err) => {
            if (err instanceof AuthError) {
              res.writeHead(err.statusCode, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "auth_failed", message: err.message }));
            } else {
              console.error("[auth] Unexpected validation error:", err instanceof Error ? err.name : "unknown");
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "internal_error" }));
            }
          });
        return;
      }

      serveMcp(req, res, isGatewayMode, callerIdentity);
      return;
    }

    // 404 for everything else
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found", endpoints: ["/mcp", "/health", "/healthz"] }));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    httpServer.once("error", onError);
    httpServer.listen(port, host, () => {
      httpServer.off("error", onError);
      console.error(`ConnectWise CPQ MCP server listening on http://${host}:${port}/mcp`);
      console.error(`Health check available at http://${host}:${port}/health`);
      console.error(
        `Authentication mode: ${isGatewayMode ? "gateway (header-based)" : "env (environment variables)"}`
      );
      resolve();
    });
  });

  return httpServer;
}

/**
 * Serve one /mcp request after S2S and sign-in checks have passed.
 * Unchanged upstream logic, moved here so it can run after async Entra validation.
 */
function serveMcp(
  req: IncomingMessage,
  res: ServerResponse,
  isGatewayMode: boolean,
  identity: Identity,
): void {
  // In gateway mode, extract credentials from headers. Never fall back to
  // CPQ_* in the process environment: that is not request-scoped, and serving
  // it would hand the operator's tenant to whoever asked.
  let credentials: CpqCredentials | undefined;
  if (isGatewayMode) {
    const { creds, error } = resolveGatewayCredentials((name) => headerValue(req.headers[name]));
    if (error || !creds) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Missing credentials",
          message: error,
          required: GATEWAY_HEADERS,
        })
      );
      return;
    }
    credentials = creds;
  } else {
    credentials = resolveEnvCredentials().creds;
  }

  // Stateless: create fresh server + transport for each request
  const server = createMcpServer(credentials, { identity });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on("close", () => {
    transport.close();
    server.close();
  });

  server.connect(transport as unknown as Transport).then(() => {
    transport.handleRequest(req, res);
  }).catch((err) => {
    console.error("MCP transport error:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal error" },
        id: null,
      }));
    }
  });
}

// Start the server
async function main() {
  const transportType = process.env.MCP_TRANSPORT || "stdio";

  if (transportType === "http") {
    const httpServer = await startHttpTransport();
    const shutdown = async () => {
      console.error("Shutting down ConnectWise CPQ MCP server...");
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } else {
    await startStdioTransport();
  }
}

// Only bootstrap the server when run as a process, not when imported for tests.
if (process.env.VITEST !== "true" && process.env.NODE_ENV !== "test") {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
