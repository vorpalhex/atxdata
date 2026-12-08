import { test, expect } from "bun:test";
import { SearchService } from "../src/service";
import { config } from "../src/config";
const cfg = (url: string) =>
  config({
    MCP_PUBLIC_ALIASES: "public=atx_documents",
    MANTICORE_URL: url,
    MCP_STARTUP_HOLD_MS: "0",
    MCP_TEST_ALLOW_SHORT_HOLD: "1",
    MCP_TIMEOUT_MS: "25",
  });
test("deadline/disconnect retain counted admissions, release slot, no retry; readiness cached schema-only", async () => {
  let calls = 0,
    schemas = 0;
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(r) {
      if (new URL(r.url).pathname === "/sql") {
        schemas++;
        return Response.json([
          {
            data: Object.entries({
              title: "text",
              body: "text",
              document_id: "string",
              source_url: "string",
              kind: "string",
              meeting_dates: "mva",
              page: "uint",
              chunk_index: "uint",
              embedding: "float_vector",
            }).map(([Field, Type]) => ({ Field, Type })),
          },
        ]);
      }
      calls++;
      await Bun.sleep(150);
      return Response.json({ hits: { hits: [] } });
    },
  });
  const service = new SearchService(cfg(upstream.url.origin));
  try {
    expect(await service.ready()).toBe(true);
    expect(await service.ready()).toBe(true);
    expect(schemas).toBe(1);
    const args = { query: "water" };
    const first = service.search(args, "a", new AbortController().signal);
    await expect(
      service.search(args, "b", new AbortController().signal),
    ).rejects.toThrow("busy");
    await expect(first).rejects.toThrow("upstream_timeout");
    expect(service.stats().active).toBe(0);
    const controller = new AbortController();
    const pending = service.search(args, "a", controller.signal);
    await Bun.sleep(5);
    controller.abort();
    await expect(pending).rejects.toThrow("cancelled");
    expect(service.stats().admitted).toBe(2);
    expect(service.stats().modes).toEqual({
      keyword: 2,
      semantic: 0,
      hybrid: 0,
    });
    expect(service.stats().active).toBe(0);
    expect(calls).toBe(2);
    await expect(
      service.search(
        { query: "x", sql: "delete" },
        "a",
        new AbortController().signal,
      ),
    ).rejects.toThrow("invalid_input");
    expect(calls).toBe(2);
  } finally {
    service.close();
    upstream.stop(true);
  }
});
