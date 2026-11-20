import { test, expect } from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createApp } from "../src/app";
import { config } from "../src/config";
export const testConfig = (
  backendUrl: string,
  extra: Record<string, string> = {},
) =>
  config({
    MCP_PUBLIC_ALIASES: "council=atx_documents",
    MCP_STARTUP_HOLD_MS: "0",
    MCP_TEST_ALLOW_SHORT_HOLD: "1",
    MANTICORE_URL: backendUrl,
    ...extra,
  });
export async function connect(base: string) {
  const client = new Client({ name: "integration", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", base)),
  );
  return client;
}
// This is deliberately a deterministic loopback upstream, NOT Manticore.
test("official native sessions, automatic headers, 200/800 before backend", async () => {
  let calls = 0;
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      calls++;
      return Response.json({ hits: { hits: [] } });
    },
  });
  const app = createApp(testConfig(upstream.url.origin));
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: app.fetch,
  });
  const clients: Client[] = [];
  try {
    const c = await connect(server.url.origin);
    clients.push(c);
    expect(c.getNegotiatedProtocolVersion()).toBe("2025-11-25");
    expect(c.getProtocolEra()).toBe("legacy");
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual([
      "search_documents",
      "read_document_chunks",
    ]);
    const search = (c: Client) =>
      c.callTool({ name: "search_documents", arguments: { query: "water" } });
    for (let i = 0; i < 200; i++)
      expect((await search(c)).isError).not.toBe(true);
    const denied = await search(c);
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).toContain("session_rate");
    expect(calls).toBe(200);
    for (let s = 0; s < 3; s++) {
      const other = await connect(server.url.origin);
      clients.push(other);
      for (let i = 0; i < 200; i++)
        expect((await search(other)).isError).not.toBe(true);
    }
    const fresh = await connect(server.url.origin);
    clients.push(fresh);
    expect(JSON.stringify(await search(fresh))).toContain("global_rate");
    expect(calls).toBe(800);
    expect(app.stats().admitted).toBe(800);
  } finally {
    for (const c of clients) await c.close();
    await app.close();
    server.stop(true);
    upstream.stop(true);
  }
}, 30_000);
test.each([
  { name: "search_documents", arguments: { query: "water" } },
  { name: "search_documents", arguments: { query: "water", mode: "hybrid" } },
  {
    name: "read_document_chunks",
    arguments: { document_id: `sha256:${"a".repeat(64)}` },
  },
])(
  "official client $name cancellation over real Bun HTTP releases slot without refund",
  async (tool) => {
    let started!: () => void;
    const began = new Promise<void>((resolve) => (started = resolve));
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch() {
        started();
        await Bun.sleep(200);
        return Response.json({ hits: { hits: [] } });
      },
    });
    const app = createApp(testConfig(upstream.url.origin));
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: app.fetch,
    });
    let client: Client | undefined;
    try {
      client = await connect(server.url.origin);
      const controller = new AbortController();
      const pending = client.callTool(tool, { signal: controller.signal });
      void began.then(() => controller.abort());
      await expect(pending).rejects.toThrow();
      for (let n = 0; n < 50 && app.stats().active; n++) await Bun.sleep(5);
      expect(app.stats().active).toBe(0);
      expect(app.stats().admitted).toBe(
        tool.arguments.mode === "hybrid" ? 2 : 1,
      );
      expect(app.stats().upstreamFailures).toBe(1);
    } finally {
      await client?.close();
      await app.close();
      server.stop(true);
      upstream.stop(true);
    }
  },
);
