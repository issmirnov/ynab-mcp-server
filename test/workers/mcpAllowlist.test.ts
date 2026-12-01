import { getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index.js";

// Placeholder IDs only; real YNAB user IDs never belong in the repo.
const ALLOWED_ID = "00000000-0000-4000-8000-00000000000a";
const DENIED_ID = "00000000-0000-4000-8000-00000000000d";
const REDIRECT_URI = "https://client.example/callback";

const noopHandler = { fetch: async () => new Response(null, { status: 404 }) };

function base64Url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function fetchWorker(request: Request, allowlist: string | undefined) {
  const testEnv = { ...env } as Env;
  if (allowlist === undefined) {
    delete testEnv.ALLOWED_YNAB_USER_IDS;
  } else {
    testEnv.ALLOWED_YNAB_USER_IDS = allowlist;
  }
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

// Creates a real grant and access token the way an already-connected MCP
// client would hold one, without going through YNAB.
async function issueAccessToken(ynabUserId: string) {
  const helpers = getOAuthApi(
    {
      apiRoute: "/mcp",
      apiHandler: noopHandler,
      defaultHandler: noopHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
    },
    env
  );

  const client = await helpers.createClient({
    redirectUris: [REDIRECT_URI],
    tokenEndpointAuthMethod: "none",
    clientName: "allowlist test client",
  });

  const codeVerifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  const codeChallenge = base64Url(new Uint8Array(digest));

  const { redirectTo } = await helpers.completeAuthorization({
    request: {
      responseType: "code",
      clientId: client.clientId,
      redirectUri: REDIRECT_URI,
      scope: [],
      state: "test-state",
      codeChallenge,
      codeChallengeMethod: "S256",
    },
    userId: ynabUserId,
    scope: [],
    metadata: {},
    props: { ynabUserId },
  });

  const code = new URL(redirectTo).searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenResponse = await fetchWorker(
    new Request("https://example.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: REDIRECT_URI,
        client_id: client.clientId,
        code_verifier: codeVerifier,
      }).toString(),
    }),
    undefined
  );
  expect(tokenResponse.status).toBe(200);
  const { access_token } = (await tokenResponse.json()) as { access_token: string };
  return access_token;
}

function mcpInitialize(accessToken: string) {
  return new Request("https://example.com/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "allowlist-test", version: "0.0.0" },
      },
    }),
  });
}

describe("/mcp allowlist with a real OAuth session", () => {
  it("cuts off an existing session whose user is not on the list", async () => {
    const accessToken = await issueAccessToken(DENIED_ID);

    const response = await fetchWorker(mcpInitialize(accessToken), ALLOWED_ID);

    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string; error_description: string };
    expect(body.error).toBe("access_denied");
    expect(body.error_description.includes(DENIED_ID)).toBe(true);
  });

  it("denies an existing session when the list is empty or missing", async () => {
    const accessToken = await issueAccessToken(ALLOWED_ID);

    const empty = await fetchWorker(mcpInitialize(accessToken), "");
    const missing = await fetchWorker(mcpInitialize(accessToken), undefined);

    expect(empty.status).toBe(403);
    expect(missing.status).toBe(403);
    await empty.body?.cancel();
    await missing.body?.cancel();
  });

  it("lets an allowed user's session reach the MCP server", async () => {
    const accessToken = await issueAccessToken(ALLOWED_ID);

    const response = await fetchWorker(mcpInitialize(accessToken), ALLOWED_ID);

    expect(response.status).toBe(200);
    await response.body?.cancel();
  });

  it("still returns 401 for a request without a token", async () => {
    const response = await fetchWorker(
      new Request("https://example.com/mcp", { method: "POST", body: "{}" }),
      ALLOWED_ID
    );

    expect(response.status).toBe(401);
  });
});
