import { test, expect } from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createApp } from "../src/app";
import { config } from "../src/config";
// Opt-in: unique disposable Compose project + volume; no default corpus touched.
test.skipIf(process.env.ATX_MCP_DOCKER_TESTS !== "1")(
  "real pinned Manticore: keyword, native model KNN, MVA filter via official MCP client",
  async () => {
    const project =
      "atx-mcp-test-" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const composeFile = new URL("../../compose.yaml", import.meta.url).pathname;
    const env = {
      ...process.env,
      MANTICORE_HTTP_PORT: "0",
      MANTICORE_MEMORY: "1g",
      MANTICORE_CPUS: "1",
    };
    const compose = async (...args: string[]) => {
      const p = Bun.spawn(
        ["docker", "compose", "-p", project, "-f", composeFile, ...args],
        { env, stdout: "pipe", stderr: "inherit" },
      );
      const output = await new Response(p.stdout).text();
      if ((await p.exited) !== 0) throw new Error("Compose command failed");
      return output.trim();
    };
    let server: ReturnType<typeof Bun.serve> | undefined,
      app: ReturnType<typeof createApp> | undefined,
      client: Client | undefined;
    try {
      await compose(
        "up",
        "--detach",
        "--wait",
        "--wait-timeout",
        "90",
        "manticore",
      );
      const port = (await compose("port", "manticore", "9308"))
        .split(":")
        .at(-1)!;
      const url = "http://127.0.0.1:" + port;
      const sql = async (query: string) => {
        const r = await fetch(url + "/sql?mode=raw", {
          method: "POST",
          body: query,
          signal: AbortSignal.timeout(180_000),
        });
        const d = await r.json();
        if (d.some((p: { error?: string }) => p.error))
          throw new Error(JSON.stringify(d));
        return d;
      };
      await sql(
        "CREATE TABLE fixture (title text, body text, document_id string, source_url string, kind string, meeting_dates multi, page uint, chunk_index uint, provenance json, embedding float_vector knn_type='hnsw' hnsw_similarity='cosine' model_name='Xenova/all-MiniLM-L6-v2' from='body' max_input_tokens='256')",
      );
      await sql(
        "INSERT INTO fixture (id,title,body,document_id,source_url,kind,meeting_dates,page,chunk_index) VALUES (1152921504606846975,'Public health','Austin approved nonprofit grants for public health.','fixture','https://example.org/fixture','agenda',(20260101,20260201),1,0)",
      );
      await sql("FLUSH RAMCHUNK fixture");
      await sql(
        "CREATE TABLE atx_documents type='distributed' local='fixture'",
      );
      const c = config({
        MCP_PUBLIC_ALIASES: "council=atx_documents",
        MANTICORE_URL: url,
        MCP_TIMEOUT_MS: "30000",
        MCP_STARTUP_HOLD_MS: "0",
        MCP_TEST_ALLOW_SHORT_HOLD: "1",
      });
      app = createApp(c);
      server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });

      expect((await fetch(new URL("/readyz", server.url))).status).toBe(200);
      client = new Client({ name: "real-manticore-fixture", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL("/mcp", server.url)),
      );
      for (const mode of ["keyword", "semantic"]) {
        const r = await client.callTool({
          name: "search_documents",
          arguments: {
            query:
              mode === "keyword" ? "grants" : "public health nonprofit funding",
            mode,
            kind: "agenda",
            date_from: "2026-01-15",
            date_to: "2026-02-15",
          },
        });
        expect(r.isError).not.toBe(true);
        expect(
          (r.structuredContent as { results: { document_id: string }[] })
            .results[0]?.document_id,
        ).toBe("fixture");
        expect(
          (r.structuredContent as { results: { chunk_id: string }[] })
            .results[0]?.chunk_id,
        ).toBe("1152921504606846975");
      }
      const no = await client.callTool({
        name: "search_documents",
        arguments: { query: "grants", date_from: "2027-01-01" },
      });
      expect(
        (no.structuredContent as { results: unknown[] }).results,
      ).toHaveLength(0);
      const gap = await client.callTool({
        name: "search_documents",
        arguments: {
          query: "grants",
          date_from: "2026-01-15",
          date_to: "2026-01-20",
        },
      });
      expect(
        (gap.structuredContent as { results: unknown[] }).results,
      ).toHaveLength(0);
      const literal = await client.callTool({
        name: "search_documents",
        arguments: { query: "grants | nonexistentliteralterm" },
      });
      expect(
        (literal.structuredContent as { results: unknown[] }).results,
      ).toHaveLength(0);
      console.log(
        "REAL Manticore keyword/native Xenova KNN/MVA-date MCP fixture passed",
      );
    } finally {
      await client?.close();
      await app?.close();
      server?.stop(true);
      await compose("down", "--volumes", "--timeout", "30");
    }
  },
  300_000,
);
