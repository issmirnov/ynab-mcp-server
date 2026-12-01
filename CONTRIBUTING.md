# Contributing

This document is for contributors, operators, and anyone self-hosting `ynab-mcp-server`.

The main [README.md](/home/vania/Projects/3.third_party/ynab-mcp-server.4/README.md) is intentionally written for end users connecting the hosted service in ChatGPT or Claude.

## Project Overview

This codebase provides:

- remote MCP on Cloudflare Workers at `/mcp`
- MCP client OAuth via `@cloudflare/workers-oauth-provider`
- upstream YNAB OAuth using the authorization code flow
- per-user token storage in Cloudflare KV
- YNAB tools mounted behind request-scoped auth

## Architecture

- `src/index.ts`: Worker entrypoint, MCP Durable Object, OAuth provider wiring
- `src/oauth-app.ts`: consent, callback, privacy, and account-management routes
- `src/auth/ynab.ts`: YNAB OAuth exchange and refresh logic
- `src/mcp/registerTools.ts`: remote MCP tool registration
- `src/tools/`: YNAB tool implementations executed with request-scoped auth

## Local Development

1. Install dependencies:

```bash
npm install
```

2. Generate Worker types if needed:

```bash
npm run cf-typegen
```

3. Add local secrets with Wrangler or `.dev.vars`.

4. Start the Worker:

```bash
npm run dev
```

Local MCP endpoint:

```text
http://localhost:8788/mcp
```

## Cloudflare Deployment

### Requirements

- a Cloudflare account
- a YNAB OAuth application
- one Cloudflare KV namespace bound as `OAUTH_KV`
- a deployed Worker with a Durable Object binding for `YnabMCP`

### Setup

1. Create the KV namespace:

```bash
wrangler kv namespace create OAUTH_KV
```

Copy the namespace ID into `wrangler.jsonc`.

2. Create the YNAB OAuth app and configure:

- Homepage URL: `https://<your-domain>`
- Redirect URL: `https://<your-domain>/callback`

Required secrets:

- `YNAB_OAUTH_CLIENT_ID`
- `YNAB_OAUTH_CLIENT_SECRET`

Access list:

- `ALLOWED_YNAB_USER_IDS`: comma-separated YNAB user IDs that may connect. A missing or empty value denies everyone, including the operator. Keep the IDs out of the repository.

Optional:

- `YNAB_OAUTH_SCOPE=read-only` for a read-only deployment

3. Set Worker secrets:

```bash
wrangler secret put YNAB_OAUTH_CLIENT_ID
wrangler secret put YNAB_OAUTH_CLIENT_SECRET
wrangler secret put ALLOWED_YNAB_USER_IDS
wrangler secret put YNAB_OAUTH_SCOPE
```

### Access list

The server checks `ALLOWED_YNAB_USER_IDS` in two places:

- in `/callback`, after reading the user's ID from YNAB's `/v1/user` endpoint and before storing any token or creating a grant
- on every `/mcp` request, so sessions created before a user was removed stop working at once

A denied user gets HTTP 403. The `/callback` page shows the user's YNAB user ID as a reference they can send to the operator, and the `/mcp` response includes it in `error_description`. Each denial writes one log line, `{"event":"ynab_access_denied","stage":"callback"|"mcp","ynabUserId":"..."}`, with no tokens, email addresses or plan data. Workers Logs keeps only the sampled share of invocations (`head_sampling_rate`), so use `wrangler tail` to catch every denial.

To add someone, ask them to sign in once, take the reference from their access-denied page, and update the secret:

```bash
wrangler secret put ALLOWED_YNAB_USER_IDS
```

The `/delete` flow stays open to everyone, so a user who is not on the list can still remove their stored data.

4. Deploy:

```bash
npm run deploy
```

Production MCP endpoint:

```text
https://<your-domain>/mcp
```

### Staging Deploys

Use a separate Worker environment for staging so connector and OAuth testing does not disturb production users.

1. Create a second KV namespace for staging:

```bash
wrangler kv namespace create OAUTH_KV --env staging
```

2. Copy the returned namespace ID into `wrangler.jsonc` under `env.staging.kv_namespaces`.

3. Set staging-only secrets:

```bash
wrangler secret put YNAB_OAUTH_CLIENT_ID --env staging
wrangler secret put YNAB_OAUTH_CLIENT_SECRET --env staging
wrangler secret put ALLOWED_YNAB_USER_IDS --env staging
wrangler secret put YNAB_OAUTH_SCOPE --env staging
```

4. Deploy staging:

```bash
npm run deploy:staging
```

That publishes a separate Worker named `ynab-mcp-server-staging` with its own `workers.dev` hostname and isolated KV-backed auth/session state.

Important:

- use a separate YNAB OAuth app for staging, because the callback URL is different
- keep staging on its own KV namespace so user tokens, defaults, and cache state do not mix with production

## Connector Behavior

1. ChatGPT or Claude connects to `/mcp`.
2. This server starts the MCP OAuth flow.
3. The user is redirected to YNAB OAuth.
4. YNAB returns an auth code to `/callback`.
5. The server stores the user's YNAB access and refresh tokens.
6. Future tool calls run with that user's refreshed YNAB token.

## Important Deployment Notes

- New YNAB OAuth apps start in Restricted Mode with a 25-user cap until YNAB approves the app.
- YNAB access tokens expire after 2 hours; this server refreshes them using the stored refresh token.
- Use a branded production hostname. Avoid exposing raw infrastructure naming in the public connector URL.

## YNAB Approval Checklist

- [x] Use OAuth authorization code flow with PKCE
- [x] Avoid collecting YNAB or financial account passwords directly
- [x] Publish a privacy policy and expose it in the app UI
- [x] Show the required non-affiliation footer in the app UI
- [ ] Set the privacy policy URL in the YNAB OAuth app configuration
- [ ] Confirm the production OAuth scope is the minimum necessary for the enabled tools
- [ ] Replace the generic support and deletion contact path with the production support channel before review

## Scripts

```bash
npm run dev
npm run dev:staging
npm run type-check
npm run test
npm run cf-typegen
npm run deploy
npm run deploy:staging
```

## Local Smoke Tests

To test resources without living in MCP Inspector:

```bash
npm run smoke:resources
node scripts/mcp-smoke-client.mjs read-resource 'ynab://budgets/default'
node scripts/mcp-smoke-client.mjs read-resource 'ynab://budgets/default/categories'
node scripts/mcp-smoke-client.mjs read-resource 'ynab://budgets/default/month/current'
```

The smoke client persists its OAuth session in `data/mcp-smoke-auth.json`.
