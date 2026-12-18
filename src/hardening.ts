/**
 * TekTrendz hardening for the ConnectWise CPQ MCP server, in one place.
 *
 * Upstream registers its tools through a low-level `Server`: one `tools/list`
 * handler (the TOOLS array) and one `tools/call` handler (a dispatch on the
 * tool name). `hardenServer` replaces `server.setRequestHandler` on the
 * instance, so the handlers registered afterwards are wrapped without editing
 * upstream code:
 *
 *   tools/call:  guard (audit, access policy) -> PII -> upstream handler
 *   tools/list:  titles and annotations from one table (tool-annotations.ts);
 *                the quote card link is dropped when PII is on
 *
 * Call it right after `new Server(...)`, before any handler is registered.
 * Ported from the IT Glue MCP fork (same low-level Server design), SDK v1.
 */

import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { guardCallTool, type GuardConfig } from "./guard/wrap-guard.js";
import { ANONYMOUS, type Identity } from "./guard/identity.js";
import { piiCallTool, stripCardMeta } from "./pii/wrap-server.js";
import type { PiiContext } from "./pii/mask-json.js";
import { annotateTool } from "./tool-annotations.js";

export type CallToolHandler = (
  request: CallToolRequest,
  extra: unknown,
) => Promise<CallToolResult>;

export interface HardeningOptions {
  identity?: Identity;
  guard?: GuardConfig;
  pii?: PiiContext;
  /** Where audit lines go. Default: stderr. */
  emitAudit?: (line: string) => void;
}

type AnyHandler = (request: unknown, extra: unknown) => unknown;

interface ToolDef {
  name: string;
  _meta?: Record<string, unknown>;
}

export function hardenServer(server: Server, options: HardeningOptions = {}): void {
  const original = server.setRequestHandler.bind(server) as unknown as (
    schema: unknown,
    handler: AnyHandler,
  ) => void;
  const identity = options.identity ?? ANONYMOUS;

  (server as unknown as { setRequestHandler: unknown }).setRequestHandler = (
    schema: unknown,
    handler: AnyHandler,
  ) => {
    if (schema === CallToolRequestSchema) {
      // Innermost first. The one applied last is outermost: the guard.
      let wrapped: CallToolHandler = handler as CallToolHandler;
      if (options.pii) wrapped = piiCallTool(wrapped, options.pii);
      if (options.guard) {
        wrapped = guardCallTool(wrapped, {
          identity,
          config: options.guard,
          emit: options.emitAudit,
        });
      }
      return original(schema, wrapped as AnyHandler);
    }

    if (schema === ListToolsRequestSchema) {
      return original(schema, async (request, extra) => {
        const result = (await handler(request, extra)) as { tools: ToolDef[] };
        let tools = result.tools.map(annotateTool);
        if (options.pii) tools = tools.map(stripCardMeta);
        return { ...result, tools };
      });
    }

    return original(schema, handler);
  };
}
