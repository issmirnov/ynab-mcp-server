import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { withYnabAllowlist } from "./auth/allowlist.js";
import type { AuthProps } from "./auth/types.js";
import { registerYnabResources } from "./resources/registerResources.js";
import { registerYnabTools } from "./mcp/registerTools.js";
import app from "./oauth-app.js";

export class YnabMCP extends McpAgent<Env, Record<string, never>, AuthProps> {
  server = new McpServer({
    name: "ynab-mcp-server",
    version: "2.0.0",
  });

  async init() {
    if (!this.props) {
      throw new Error("Missing authenticated user context");
    }

    registerYnabResources(this.server, this.env, this.props);
    registerYnabTools(this.server, this.env, this.props);
  }
}

export default new OAuthProvider({
  apiRoute: "/mcp",
  // Every /mcp request is checked against ALLOWED_YNAB_USER_IDS, so sessions
  // connected before the allowlist existed are cut off as well.
  apiHandler: withYnabAllowlist(YnabMCP.serve("/mcp")),
  defaultHandler: app,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});
