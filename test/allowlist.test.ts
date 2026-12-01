import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isYnabUserAllowed,
  logAccessDenied,
  parseAllowedYnabUserIds,
  withYnabAllowlist,
} from "../src/auth/allowlist.js";

// Placeholder IDs only; real YNAB user IDs never belong in the repo.
const ALLOWED_ID = "00000000-0000-4000-8000-00000000000a";
const OTHER_ALLOWED_ID = "00000000-0000-4000-8000-00000000000b";
const DENIED_ID = "00000000-0000-4000-8000-00000000000d";

function createInnerHandler() {
  return {
    fetch: vi.fn(async () => new Response("inner", { status: 200 })),
  };
}

function ctxWithProps(props: unknown) {
  return { props, waitUntil: vi.fn(), passThroughOnException: vi.fn() } as unknown as ExecutionContext;
}

describe("auth/allowlist", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("parseAllowedYnabUserIds", () => {
    it("returns an empty set for a missing or blank value", () => {
      expect(parseAllowedYnabUserIds(undefined).size).toBe(0);
      expect(parseAllowedYnabUserIds("").size).toBe(0);
      expect(parseAllowedYnabUserIds(" , ,").size).toBe(0);
    });

    it("trims, lowercases and skips empty entries", () => {
      const ids = parseAllowedYnabUserIds(` ${ALLOWED_ID.toUpperCase()} ,, ${OTHER_ALLOWED_ID},`);
      expect([...ids].sort()).toEqual([ALLOWED_ID, OTHER_ALLOWED_ID]);
    });
  });

  describe("isYnabUserAllowed", () => {
    const env = { ALLOWED_YNAB_USER_IDS: `${ALLOWED_ID},${OTHER_ALLOWED_ID}` };

    it("allows a listed user", () => {
      expect(isYnabUserAllowed(env, ALLOWED_ID)).toBe(true);
      expect(isYnabUserAllowed(env, OTHER_ALLOWED_ID.toUpperCase())).toBe(true);
    });

    it("denies a user who is not listed", () => {
      expect(isYnabUserAllowed(env, DENIED_ID)).toBe(false);
    });

    it("denies everyone when the list is empty or missing", () => {
      expect(isYnabUserAllowed({ ALLOWED_YNAB_USER_IDS: "" }, ALLOWED_ID)).toBe(false);
      expect(isYnabUserAllowed({ ALLOWED_YNAB_USER_IDS: " , " }, ALLOWED_ID)).toBe(false);
      expect(isYnabUserAllowed({}, ALLOWED_ID)).toBe(false);
    });

    it("denies a missing or blank user ID even if the list has entries", () => {
      expect(isYnabUserAllowed(env, undefined)).toBe(false);
      expect(isYnabUserAllowed(env, "")).toBe(false);
      expect(isYnabUserAllowed(env, "  ")).toBe(false);
    });
  });

  describe("logAccessDenied", () => {
    it("writes one line with only the event, stage and user ID", () => {
      logAccessDenied("callback", DENIED_ID);

      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(JSON.parse(line)).toEqual({
        event: "ynab_access_denied",
        stage: "callback",
        ynabUserId: DENIED_ID,
      });
    });
  });

  describe("withYnabAllowlist (every MCP request)", () => {
    const request = new Request("https://worker.example/mcp", { method: "POST" });

    it("passes an allowed user's request through", async () => {
      const inner = createInnerHandler();
      const gated = withYnabAllowlist(inner);
      const ctx = ctxWithProps({ ynabUserId: ALLOWED_ID });

      const response = await gated.fetch(request, { ALLOWED_YNAB_USER_IDS: ALLOWED_ID }, ctx);

      expect(response.status).toBe(200);
      expect(inner.fetch).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it("cuts off an existing session whose user is not on the list", async () => {
      const inner = createInnerHandler();
      const gated = withYnabAllowlist(inner);
      // A session created before the allowlist existed: valid token, props carry the user ID.
      const ctx = ctxWithProps({ ynabUserId: DENIED_ID });

      const response = await gated.fetch(request, { ALLOWED_YNAB_USER_IDS: ALLOWED_ID }, ctx);

      expect(response.status).toBe(403);
      expect(inner.fetch).not.toHaveBeenCalled();
      const body = (await response.json()) as { error: string; error_description: string };
      expect(body.error).toBe("access_denied");
      expect(body.error_description.includes(DENIED_ID)).toBe(true);
      expect(body.error_description.includes("YNAB has released an official MCP server")).toBe(true);
      expect(body.error_description.includes("https://support.ynab.com/en_us/mcp-S1wvNaXAMe")).toBe(true);
      const reason = body.error_description.indexOf("stop serving people who sign in through YNAB");
      const reference = body.error_description.indexOf("send this reference to Ivan");
      expect(reason).toBeGreaterThan(-1);
      expect(reference).toBeGreaterThan(reason);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0][0]))).toEqual({
        event: "ynab_access_denied",
        stage: "mcp",
        ynabUserId: DENIED_ID,
      });
    });

    it("denies everyone when the list is empty or missing", async () => {
      const inner = createInnerHandler();
      const gated = withYnabAllowlist(inner);
      const ctx = ctxWithProps({ ynabUserId: ALLOWED_ID });

      const empty = await gated.fetch(request, { ALLOWED_YNAB_USER_IDS: "" }, ctx);
      const missing = await gated.fetch(request, {}, ctx);

      expect(empty.status).toBe(403);
      expect(missing.status).toBe(403);
      expect(inner.fetch).not.toHaveBeenCalled();
    });

    it("denies a request with no user context", async () => {
      const inner = createInnerHandler();
      const gated = withYnabAllowlist(inner);

      const response = await gated.fetch(request, { ALLOWED_YNAB_USER_IDS: ALLOWED_ID }, ctxWithProps(undefined));

      expect(response.status).toBe(403);
      expect(inner.fetch).not.toHaveBeenCalled();
      expect(JSON.parse(String(warn.mock.calls[0][0])).ynabUserId).toBe("unknown");
    });
  });
});
