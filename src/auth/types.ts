export interface EntraConfig {
  tenantId: string;
  // OAuth client app id (AZURE_CLIENT_ID). In split mode this is the shared
  // public-client registration; in single mode it is also the API app.
  clientId: string;
  // api://<API app id>. In single mode the API app id equals clientId.
  audience: string;
  // API app id parsed from `audience` (see resource.ts). Equals clientId when
  // `audience` is not a recognised form.
  apiAppId: string;
  // "single": one registration is client and API. "split": they differ.
  mode: "single" | "split";
  extraAudiences: string[]; // additional accepted audiences (e.g. Teams federated connector)
  requiredRole: string; // e.g. "CPQ.Access"
  serverUrl: string; // https://mcp.yourdomain.com (no trailing slash)
  bearerToken?: string; // static token for Claude Code CLI fallback
}

export interface EntraIdentity {
  upn: string;
  name?: string;
  roles: string[];
  oid: string;
}

export class AuthError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 401 | 403,
  ) {
    super(message);
    this.name = "AuthError";
  }
}
