import { test, expect } from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createApp } from "../src/app";
import { config } from "../src/config";
const document = (letter: string) => `sha256:${letter.repeat(64)}`;
const hit = (
  id: string,
  doc: string,
  body: string,
  score: number,
  distance: number,
) => ({
  _id: id,
  _score: score,
  _knn_dist: distance,
  _source: {
    document_id: document(doc),
    title: "Artificial fixture",
    body,
    source_url: "https://example.org/citation",
    kind: "agenda",
    meeting_dates: [20250101],
    page: 1,
    chunk_index: 0,
    provenance: "private",
    embedding: [1],
  },
});
test("native SDK hybrid discovery, diversified stable pages and extracted context use the same charged session", async () => {
  const sharedBody = "Artificial shared full body ".repeat(60);
  const lexical = [
    hit("1", "a", sharedBody, 100, 0.2),
    hit("2", "a", "other same document", 90, 0.5),
    hit("3", "b", sharedBody.toUpperCase(), 80, 0.6),
    hit("4", "c", "Different proposed $10", 70, 0.1),
    hit("5", "d", "Different proposed $20", 60, 0.7),
  ];
  const semantic = [
    lexical[3]!,
    lexical[0]!,
    hit("6", "e", "Unrelated artificial passage", 1, 0.3),
  ];
  const requests: any[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      const body = await r.json();
      requests.push(body);
      expect(new URL(r.url).pathname).toBe("/search");
      if (body.sort) {
        expect(body.query.bool.must[0]).toEqual({
          equals: { document_id: document("a") },
        });
        return Response.json({
          hits: {
            hits: [
              lexical[0]!,
              {
                ...lexical[1]!,
                _source: { ...lexical[1]!._source, chunk_index: 2 },
              },
            ],
          },
        });
      }
      expect(body.limit).toBe(100);
      expect(body.offset).toBe(0);
      expect(body.table).toBe("atx_documents");
      // Deliberately shuffled backend ordering: application must sort native
      // score + exact ID before fusion, not rely on array order or raw scores.
      return Response.json({
        hits: {
          hits: body.knn ? [...semantic].reverse() : [...lexical].reverse(),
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
      MCP_SESSION_RATE_LIMIT: "20",
      MCP_GLOBAL_RATE_LIMIT: "20",
    }),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  const client = new Client({
    name: "artificial-hybrid-fixture",
    version: "1",
  });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", server.url)),
    );
    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toEqual([
      "search_documents",
      "read_document_chunks",
    ]);
    expect(tools[0]!.description).toContain("hybrid");
    expect(tools[0]!.description).toContain("reciprocal rank fusion");
    expect(tools[0]!.description).toContain("next_offset");
    const search = async (offset: number) => {
      const response = await client.callTool({
        name: "search_documents",
        arguments: {
          query: "What was the artificial proposal?",
          corpus: "public",
          mode: "hybrid",
          limit: 2,
          offset,
        },
      });
      expect(response.isError).not.toBe(true);
      return response.structuredContent as any;
    };
    const first = await search(0);
    expect(first.score_kind).toBe("reciprocal_rank_fusion");
    expect(first.results.map((h: any) => h.chunk_id)).toEqual(["1", "4"]);
    expect(first.next_offset).toBe(2);
    const second = await search(first.next_offset);
    expect(second.results.map((h: any) => h.chunk_id)).toEqual(["6", "5"]);
    expect(second.next_offset).toBeNull();
    const repeated = await search(0);
    expect(repeated).toEqual(first);
    const docs = [...first.results, ...second.results].map(
      (h: any) => h.document_id,
    );
    expect(new Set(docs).size).toBe(4);
    // An irrelevant semantic candidate remains a lead, not secretly removed or
    // described as proving no evidence. The interface does not judge relevance.
    expect(second.results[0].snippet).toBe("Unrelated artificial passage");
    expect(first).toMatchObject({
      grouping: "document",
      candidate_window: 200,
      per_leg_cap: 100,
      candidate_limit_reached: false,
    });
    expect(requests[0].query.bool.must[0]).toEqual({
      match: { "title,body": { query: "artificial proposal", operator: "or" } },
    });
    expect(requests[0].options.ranker).toBe("bm25");
    expect(requests[1].knn.query).toBe("What was the artificial proposal?");
    const context = await client.callTool({
      name: "read_document_chunks",
      arguments: {
        document_id: first.results[0].document_id,
        corpus: "public",
        limit: 1,
      },
    });
    expect(context.isError).not.toBe(true);
    expect(context.structuredContent).toMatchObject({
      next_chunk: 2,
      chunks: [
        { document_id: document("a"), text: sharedBody, text_truncated: false },
      ],
    });
    expect(JSON.stringify(first)).not.toContain("private");
    expect(JSON.stringify(first)).not.toContain("embedding");
    expect(app.stats().admitted).toBe(7);
    expect(requests).toHaveLength(7);
    const invalid = await client.callTool({
      name: "search_documents",
      arguments: { query: "artificial", mode: "hybrid", offset: 200 },
    });
    expect(invalid.isError).toBe(true);
    expect(requests).toHaveLength(7);
  } finally {
    await client.close();
    await app.close();
    server.stop(true);
    upstream.stop(true);
  }
});
