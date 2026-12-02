import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindStateToSession, createOAuthState } from "../src/auth/session.js";
import type { OAuthStatePayload } from "../src/auth/types.js";
import app from "../src/oauth-app.js";

// Placeholder IDs and tokens only; real values never belong in the repo.
const ALLOWED_ID = "00000000-0000-4000-8000-00000000000a";
const DENIED_ID = "00000000-0000-4000-8000-00000000000d";
const ACCESS_TOKEN = "test-access-token-value";
const REFRESH_TOKEN = "test-refresh-token-value";

const oauthReqInfo = {
  responseType: "code",
  clientId: "client-1",
  redirectUri: "https://client.example/callback",
  scope: [],
  state: "client-state",
};

function createKvMock() {
  const storage = new Map<string, string>();
  return {
    storage,
    kv: {
      put: vi.fn(async (key: string, value: string) => {
        storage.set(key, value);
      }),
      get: vi.fn(async (key: string) => storage.get(key) ?? null),
      delete: vi.fn(async (key: string) => {
        storage.delete(key);
      }),
    } as unknown as KVNamespace,
  };
}

function stubYnab(userId: string) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "https://app.ynab.com/oauth/token") {
      return new Response(
        JSON.stringify({ access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, expires_in: 7200 }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url === "https://api.ynab.com/v1/user") {
      return new Response(JSON.stringify({ data: { user: { id: userId } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch in test: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function setup(options: { userId: string; allowlist: string | undefined; flow?: "grant" | "delete" }) {
  const { storage, kv } = createKvMock();
  const oauthProvider = {
    completeAuthorization: vi.fn(async () => ({ redirectTo: "https://client.example/callback?code=granted" })),
    listUserGrants: vi.fn(async () => ({ items: [{ id: "grant-1" }], cursor: undefined })),
    revokeGrant: vi.fn(async () => {}),
  };
  const env = {
    OAUTH_KV: kv,
    OAUTH_PROVIDER: oauthProvider,
    YNAB_OAUTH_CLIENT_ID: "client-id",
    YNAB_OAUTH_CLIENT_SECRET: "client-secret", // pragma: allowlist secret
    ...(options.allowlist === undefined ? {} : { ALLOWED_YNAB_USER_IDS: options.allowlist }),
  };

  const payload: OAuthStatePayload =
    options.flow === "delete"
      ? { flow: "delete", codeVerifier: "verifier" }
      : { flow: "grant", oauthReqInfo, codeVerifier: "verifier" };
  const { stateToken } = await createOAuthState(payload, kv);
  const { setCookie } = await bindStateToSession(stateToken);
  const cookie = setCookie.split(";")[0];

  const fetchMock = stubYnab(options.userId);
  const request = new Request(`https://worker.example/callback?state=${stateToken}&code=auth-code`, {
    headers: { Cookie: cookie },
  });

  return { storage, env, oauthProvider, fetchMock, request };
}

describe("/callback allowlist", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("completes authorization for an allowed user", async () => {
    const { storage, env, oauthProvider, request } = await setup({ userId: ALLOWED_ID, allowlist: ALLOWED_ID });

    const response = await app.fetch(request, env);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("https://client.example/callback?code=granted");
    expect(oauthProvider.completeAuthorization).toHaveBeenCalledTimes(1);
    expect(storage.has(`ynab:token:${ALLOWED_ID}`)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it("denies a user who is not on the list before any token or grant is stored", async () => {
    const { storage, env, oauthProvider, fetchMock, request } = await setup({
      userId: DENIED_ID,
      allowlist: ALLOWED_ID,
    });

    const response = await app.fetch(request, env);
    const html = await response.text();

    expect(response.status).toBe(403);
    expect(html.includes("Access denied")).toBe(true);
    expect(html.includes(DENIED_ID)).toBe(true);
    expect(html.includes("send this reference to Ivan")).toBe(true);
    expect(html.includes("https://api.ynab.com/mcp")).toBe(true);
    expect(oauthProvider.completeAuthorization).not.toHaveBeenCalled();
    expect(storage.has(`ynab:token:${DENIED_ID}`)).toBe(false);
    expect([...storage.keys()].some((key) => key.startsWith("ynab:token:"))).toBe(false);

    // Identity comes from /v1/user only; no budget endpoints are called.
    const calledUrls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(calledUrls).toEqual(["https://app.ynab.com/oauth/token", "https://api.ynab.com/v1/user"]);

    // One log line with the ID, and no tokens.
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(JSON.parse(line)).toEqual({ event: "ynab_access_denied", stage: "callback", ynabUserId: DENIED_ID });
    expect(line.includes(ACCESS_TOKEN)).toBe(false);
    expect(line.includes(REFRESH_TOKEN)).toBe(false);
  });

  it("escapes the user ID on the denied page and keeps the log to one JSON line", async () => {
    const hostileId = `x"><script>alert(1)</script>&'\nnext`;
    const { env, oauthProvider, request } = await setup({ userId: hostileId, allowlist: ALLOWED_ID });

    const response = await app.fetch(request, env);
    const html = await response.text();

    expect(response.status).toBe(403);
    expect(html.includes("<script>alert(1)</script>")).toBe(false);
    expect(html.includes("x&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&amp;&#39;")).toBe(true);
    expect(html.includes(ACCESS_TOKEN)).toBe(false);
    expect(html.includes(REFRESH_TOKEN)).toBe(false);
    expect(oauthProvider.completeAuthorization).not.toHaveBeenCalled();

    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line.includes("\n")).toBe(false);
    expect(JSON.parse(line).ynabUserId).toBe(hostileId);
  });

  it("explains on the denied page why the server is private, then shows the reference", async () => {
    const { env, request } = await setup({ userId: DENIED_ID, allowlist: ALLOWED_ID });

    const response = await app.fetch(request, env);
    const html = await response.text();

    expect(response.status).toBe(403);
    const released = html.indexOf("YNAB has released an official MCP server.");
    const asked = html.indexOf(
      "YNAB has asked third-party MCP servers like this one to stop serving people who sign in through YNAB, so this server is now private."
    );
    const reference = html.indexOf("send this reference to Ivan");
    const code = html.indexOf(DENIED_ID);
    expect(released).toBeGreaterThan(-1);
    expect(asked).toBeGreaterThan(released);
    expect(reference).toBeGreaterThan(asked);
    expect(code).toBeGreaterThan(reference);

    // The setup guide is the main next step; the server URL and supported clients are named.
    expect(html.includes('<a href="https://support.ynab.com/en_us/mcp-S1wvNaXAMe">')).toBe(true);
    expect(html.includes('class="link-button primary" href="https://support.ynab.com/en_us/mcp-S1wvNaXAMe"')).toBe(true);
    expect(html.includes("<code>https://api.ynab.com/mcp</code>")).toBe(true);
    expect(html.includes("Claude (including Claude Code) and ChatGPT (including Codex)")).toBe(true);

    // No email addresses on the page.
    expect(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(html)).toBe(false);
  });

  it("denies everyone, including would-be allowed users, when the list is empty", async () => {
    const { storage, env, oauthProvider, request } = await setup({ userId: ALLOWED_ID, allowlist: "" });

    const response = await app.fetch(request, env);

    expect(response.status).toBe(403);
    expect(oauthProvider.completeAuthorization).not.toHaveBeenCalled();
    expect(storage.has(`ynab:token:${ALLOWED_ID}`)).toBe(false);
  });

  it("denies everyone when the list is missing", async () => {
    const { env, oauthProvider, request } = await setup({ userId: ALLOWED_ID, allowlist: undefined });

    const response = await app.fetch(request, env);

    expect(response.status).toBe(403);
    expect(oauthProvider.completeAuthorization).not.toHaveBeenCalled();
  });

  it("still lets a user who is not on the list delete their stored data", async () => {
    const { storage, env, oauthProvider, request } = await setup({
      userId: DENIED_ID,
      allowlist: "",
      flow: "delete",
    });
    storage.set(`ynab:token:${DENIED_ID}`, "{}");
    storage.set(`ynab:prefs:${DENIED_ID}`, "{}");

    const response = await app.fetch(request, env);

    expect(response.status).toBe(200);
    expect(oauthProvider.revokeGrant).toHaveBeenCalledWith("grant-1", DENIED_ID);
    expect(storage.has(`ynab:token:${DENIED_ID}`)).toBe(false);
    expect(storage.has(`ynab:prefs:${DENIED_ID}`)).toBe(false);
  });
});
