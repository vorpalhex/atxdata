import { test, expect } from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createApp } from "../src/app";
import { config } from "../src/config";
const document_id = `metadata:${"a".repeat(64)}`;

test("native context traverses gapped chunks through final null without repeats or skips", async () => {
  const indices = [0, 2, 7, 11, 20];
  const requests: {
    table: string;
    document: string;
    start: number;
    limit: number;
  }[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.json();
      const document = body.query.bool.must[0].equals.document_id;
      const start = body.query.bool.must[1].range.chunk_index.gte;
      requests.push({ table: body.table, document, start, limit: body.limit });
      // Artificial fixture honors the actual alias, exact document filter,
      // inclusive keyset boundary and limit (including the sentinel).
      const matching =
        body.table === "atx_documents" && document === document_id
          ? indices.filter((index) => index >= start).slice(0, body.limit)
          : [];
      return Response.json({
        hits: {
          hits: matching.map((chunk_index) => ({
            _id: String(chunk_index + 100),
            _source: {
              document_id,
              chunk_index,
              page: 0,
              title: "Artificial traversal",
              body: `Extracted fixture chunk ${chunk_index}`,
              source_url: "https://example.org/citation",
              kind: "agenda",
              meeting_dates: [20250101],
            },
          })),
        },
      });
    },
  });
  const app = createApp(
    config({
      MCP_PUBLIC_ALIASES: "other=other_documents,public=atx_documents",
      MANTICORE_URL: upstream.url.origin,
      MCP_STARTUP_HOLD_MS: "0",
      MCP_TEST_ALLOW_SHORT_HOLD: "1",
      MCP_SESSION_RATE_LIMIT: "10",
      MCP_GLOBAL_RATE_LIMIT: "10",
    }),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  const client = new Client({
    name: "artificial-traversal-fixture",
    version: "1",
  });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", server.url)),
    );
    const seen: number[] = [];
    const ids: string[] = [];
    const continuations: (number | null)[] = [];
    let start_chunk: number | null = 0;
    for (let page = 0; page < 4 && start_chunk !== null; page++) {
      const response = await client.callTool({
        name: "read_document_chunks",
        arguments: { document_id, corpus: "public", start_chunk, limit: 2 },
      });
      expect(response.isError).not.toBe(true);
      const result = response.structuredContent as {
        chunks: {
          chunk_id: string;
          document_id: string;
          chunk_index: number;
        }[];
        next_chunk: number | null;
      };
      expect(result.chunks.length).toBeGreaterThan(0);
      expect(result.chunks.length).toBeLessThanOrEqual(2);
      for (const chunk of result.chunks) {
        expect(chunk.document_id).toBe(document_id);
        expect(typeof chunk.chunk_id).toBe("string");
        seen.push(chunk.chunk_index);
        ids.push(chunk.chunk_id);
      }
      continuations.push(result.next_chunk);
      start_chunk = result.next_chunk;
    }
    expect(start_chunk).toBeNull();
    expect(continuations).toEqual([7, 20, null]);
    expect(seen).toEqual(indices);
    expect(new Set(seen).size).toBe(indices.length);
    expect(ids).toEqual(["100", "102", "107", "111", "120"]);
    expect(new Set(ids).size).toBe(indices.length);
    expect(requests).toEqual(
      [0, 7, 20].map((start) => ({
        table: "atx_documents",
        document: document_id,
        start,
        limit: 3,
      })),
    );
    expect(app.stats().admitted).toBe(3);
  } finally {
    await client.close();
    await app.close();
    server.stop(true);
    upstream.stop(true);
  }
});
test("native context SDK exposes strict discovery, projected evidence and continuation with shared session budget", async () => {
  const requests: any[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      expect(new URL(r.url).pathname).toBe("/search");
      requests.push(await r.json());
      return Response.json({
        hits: {
          hits: [0, 2].map((chunk_index) => ({
            _id: "18446744073709551615",
            _score: 0,
            _source: {
              document_id,
              chunk_index,
              page: 0,
              title: "Artificial",
              body: "Context beyond a snippet. ".repeat(100),
              source_url: "https://example.org/citation",
              kind: "agenda",
              meeting_dates: [20250101],
              embedding: [1],
              provenance: "private",
            },
          })),
        },
      });
    },
  });
  const app = createApp(
    config({
      MCP_PUBLIC_ALIASES: "public=atx_documents",
      MANTICORE_URL: upstream.url.origin,
      MCP_STARTUP_HOLD_MS: "0",
      MCP_TEST_ALLOW_SHORT_HOLD: "1",
      MCP_SESSION_RATE_LIMIT: "1",
    }),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  const client = new Client({
    name: "artificial-context-fixture",
    version: "1",
  });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", server.url)),
    );
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name)).toEqual([
      "search_documents",
      "read_document_chunks",
    ]);
    const tool = tools[1]!;
    expect(tool.description).toContain("Meeting dates are not approval dates");
    expect(tool.description).toContain("not unchanged original files");
    expect(tool.inputSchema.additionalProperties).toBe(false);
    const invalid = await client.callTool({
      name: tool.name,
      arguments: { document_id, limit: 11 },
    });
    expect(invalid.isError).toBe(true);
    expect(requests).toHaveLength(0);
    const result = await client.callTool({
      name: tool.name,
      arguments: { document_id, corpus: "public", limit: 1 },
    });
    expect(result.isError).not.toBe(true);
    const content = result.structuredContent as any;
    expect(content.next_chunk).toBe(2);
    expect(content.chunks[0].text.length).toBeGreaterThan(1200);
    expect(content.chunks[0].text_truncated).toBe(false);
    expect(content.chunks[0].chunk_id).toBe("18446744073709551615");
    expect(JSON.stringify(result)).not.toContain("embedding");
    expect(JSON.stringify(result)).not.toContain("private");
    expect(JSON.stringify(result)).not.toContain("_score");
    expect(requests[0].query.bool.must).toEqual([
      { equals: { document_id } },
      { range: { chunk_index: { gte: 0 } } },
    ]);
    expect(requests[0].sort).toEqual([{ chunk_index: "asc" }]);
    expect(requests[0].limit).toBe(2);
    expect(requests[0].table).toBe("atx_documents");
    const denied = await client.callTool({
      name: "search_documents",
      arguments: { query: "water" },
    });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).toContain("session_rate");
    expect(requests).toHaveLength(1);
  } finally {
    await client.close();
    await app.close();
    server.stop(true);
    upstream.stop(true);
  }
});
