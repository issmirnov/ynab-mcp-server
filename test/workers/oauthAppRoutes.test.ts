import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index.js";

async function fetchWorker(input: string | Request, init?: RequestInit) {
  const request = typeof input === "string" ? new Request(input, init) : input;
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe("worker public routes", () => {
  it("renders the homepage as private with privacy and deletion links", async () => {
    const response = await fetchWorker("https://example.com/");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("This MCP server is private");
    expect(html).toContain('href="/privacy"');
    expect(html).toContain('href="/delete"');
    expect(html).toContain("not officially supported by YNAB");
  });

  it("points visitors to YNAB's official MCP server instead of installing this one", async () => {
    const response = await fetchWorker("https://example.com/");
    const html = await response.text();

    expect(html).toContain("https://api.ynab.com/mcp");
    expect(html).toContain('href="https://support.ynab.com/en_us/mcp-S1wvNaXAMe"');
    expect(html).toContain("YNAB has released an official MCP server.");
    expect(html).toContain(
      "YNAB has asked third-party MCP servers like this one to stop serving people who sign in through YNAB, so this server is now private."
    );
    expect(html).toContain("Claude (including Claude Code) and ChatGPT (including Codex)");
    expect(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(html)).toBe(false);
    expect(html).not.toContain("Add to Claude");
    expect(html).not.toContain("claude.ai/customize/connectors");
    expect(html).not.toContain("Install Instructions");
  });

  it("renders the privacy page with contact and disconnection guidance", async () => {
    const response = await fetchWorker("https://example.com/privacy");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("Privacy Policy");
    expect(html).toContain("ivan@smirnovlabs.com");
    expect(html).toContain("removing the connection in your AI client");
    expect(html).toContain("Access Control");
  });

  it("renders the delete page and sets a CSRF cookie", async () => {
    const response = await fetchWorker("https://example.com/delete");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("Delete my data");
    expect(response.headers.get("Set-Cookie")).toContain("__Host-YNAB_MCP_CSRF=");
  });

  it("rejects connector deletion requests without a bearer token", async () => {
    const response = await fetchWorker("https://example.com/delete", {
      method: "POST",
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: "missing_bearer_token",
    });
  });
});
