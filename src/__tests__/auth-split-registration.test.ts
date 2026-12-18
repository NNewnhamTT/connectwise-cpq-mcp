/**
 * Entra client/API app registration split.
 *
 * "single": one registration is both OAuth client and API (today's layout).
 * "split":  the API is one registration (AZURE_AUDIENCE = api://<API app id>)
 *           and the OAuth client is a separate public-client registration
 *           (AZURE_CLIENT_ID).
 *
 * All ids below are placeholders.
 */

import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWK } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAudiences, getEntraConfig, validateToken } from "../auth/middleware.js";
import {
  parseApiAppId,
  resetAudienceWarningForTests,
  resolveAppRegistrations,
} from "../auth/resource.js";
import {
  entraScope,
  handleAuthorize,
  handleAuthServerMetadata,
  handleProtectedResource,
  handleRegister,
  handleToken,
} from "../auth/routes.js";
import type { EntraConfig } from "../auth/types.js";

const TENANT_ID = "00000000-0000-0000-0000-0000000000aa";
const CLIENT_APP = "11111111-1111-1111-1111-111111111111";
const API_APP = "22222222-2222-2222-2222-222222222222";

function makeConfig(over: Partial<EntraConfig>): EntraConfig {
  return {
    tenantId: TENANT_ID,
    clientId: CLIENT_APP,
    audience: `api://${API_APP}`,
    apiAppId: API_APP,
    mode: "split",
    extraAudiences: [],
    requiredRole: "CPQ.Access",
    serverUrl: "https://mcp.contoso.com",
    ...over,
  };
}

const splitConfig = makeConfig({});
const singleConfig = makeConfig({
  clientId: API_APP,
  audience: `api://${API_APP}`,
  apiAppId: API_APP,
  mode: "single",
});

function fakeResponse() {
  const captured: { status?: number; headers?: Record<string, unknown>; body?: string } = {};
  const res = {
    writeHead(status: number, headers?: Record<string, unknown>) {
      captured.status = status;
      captured.headers = headers;
      return res;
    },
    end(body?: string) {
      captured.body = body;
    },
  } as unknown as ServerResponse;
  return { res, captured };
}

function formRequest(body: string): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage;
  queueMicrotask(() => {
    (req as unknown as EventEmitter).emit("data", Buffer.from(body));
    (req as unknown as EventEmitter).emit("end");
  });
  return req;
}

// ---------------------------------------------------------------------------
// Audience parsing and mode detection
// ---------------------------------------------------------------------------

describe("parseApiAppId", () => {
  it("accepts api://<guid>", () => {
    expect(parseApiAppId(`api://${API_APP}`)).toBe(API_APP);
  });

  it("accepts a bare guid, case-insensitively", () => {
    expect(parseApiAppId(API_APP)).toBe(API_APP);
    expect(parseApiAppId("AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE")).toBe(
      "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
    );
  });

  it.each(["api://contoso.com/mcp", "https://mcp.contoso.com", "api://not-a-guid", "", `api://${API_APP}/x`])(
    "returns null for %j",
    (value) => {
      expect(parseApiAppId(value)).toBeNull();
    },
  );
});

describe("resolveAppRegistrations", () => {
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetAudienceWarningForTests();
    errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    errorLog.mockRestore();
  });

  it("is split when the audience app differs from the client", () => {
    expect(resolveAppRegistrations(`api://${API_APP}`, CLIENT_APP)).toEqual({
      apiAppId: API_APP,
      mode: "split",
    });
  });

  it("is single when the audience app equals the client, ignoring case", () => {
    expect(resolveAppRegistrations(`api://${API_APP.toUpperCase()}`, API_APP)).toMatchObject({ mode: "single" });
    expect(resolveAppRegistrations(API_APP, API_APP)).toEqual({ apiAppId: API_APP, mode: "single" });
  });

  it("falls back to single with apiAppId = clientId for any other audience, and warns once without values", () => {
    const first = resolveAppRegistrations("api://contoso.com/mcp", CLIENT_APP);
    const second = resolveAppRegistrations("api://contoso.com/mcp", CLIENT_APP);

    expect(first).toEqual({ apiAppId: CLIENT_APP, mode: "single" });
    expect(second).toEqual(first);
    expect(errorLog).toHaveBeenCalledTimes(1);
    const line = String(errorLog.mock.calls[0]![0]);
    expect(line).not.toContain("contoso");
    expect(line).not.toContain(CLIENT_APP);
  });
});

describe("getEntraConfig", () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
  });

  function setEnv(audience: string, clientId: string) {
    process.env.AZURE_TENANT_ID = TENANT_ID;
    process.env.AZURE_CLIENT_ID = clientId;
    process.env.AZURE_AUDIENCE = audience;
    process.env.MCP_SERVER_URL = "https://mcp.contoso.com/";
  }

  it("sets apiAppId and mode", () => {
    setEnv(`api://${API_APP}`, CLIENT_APP);
    expect(getEntraConfig()).toMatchObject({ apiAppId: API_APP, mode: "split", clientId: CLIENT_APP });

    setEnv(`api://${API_APP}`, API_APP);
    expect(getEntraConfig()).toMatchObject({ apiAppId: API_APP, mode: "single" });
  });
});

// ---------------------------------------------------------------------------
// entraScope
// ---------------------------------------------------------------------------

describe("entraScope", () => {
  it("single mode names the client app (same as the API app)", () => {
    expect(entraScope(singleConfig)).toBe(
      `${API_APP}/access_as_user openid profile email offline_access`,
    );
  });

  it("split mode names the API app, not the client app", () => {
    const scope = entraScope(splitConfig);
    expect(scope).toBe(`${API_APP}/access_as_user openid profile email offline_access`);
    expect(scope).not.toContain(CLIENT_APP);
    expect(scope).not.toContain("api://");
  });

  it("treats a config with no mode as single (uses clientId exactly as configured)", () => {
    const legacy = { tenantId: TENANT_ID, clientId: "Client-Guid" } as EntraConfig;
    expect(entraScope(legacy)).toBe("Client-Guid/access_as_user openid profile email offline_access");
  });
});

// ---------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------

describe("metadata scopes", () => {
  function json(fn: (res: ServerResponse) => void) {
    const { res, captured } = fakeResponse();
    fn(res);
    return JSON.parse(captured.body!) as { scopes_supported: string[] };
  }

  it("single mode advertises api://<clientId>", () => {
    expect(json((r) => handleProtectedResource(r, singleConfig)).scopes_supported).toEqual([
      `api://${API_APP}/access_as_user`,
    ]);
    expect(json((r) => handleAuthServerMetadata(r, singleConfig)).scopes_supported).toEqual([
      `api://${API_APP}/access_as_user`,
      "openid",
      "profile",
      "email",
      "offline_access",
    ]);
  });

  it("split mode advertises api://<API app id>, never the client app", () => {
    const prm = json((r) => handleProtectedResource(r, splitConfig));
    const as = json((r) => handleAuthServerMetadata(r, splitConfig));
    expect(prm.scopes_supported).toEqual([`api://${API_APP}/access_as_user`]);
    expect(as.scopes_supported).toEqual([
      `api://${API_APP}/access_as_user`,
      "openid",
      "profile",
      "email",
      "offline_access",
    ]);
    expect(JSON.stringify([prm, as])).not.toContain(CLIENT_APP);
  });
});

// ---------------------------------------------------------------------------
// /register, /authorize, /token keep client_id = the client app
// ---------------------------------------------------------------------------

describe("client_id stays the client app in split mode", () => {
  it("/register returns the client app id", async () => {
    const { res, captured } = fakeResponse();
    await handleRegister(formRequest(JSON.stringify({ redirect_uris: ["https://app.contoso.com/cb"] })), res, splitConfig);
    expect(JSON.parse(captured.body!).client_id).toBe(CLIENT_APP);
  });

  it("/authorize sends the client app id and the API scope", () => {
    const { res, captured } = fakeResponse();
    const req = {
      url: "/authorize?response_type=code&client_id=ignored&scope=ignored&state=s",
      headers: { host: "mcp.contoso.com" },
    } as unknown as IncomingMessage;

    handleAuthorize(req, res, splitConfig);

    const location = new URL(String(captured.headers?.Location));
    expect(location.searchParams.get("client_id")).toBe(CLIENT_APP);
    expect(location.searchParams.get("scope")).toBe(entraScope(splitConfig));
  });
});

// ---------------------------------------------------------------------------
// Token audience list and validation
// ---------------------------------------------------------------------------

describe("buildAudiences", () => {
  it("single mode: audience, client id, api://client id, extras (unchanged)", () => {
    const cfg = makeConfig({
      clientId: API_APP,
      audience: `api://${API_APP}`,
      apiAppId: API_APP,
      mode: "single",
      extraAudiences: ["api://auth-extra/x"],
    });
    expect(buildAudiences(cfg)).toEqual([`api://${API_APP}`, API_APP, "api://auth-extra/x"]);
  });

  it("split mode: audience, API app id, api://API app id, extras; no client app", () => {
    const cfg = makeConfig({ extraAudiences: ["api://auth-extra/x", API_APP] });
    const list = buildAudiences(cfg);
    expect(list).toEqual([`api://${API_APP}`, API_APP, "api://auth-extra/x"]);
    expect(list).not.toContain(CLIENT_APP);
    expect(list).not.toContain(`api://${CLIENT_APP}`);
  });
});

describe("validateToken (split mode, real signature check against a local key set)", () => {
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
  let jwks: Parameters<typeof validateToken>[2];
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    const pair = await generateKeyPair("RS256");
    privateKey = pair.privateKey;
    const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    jwks = createLocalJWKSet({ keys: [jwk] }) as unknown as Parameters<typeof validateToken>[2];
    errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    errorLog.mockRestore();
  });

  function sign(aud: string): Promise<string> {
    return new SignJWT({ tid: TENANT_ID, roles: ["CPQ.Access"], upn: "user@contoso.com", oid: "oid-1" })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(`https://login.microsoftonline.com/${TENANT_ID}/v2.0`)
      .setAudience(aud)
      .setSubject("sub-1")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);
  }

  it("accepts a token whose aud is the API app id", async () => {
    const identity = await validateToken(await sign(API_APP), splitConfig, jwks);
    expect(identity.upn).toBe("user@contoso.com");
  });

  it("accepts a token whose aud is api://<API app id>", async () => {
    await expect(validateToken(await sign(`api://${API_APP}`), splitConfig, jwks)).resolves.toBeDefined();
  });

  it("rejects a token whose aud is the client app id", async () => {
    await expect(validateToken(await sign(CLIENT_APP), splitConfig, jwks)).rejects.toMatchObject({
      statusCode: 401,
    });
    await expect(validateToken(await sign(`api://${CLIENT_APP}`), splitConfig, jwks)).rejects.toMatchObject({
      statusCode: 401,
    });
  });

  it("single mode still accepts a token whose aud is the client app id", async () => {
    await expect(validateToken(await sign(API_APP), singleConfig, jwks)).resolves.toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Token grant allowlist (both modes)
// ---------------------------------------------------------------------------

describe.each([
  ["single", singleConfig],
  ["split", splitConfig],
] as const)("handleToken grant allowlist (%s mode)", (_name, config) => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let errorLog: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ access_token: "x" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    errorLog.mockRestore();
  });

  it.each([
    "password",
    "client_credentials",
    "urn:ietf:params:oauth:grant-type:device_code",
    "SECRET-GRANT",
  ])("rejects grant_type %s with 400 before contacting Entra", async (grant) => {
    const { res, captured } = fakeResponse();
    const body = new URLSearchParams({ grant_type: grant, username: "u", password: "SECRET-PW" }).toString();

    await handleToken(formRequest(body), res, config);

    expect(captured.status).toBe(400);
    expect(JSON.parse(captured.body!)).toEqual({ error: "unsupported_grant_type" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledTimes(1);
    const line = String(errorLog.mock.calls[0]![0]);
    expect(JSON.parse(line)).toEqual({ event: "token_grant_rejected", grant: "other" });
    expect(line).not.toContain("SECRET");
  });

  it("rejects a request with no grant_type", async () => {
    const { res, captured } = fakeResponse();
    await handleToken(formRequest("code=c"), res, config);
    expect(captured.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["authorization_code", "refresh_token"])("forwards grant_type %s to Entra", async (grant) => {
    const { res, captured } = fakeResponse();
    const body = new URLSearchParams({ grant_type: grant, code: "c", refresh_token: "r" }).toString();

    await handleToken(formRequest(body), res, config);

    expect(captured.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URLSearchParams(String(fetchMock.mock.calls[0]![1].body)).get("client_id")).toBe(config.clientId);
  });
});
