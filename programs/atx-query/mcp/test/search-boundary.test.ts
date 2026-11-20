import { test, expect } from "bun:test";
import {
  boundedJson,
  inputSchema,
  buildQuery,
  parseCandidates,
} from "../src/search";
test("bounded upstream reader accepts exact byte budget and cancels on overflow", async () => {
  const bytes = new TextEncoder().encode('{"ok":true}');
  expect(await boundedJson(new Response(bytes), bytes.length)).toEqual({
    ok: true,
  });
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
    },
    cancel() {
      cancelled = true;
    },
  });
  await expect(
    boundedJson(new Response(body), bytes.length - 1),
  ).rejects.toThrow("upstream_size");
  expect(cancelled).toBe(true);
});
test("upstream status, absent body, invalid JSON and non-decimal numeric IDs fail closed", async () => {
  for (const response of [
    new Response("{}", { status: 500 }),
    new Response(null, { status: 204 }),
  ])
    await expect(boundedJson(response)).rejects.toThrow("upstream_failure");
  await expect(boundedJson(new Response("{"))).rejects.toThrow();
  for (const id of ["-1", "1.5", "1e3", "123456789012345678901"])
    await expect(boundedJson(new Response(`{"_id":${id}}`))).rejects.toThrow(
      "upstream_failure",
    );
  expect(
    await boundedJson(new Response('{"_id":18446744073709551615,"page":2}')),
  ).toEqual({ _id: "18446744073709551615", page: 2 });
});
test("query date endpoints remain optional and unfiltered semantic search omits bool query", () => {
  const aliases = { public: "atx_documents" };
  const query = (extra: Record<string, unknown>) =>
    buildQuery(
      inputSchema.parse({ query: "water", mode: "semantic", ...extra }),
      aliases,
      [],
    );
  expect(query({})).not.toHaveProperty("query");
  expect(query({ date_from: "2025-01-01" }).query).toEqual({
    bool: { must: [{ range: { meeting_dates: { gte: 20250101 } } }] },
  });
  expect(query({ date_to: "2025-02-01" }).query).toEqual({
    bool: { must: [{ range: { meeting_dates: { lte: 20250201 } } }] },
  });
  expect(() =>
    inputSchema.parse({
      query: "water",
      date_from: "2025-02-01",
      date_to: "2025-01-01",
    }),
  ).toThrow();
  expect(() =>
    parseCandidates({ hits: { hits: [] }, timed_out: true }, "keyword"),
  ).toThrow("upstream_failure");
});
