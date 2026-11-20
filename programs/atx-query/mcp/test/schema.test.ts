import { test, expect } from "bun:test";
import { SearchService } from "../src/service";
import { config } from "../src/config";
const fields = Object.entries({
  title: "text",
  body: "text",
  document_id: "string",
  source_url: "string",
  kind: "string",
  meeting_dates: "mva",
  page: "uint",
  chunk_index: "uint",
  embedding: "float_vector",
}).map(([Field, Type]) => ({ Field, Type }));
async function readiness(replies: unknown[]) {
  const queries: string[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      queries.push(await r.text());
      return Response.json(replies.shift());
    },
  });
  const service = new SearchService(
    config({
      MCP_PUBLIC_ALIASES: "public=atx_documents",
      MANTICORE_URL: upstream.url.origin,
      MCP_STARTUP_HOLD_MS: "0",
      MCP_TEST_ALLOW_SHORT_HOLD: "1",
    }),
  );
  try {
    return { ready: await service.ready(), queries };
  } finally {
    service.close();
    upstream.stop(true);
  }
}
test("distributed readiness checks every local schema without exposing remote SQL", async () => {
  const locals = [
    { Type: "local", Agent: "local_a" },
    { Type: "local", Agent: "local_b" },
  ];
  expect(
    await readiness([
      [{ data: locals }],
      [{ data: fields }],
      [{ data: fields }],
    ]),
  ).toEqual({
    ready: true,
    queries: ["DESCRIBE atx_documents", "DESCRIBE local_a", "DESCRIBE local_b"],
  });
  expect(
    (
      await readiness([
        [{ data: locals }],
        [{ data: fields }],
        [{ data: fields.filter((f) => f.Field !== "embedding") }],
      ])
    ).ready,
  ).toBe(false);
});
test("distributed local count and identifiers fail closed before local introspection", async () => {
  for (const names of [
    ["bad; DROP"],
    [null],
    ["UPPER"],
    ["a".repeat(65)],
    ["a", "b", "c", "d", "e"],
  ]) {
    const result = await readiness([
      [{ data: names.map((Agent) => ({ Type: "local", Agent })) }],
    ]);
    expect(result).toEqual({
      ready: false,
      queries: ["DESCRIBE atx_documents"],
    });
  }
  const names = ["a", "b", "c", "d"];
  expect(
    (
      await readiness([
        [{ data: names.map((Agent) => ({ Type: "local", Agent })) }],
        ...names.map(() => [{ data: fields }]),
      ])
    ).ready,
  ).toBe(true);
});
test("malformed alias and local DESCRIBE envelopes fail readiness closed", async () => {
  for (const raw of [null, {}, [], [{ error: "private" }], [{ data: {} }]]) {
    expect((await readiness([raw])).ready).toBe(false);
    expect(
      (
        await readiness([
          [{ data: [{ Type: "local", Agent: "local_a" }] }],
          raw,
        ])
      ).ready,
    ).toBe(false);
  }
  expect((await readiness([[{ data: fields }]])).ready).toBe(true);
});
