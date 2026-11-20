import { test, expect } from "bun:test";
import { createApp } from "../src/app";
import { config } from "../src/config";
test("exact Origin allowlist, Host validation, removed bootstrap, oversized MCP and shutdown", async () => {
  const c = config({
    MCP_PUBLIC_ALIASES: "public=atx_documents",
    MCP_ALLOWED_ORIGINS: "https://public.example",
    MCP_STARTUP_HOLD_MS: "0",
    MCP_TEST_ALLOW_SHORT_HOLD: "1",
  });
  const app = createApp(c);
  const req = (path: string, init: RequestInit = {}) =>
    app.fetch(
      new Request("http://localhost" + path, {
        ...init,
        headers: { host: "localhost", ...init.headers },
      }),
    );
  try {
    expect(
      (
        await req("/session", {
          method: "POST",
          headers: { Origin: "https://public.example" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req("/session", {
          method: "POST",
          headers: { Origin: "http://public.example" },
        })
      ).status,
    ).toBe(403);
    expect(
      (await req("/healthz", { headers: { host: "attacker.example" } })).status,
    ).toBe(403);
    expect((await req("/session", { method: "POST", body: "x" })).status).toBe(
      404,
    );
    expect(
      (
        await req("/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ padding: "x".repeat(20000) }),
        })
      ).status,
    ).toBe(413);
    expect((await req("/healthz")).status).toBe(200);
    await app.close();
    expect((await req("/healthz")).status).toBe(503);
  } finally {
    await app.close();
  }
});
