/**
 * Elicitation helpers, SDK v1 shim: no elicitation seam exists, so every
 * helper reports `unavailable` whatever the caller declares, and destructive
 * actions fail closed unless the explicit confirm argument is passed.
 */
import { describe, expect, it } from "vitest";
import {
  CONFIRM_ARG,
  confirmDestructive,
  elicitConfirmation,
  elicitSelection,
  elicitText,
  isRefusal,
  type ElicitationContext,
} from "../elicitation.js";

const FORM_CAPABLE: ElicitationContext = { clientCapabilities: { elicitation: {} } };
const ANSWERED: ElicitationContext = {
  clientCapabilities: { elicitation: {} },
  inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
};

describe("SDK v1 shim", () => {
  it.each([[{}], [FORM_CAPABLE], [ANSWERED]])("every helper is unavailable (%j)", (ctx) => {
    expect(elicitText(ctx, "m", "f").kind).toBe("unavailable");
    expect(elicitSelection(ctx, "m", "f", [{ value: "a", label: "A" }]).kind).toBe("unavailable");
    expect(elicitConfirmation(ctx, "m").kind).toBe("unavailable");
  });

  it("an unavailable outcome is not a refusal", () => {
    expect(isRefusal({ kind: "unavailable" })).toBe(false);
    expect(isRefusal({ kind: "declined" })).toBe(true);
    expect(isRefusal({ kind: "answer", value: false })).toBe(true);
    expect(isRefusal({ kind: "answer", value: true })).toBe(false);
  });
});

describe("confirmDestructive fails closed", () => {
  it("blocks without the explicit argument, even for a form-capable caller", () => {
    for (const ctx of [{}, FORM_CAPABLE, ANSWERED]) {
      const gate = confirmDestructive(ctx, {}, "Delete quote Q?");
      expect(gate.kind).toBe("blocked");
      if (gate.kind === "blocked") {
        expect(gate.message).toContain("Nothing was changed");
        expect(gate.message).toContain(CONFIRM_ARG);
      }
    }
  });

  it("proceeds only when the argument is exactly true", () => {
    expect(confirmDestructive({}, { [CONFIRM_ARG]: true }, "m").kind).toBe("proceed");
    for (const v of ["true", 1, "yes", false, null, undefined]) {
      expect(confirmDestructive({}, { [CONFIRM_ARG]: v }, "m").kind).toBe("blocked");
    }
  });
});
