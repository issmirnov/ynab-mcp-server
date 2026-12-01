interface Env extends Cloudflare.Env {
  YNAB_OAUTH_CLIENT_ID: string;
  YNAB_OAUTH_CLIENT_SECRET: string;
  YNAB_OAUTH_SCOPE?: string;
  // Comma-separated YNAB user IDs allowed to connect. Missing or empty denies everyone.
  ALLOWED_YNAB_USER_IDS?: string;
}
