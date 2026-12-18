/**
 * MCP tool annotations (spec 2025-06-18) for every tool, from one table.
 *
 * Each tool has a class and a human-readable title:
 *   read      readOnlyHint: true,  idempotentHint: true
 *   additive  readOnlyHint: false, destructiveHint: false  (create, add, upload)
 *   modify    readOnlyHint: false, destructiveHint: true   (update, delete: anything that
 *             changes or removes existing data)
 *
 * `openWorldHint` is deliberately not set.
 *
 * `annotateTool` is applied to each entry of the `tools/list` result in
 * hardening.ts, so it covers every tool the server lists, whatever the wrappers.
 * It sets the tool's top-level `title` and its `annotations`. Annotations a
 * tool sets itself are kept, except `openWorldHint` (dropped) and any
 * `readOnlyHint` / `destructiveHint` that contradict the class (the table wins).
 *
 * A tool missing from the table gets the cautious default (modify) and a title
 * made from its name, and the test in `__tests__/tool-annotations.test.ts`
 * fails, so a new tool must be classified on purpose.
 *
 * This module is side-effect free.
 */

export type AnnotationClass = "read" | "additive" | "modify";

interface ToolLike {
  name: string;
  title?: string;
  annotations?: Record<string, unknown>;
}

// [tool name, class, title]
const TABLE: ReadonlyArray<readonly [string, AnnotationClass, string]> = [
  ["cpq_test_connection", "read", "Test CPQ connection"],
  ["cpq_search_quotes", "read", "Search quotes"],
  ["cpq_get_quote", "read", "Get quote"],
  ["cpq_get_quote_versions", "read", "Get quote versions"],
  ["cpq_search_quote_items", "read", "Search quote items"],
  ["cpq_get_quote_item", "read", "Get quote item"],
  ["cpq_list_quote_customers", "read", "List quote customers"],
  ["cpq_search_quote_tabs", "read", "Search quote tabs"],
  ["cpq_list_quote_terms", "read", "List quote terms"],
  ["cpq_list_templates", "read", "List templates"],
  ["cpq_list_tax_codes", "read", "List tax codes"],
  ["cpq_list_recurring_revenues", "read", "List recurring revenues"],
  ["cpq_list_users", "read", "List users"],
  ["cpq_create_quote_from_template", "additive", "Create quote from template"],
  ["cpq_create_quote_item", "additive", "Create quote item"],
  ["cpq_create_quote_term", "additive", "Create quote term"],
  ["cpq_update_quote", "modify", "Update quote"],
  ["cpq_update_quote_item", "modify", "Update quote item"],
  ["cpq_update_quote_customer", "modify", "Update quote customer"],
  ["cpq_update_quote_term", "modify", "Update quote term"],
  ["cpq_delete_quote_item", "modify", "Delete quote item"],
  ["cpq_delete_quote_term", "modify", "Delete quote term"],
  ["cpq_delete_quote_customer", "modify", "Delete quote customer"],
  ["cpq_delete_quote_version", "modify", "Delete quote version"],
  ["cpq_delete_quote", "modify", "Delete quote"],
];

export const TOOL_CLASSES: ReadonlyMap<string, { class: AnnotationClass; title: string }> = new Map(
  TABLE.map(([name, cls, title]) => [name, { class: cls, title }]),
);

function titleFromName(name: string): string {
  const words = name.split("_").join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Return the tool with `title` and `annotations` set. An unknown tool is treated as a modifying write. */
export function annotateTool<T extends ToolLike>(tool: T): T {
  const entry = TOOL_CLASSES.get(tool.name);
  const tableTitle = entry?.title ?? titleFromName(tool.name);
  const existing = { ...(tool.annotations ?? {}) };
  delete existing.openWorldHint;

  const hints =
    entry?.class === "read"
      ? { readOnlyHint: true, idempotentHint: true }
      : entry?.class === "additive"
        ? { readOnlyHint: false, destructiveHint: false }
        : { readOnlyHint: false, destructiveHint: true };

  const title = (typeof existing.title === "string" && existing.title) || tool.title || tableTitle;
  // Table wins on the class-defining hints; other explicit hints (idempotentHint) are kept.
  const annotations = { ...hints, ...existing, ...pick(hints, ["readOnlyHint", "destructiveHint"]), title };
  return { ...tool, title, annotations };
}

function pick(obj: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (k in obj) out[k] = obj[k];
  return out;
}
