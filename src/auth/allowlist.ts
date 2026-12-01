// Access to this server is limited to the YNAB user IDs listed in the
// ALLOWED_YNAB_USER_IDS Worker secret (comma separated). A missing or empty
// list denies everyone.

export const OFFICIAL_YNAB_MCP_URL = "https://api.ynab.com/mcp";
export const OFFICIAL_YNAB_MCP_GUIDE_URL = "https://support.ynab.com/en_us/mcp-S1wvNaXAMe";

export type AccessDeniedStage = "callback" | "mcp";

type AllowlistEnv = { ALLOWED_YNAB_USER_IDS?: string };

function normalizeUserId(value: string) {
  return value.trim().toLowerCase();
}

export function parseAllowedYnabUserIds(raw: string | undefined): Set<string> {
  if (typeof raw !== "string") {
    return new Set();
  }

  return new Set(raw.split(",").map(normalizeUserId).filter(Boolean));
}

export function isYnabUserAllowed(env: AllowlistEnv, ynabUserId: string | undefined | null): boolean {
  if (typeof ynabUserId !== "string" || !normalizeUserId(ynabUserId)) {
    return false;
  }

  return parseAllowedYnabUserIds(env.ALLOWED_YNAB_USER_IDS).has(normalizeUserId(ynabUserId));
}

// One line per denial. Only the stage and the YNAB user ID: no tokens,
// emails, or budget data.
export function logAccessDenied(stage: AccessDeniedStage, ynabUserId: string | undefined | null) {
  console.warn(
    JSON.stringify({
      event: "ynab_access_denied",
      stage,
      ynabUserId: typeof ynabUserId === "string" && ynabUserId ? ynabUserId : "unknown",
    })
  );
}

export function accessDeniedMessage(ynabUserId: string | undefined | null) {
  const reference = typeof ynabUserId === "string" && ynabUserId ? ynabUserId : "unknown";
  return `YNAB has released an official MCP server and has asked third-party MCP servers like this one to stop serving people who sign in through YNAB, so this server is now private. Set up YNAB's official MCP (${OFFICIAL_YNAB_MCP_URL}) with its guide: ${OFFICIAL_YNAB_MCP_GUIDE_URL}. If you were invited, send this reference to Ivan: ${reference}.`;
}

export function accessDeniedMcpResponse(ynabUserId: string | undefined | null) {
  return new Response(
    JSON.stringify({
      error: "access_denied",
      error_description: accessDeniedMessage(ynabUserId),
    }),
    {
      status: 403,
      headers: { "Content-Type": "application/json" },
    }
  );
}

type FetchHandler<E> = {
  fetch(request: Request, env: E, ctx: ExecutionContext): Response | Promise<Response>;
};

// Wraps the /mcp handler. The OAuth provider has already validated the bearer
// token and put the grant's props on ctx.props, so this check runs on every MCP
// request, including ones from sessions created before the allowlist existed.
export function withYnabAllowlist<E extends AllowlistEnv>(handler: FetchHandler<E>): FetchHandler<E> {
  return {
    fetch(request, env, ctx) {
      const props = (ctx as ExecutionContext & { props?: { ynabUserId?: unknown } }).props;
      const ynabUserId = typeof props?.ynabUserId === "string" ? props.ynabUserId : undefined;

      if (!isYnabUserAllowed(env, ynabUserId)) {
        logAccessDenied("mcp", ynabUserId);
        return accessDeniedMcpResponse(ynabUserId);
      }

      return handler.fetch(request, env, ctx);
    },
  };
}
