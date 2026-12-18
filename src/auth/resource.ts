// ---------------------------------------------------------------------------
// App registration layout
//
// "single": one Entra app registration is both the OAuth client and the API
//           (AZURE_CLIENT_ID is the API app; AZURE_AUDIENCE = api://<same id>).
// "split":  the API is one registration (AZURE_AUDIENCE = api://<API app id>)
//           and the OAuth client is a different, public-client registration
//           (AZURE_CLIENT_ID = the client app id).
//
// The API app id is read from AZURE_AUDIENCE, so no new environment variable is
// needed and the code can deploy before the secret switch.
// ---------------------------------------------------------------------------

export type RegistrationMode = "single" | "split";

export interface AppRegistrations {
  apiAppId: string;
  mode: RegistrationMode;
}

const GUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const AUDIENCE_PATTERN = new RegExp(`^(?:api://)?(${GUID})$`, "i");

/**
 * The API app id carried by an audience value: `api://<guid>` or a bare
 * `<guid>` (GUID match is case-insensitive). Returns null for any other form.
 */
export function parseApiAppId(audience: string): string | null {
  const match = AUDIENCE_PATTERN.exec(audience.trim());
  return match ? match[1]! : null;
}

let warnedUnparseableAudience = false;

/**
 * Work out the registration layout from the audience and client id. When the
 * audience is not a recognised form the API app id falls back to the client id
 * (single mode) and a warning is logged once. The warning carries no values.
 */
export function resolveAppRegistrations(audience: string, clientId: string): AppRegistrations {
  const parsed = parseApiAppId(audience);
  if (parsed === null) {
    if (!warnedUnparseableAudience) {
      warnedUnparseableAudience = true;
      console.error(
        "[auth] AZURE_AUDIENCE is not api://<app id> or a bare app id; assuming a single app registration",
      );
    }
    return { apiAppId: clientId, mode: "single" };
  }
  const mode: RegistrationMode = parsed.toLowerCase() === clientId.toLowerCase() ? "single" : "split";
  return { apiAppId: parsed, mode };
}

/** Test hook: lets a test observe the warn-once behaviour again. */
export function resetAudienceWarningForTests(): void {
  warnedUnparseableAudience = false;
}

/**
 * The app id of the API (the resource) for a config. In single mode this is
 * always the client id exactly as configured, which keeps single-mode output
 * identical to the pre-split code. Configs built without `mode` count as single.
 */
export function resourceAppId(config: { clientId: string; apiAppId?: string; mode?: RegistrationMode }): string {
  return config.mode === "split" && config.apiAppId ? config.apiAppId : config.clientId;
}
