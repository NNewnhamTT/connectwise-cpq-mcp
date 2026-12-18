/**
 * Elicitation helpers for MCP tool handlers, SDK v1 version (TekTrendz).
 *
 * Upstream (WYRE-AI) uses the SDK v2 multi round-trip seam (`inputRequired`).
 * This fork runs on SDK v1, which has no such seam, so every elicitation point
 * reports `unavailable` and handlers take their pre-elicitation fallback:
 * a default, or an error listing the candidates. Handler code is unchanged.
 *
 * Destructive actions still fail closed. `unavailable` is the absence of
 * consent, not consent, so `confirmDestructive` blocks unless the caller passes
 * `CONFIRM_ARG: true` explicitly. The access policy (guard) additionally
 * requires the admin level for every `cpq_delete_*` tool.
 *
 * UNVERIFIED: interactive confirmation through SDK v1 `server.elicitInput` was
 * not built. Revisit when the fork moves to SDK v2 (see the Knowledge_Base note).
 */

/** v1 never returns an input-required result. */
export type InputRequiredResult = never;

/** Per-request elicitation context, threaded in by the tools/call handler. */
export interface ElicitationContext {
  /** Kept for handler compatibility. Not used on SDK v1. */
  clientCapabilities?: unknown;
  /** Kept for handler compatibility. Not used on SDK v1. */
  inputResponses?: Record<string, unknown>;
}

/** The context used when no elicitation is possible (tests, direct calls). */
export const NO_ELICITATION: ElicitationContext = {};

/** The outcome of one elicitation point. */
export type ElicitOutcome<T> =
  /** The user answered — proceed with the value. */
  | { kind: "answer"; value: T }
  /** The user explicitly declined or cancelled. */
  | { kind: "declined" }
  /** Return `result` from the tool handler; the caller retries with the answer. */
  | { kind: "ask"; result: InputRequiredResult }
  /** The caller cannot answer elicitation — use the pre-elicitation fallback. */
  | { kind: "unavailable" };

export interface ElicitOption {
  value: string;
  label: string;
}

/** SDK v1: no elicitation seam. Every point reports `unavailable`. */
function elicit<T>(
  _ctx: ElicitationContext,
  _key: string,
  _properties: Record<string, unknown>,
  _message: string,
  _read: (content: Record<string, unknown>) => T | undefined
): ElicitOutcome<T> {
  return { kind: "unavailable" };
}

/** Ask the user to select from a list of options (keyed by `fieldName`). */
export function elicitSelection(
  ctx: ElicitationContext,
  message: string,
  fieldName: string,
  options: ElicitOption[]
): ElicitOutcome<string> {
  return elicit(
    ctx,
    fieldName,
    {
      [fieldName]: {
        type: "string",
        title: fieldName,
        description: `Select a ${fieldName}`,
        enum: options.map((o) => o.value),
        enumNames: options.map((o) => o.label),
      },
    },
    message,
    (content) => {
      const value = content[fieldName];
      // Untrusted input: only a value from the offered options counts.
      return options.some((o) => o.value === value) ? (value as string) : undefined;
    }
  );
}

/** Ask the user for a free-text input (keyed by `fieldName`). */
export function elicitText(
  ctx: ElicitationContext,
  message: string,
  fieldName: string,
  description?: string
): ElicitOutcome<string> {
  return elicit(
    ctx,
    fieldName,
    {
      [fieldName]: {
        type: "string",
        title: fieldName,
        description: description ?? `Enter ${fieldName}`,
      },
    },
    message,
    (content) => (typeof content[fieldName] === "string" ? (content[fieldName] as string) : undefined)
  );
}

/**
 * Ask the user to confirm an action (keyed `confirm`). An accepted
 * `confirm: false` reads as an answer of `false`, which — like `declined` —
 * means cancel. Destructive callers must not consume this outcome directly:
 * route them through `confirmDestructive`, which owns what `unavailable`
 * means for an irreversible action.
 */
export function elicitConfirmation(
  ctx: ElicitationContext,
  message: string
): ElicitOutcome<boolean> {
  return elicit(
    ctx,
    "confirm",
    {
      confirm: {
        type: "boolean",
        title: "Confirm",
        description: "Confirm this action",
      },
    },
    message,
    (content) => (typeof content.confirm === "boolean" ? content.confirm : undefined)
  );
}

/** True when the outcome means the user said no (declined or answered false). */
export function isRefusal(outcome: ElicitOutcome<boolean>): boolean {
  return outcome.kind === "declined" || (outcome.kind === "answer" && !outcome.value);
}

/**
 * The argument through which a caller that cannot be prompted supplies
 * confirmation for a destructive action. Declared to callers by
 * `CONFIRM_ARG_PROPERTY` — the gate below is only satisfiable because the
 * argument is visible in the destructive tools' input schemas.
 */
export const CONFIRM_ARG = "confirm_destructive_action";

/** Input-schema fragment for `CONFIRM_ARG`; spread into destructive tools' `properties`. */
export const CONFIRM_ARG_PROPERTY = {
  [CONFIRM_ARG]: {
    type: "boolean" as const,
    description:
      "Explicit confirmation for this irreversible action. Required only when the client " +
      "declared no elicitation capability and therefore cannot be prompted (e.g. the " +
      "gateway); interactive clients are prompted instead, and this argument never " +
      "suppresses that prompt.",
  },
};

/** What a destructive handler should do next. */
export type DestructiveGate =
  /** Confirmed — run the mutation. */
  | { kind: "proceed" }
  /** Return `result`; the caller retries with the user's answer. */
  | { kind: "ask"; result: InputRequiredResult }
  /** The user said no — cancel, in the handler's own words. */
  | { kind: "refused" }
  /** Nobody can confirm — return `message` as an error and mutate nothing. */
  | { kind: "blocked"; message: string };

/**
 * The consent gate for irreversible actions. Interactive callers are prompted
 * exactly as before. Callers that cannot be prompted must pass
 * `CONFIRM_ARG: true`; without it the action is BLOCKED, because a client that
 * cannot answer has not consented (see the module header).
 *
 * The prompt always wins where it is available: passing the argument never
 * skips a confirmation an interactive user would otherwise have seen.
 */
export function confirmDestructive(
  ctx: ElicitationContext,
  args: Record<string, unknown>,
  message: string
): DestructiveGate {
  const outcome = elicitConfirmation(ctx, message);
  if (outcome.kind === "ask") return { kind: "ask", result: outcome.result };
  if (outcome.kind === "unavailable") {
    if (args[CONFIRM_ARG] === true) return { kind: "proceed" };
    return {
      kind: "blocked",
      message:
        "Confirmation required, but this client cannot be prompted for it (it declared " +
        `no elicitation capability). Nothing was changed. Pending action: ${message} ` +
        `To proceed, re-invoke this tool with "${CONFIRM_ARG}": true.`,
    };
  }
  return isRefusal(outcome) ? { kind: "refused" } : { kind: "proceed" };
}
