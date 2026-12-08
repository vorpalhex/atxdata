import { test, expect } from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createApp } from "../src/app";
import { config } from "../src/config";

test("native discovery explains legacy source-date projection without inventing meeting dates", async () => {
  const app = createApp(
    config({
      MCP_PUBLIC_ALIASES: "archive=legistar_documents",
      MCP_PUBLIC_KINDS: "spending,contract,purchase-order,vote,agenda",
      MCP_STARTUP_HOLD_MS: "0",
      MCP_TEST_ALLOW_SHORT_HOLD: "1",
    }),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  const client = new Client({ name: "date-semantics-fixture", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", server.url)),
    );
    const { tools } = await client.listTools();
    const search = tools.find((tool) => tool.name === "search_documents")!;
    const context = tools.find((tool) => tool.name === "read_document_chunks")!;
    for (const tool of [search, context]) {
      expect(tool.description).toContain("source-specific");
      expect(tool.description).toContain("chk_eft_iss_dt");
      expect(tool.description).toContain("award_date");
      expect(tool.description).toContain("no projected date");
      expect(tool.description).not.toContain("filter inclusive meeting dates");
    }
    const input = search.inputSchema.properties as Record<
      string,
      { description?: string }
    >;
    expect(input.date_from?.description).toContain("source-specific");
    expect(input.date_to?.description).toContain("source-specific");
    expect(JSON.stringify(search.outputSchema)).toContain(
      "Legacy source-specific date projection",
    );
    expect(JSON.stringify(context.outputSchema)).toContain(
      "Legacy source-specific date projection",
    );
  } finally {
    await client.close();
    await app.close();
    server.stop(true);
  }
});
