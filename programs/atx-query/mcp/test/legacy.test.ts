import { test, expect } from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createApp } from "../src/app";
import { config } from "../src/config";
test("sessionless 2026 is deferred, not advertised as native session identity", async () => {
  const app = createApp(
    config({ MCP_PUBLIC_ALIASES: "council=atx_documents" }),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  const client = new Client(
    { name: "modern-fixture", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  try {
    await expect(
      client.connect(
        new StreamableHTTPClientTransport(new URL("/mcp", server.url)),
      ),
    ).rejects.toThrow();
  } finally {
    await client.close();
    await app.close();
    server.stop(true);
  }
});
