import { test, expect } from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createApp } from "../src/app";
import { config } from "../src/config";
test("standard client initializes and searches with only MCP URL", async () => {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ hits: { hits: [] } }),
  });
  const app = createApp(
    config({
      MCP_PUBLIC_ALIASES: "council=atx_documents",
      MANTICORE_URL: upstream.url.origin,
      MCP_STARTUP_HOLD_MS: "0",
      MCP_TEST_ALLOW_SHORT_HOLD: "1",
    }),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  const client = new Client({ name: "native-fixture", version: "1" });
  const transport = new StreamableHTTPClientTransport(
    new URL("/mcp", server.url),
  );
  try {
    await client.connect(transport);
    expect(
      (
        await client.callTool({
          name: "search_documents",
          arguments: { query: "water" },
        })
      ).isError,
    ).not.toBe(true);
    expect(
      (
        await client.callTool({
          name: "read_document_chunks",
          arguments: { document_id: `metadata:${"a".repeat(64)}` },
        })
      ).structuredContent,
    ).toEqual({ chunks: [], next_chunk: null });
    expect(transport.sessionId).toBeString();
    expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
  } finally {
    await client.close();
    await app.close();
    server.stop(true);
    upstream.stop(true);
  }
});
