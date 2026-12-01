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
  const { access_token, refresh_token } = (await tokenResponse.json()) as {
    access_token: string;
    refresh_token: string;
  };
  lastIssued = { clientId: client.clientId, refreshToken: refresh_token };
  return access_token;
}

let lastIssued: { clientId: string; refreshToken: string } | undefined;

async function refreshAccessToken(clientId: string, refreshToken: string) {
  const response = await fetchWorker(
    new Request("https://example.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }).toString(),
    }),
    undefined
  );
  expect(response.status).toBe(200);
  const { access_token } = (await response.json()) as { access_token: string };
  return access_token;
}

function mcpToolsList(accessToken: string, sessionId: string) {
  return new Request("https://example.com/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Mcp-Session-Id": sessionId,
      "Mcp-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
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

function mcpInitializedNotification(accessToken: string, sessionId: string) {
  return new Request("https://example.com/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Mcp-Session-Id": sessionId,
      "Mcp-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
}

type JsonRpcMessage = { id?: number; result?: Record<string, unknown>; error?: unknown };

// Reads a JSON or SSE response until the JSON-RPC message with the given id arrives.
async function readJsonRpc(response: Response, id: number): Promise<JsonRpcMessage> {
  if ((response.headers.get("content-type") || "").includes("application/json")) {
    return (await response.json()) as JsonRpcMessage;
  }

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) {
      buffer += decoder.decode(value, { stream: true });
    }
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) {
        continue;
      }
      const message = JSON.parse(line.slice(5).trim()) as JsonRpcMessage;
      if (message.id === id) {
        await reader.cancel();
        return message;
      }
    }
    if (done) {
      throw new Error(`No JSON-RPC message with id ${id}`);
    }
  }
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

  it("cuts off a live MCP session once its user is removed from the list", async () => {
    const accessToken = await issueAccessToken(ALLOWED_ID);

    const init = await fetchWorker(mcpInitialize(accessToken), ALLOWED_ID);
    expect(init.status).toBe(200);
    const sessionId = init.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    const initResult = await readJsonRpc(init, 1);
    expect(initResult.error).toBeUndefined();
    expect((initResult.result?.serverInfo as { name?: string } | undefined)?.name).toBe("ynab-mcp-server");

    const initialized = await fetchWorker(mcpInitializedNotification(accessToken, sessionId!), ALLOWED_ID);
    expect(initialized.status).toBe(202);
    await initialized.body?.cancel();

    const whileAllowed = await fetchWorker(mcpToolsList(accessToken, sessionId!), ALLOWED_ID);
    expect(whileAllowed.status).toBe(200);
    const toolsResult = await readJsonRpc(whileAllowed, 2);
    expect(toolsResult.error).toBeUndefined();
    const toolNames = ((toolsResult.result?.tools as { name: string }[] | undefined) ?? []).map((tool) => tool.name);
    expect(toolNames).toContain("ynab_list_budgets");

    // Same token, same session, but the user is no longer on the list.
    const afterRemoval = await fetchWorker(mcpToolsList(accessToken, sessionId!), DENIED_ID);
    expect(afterRemoval.status).toBe(403);
    const body = (await afterRemoval.json()) as { error: string };
    expect(body.error).toBe("access_denied");
  });

  it("denies a refreshed access token for a user who is not on the list", async () => {
    await issueAccessToken(DENIED_ID);
    const { clientId, refreshToken } = lastIssued!;

    const refreshed = await refreshAccessToken(clientId, refreshToken);
    const response = await fetchWorker(mcpInitialize(refreshed), ALLOWED_ID);

    expect(response.status).toBe(403);
    await response.body?.cancel();
  });

  it("lets an allowed user's session reach the MCP server", async () => {
    const accessToken = await issueAccessToken(ALLOWED_ID);

    const response = await fetchWorker(mcpInitialize(accessToken), ALLOWED_ID);

    expect(response.status).toBe(200);
    const result = await readJsonRpc(response, 1);
    expect(result.error).toBeUndefined();
    expect((result.result?.serverInfo as { name?: string } | undefined)?.name).toBe("ynab-mcp-server");
  });

  it("still returns 401 for a request without a token", async () => {
    const response = await fetchWorker(
      new Request("https://example.com/mcp", { method: "POST", body: "{}" }),
      ALLOWED_ID
    );

    expect(response.status).toBe(401);
  });
});
