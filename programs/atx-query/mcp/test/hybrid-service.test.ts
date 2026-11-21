import { test, expect } from "bun:test";
import { SearchService } from "../src/service";
import { config } from "../src/config";
const options = (url: string, extra: Record<string, string> = {}) =>
  config({
    MCP_PUBLIC_ALIASES: "public=atx_documents",
    MANTICORE_URL: url,
    MCP_STARTUP_HOLD_MS: "0",
    MCP_TEST_ALLOW_SHORT_HOLD: "1",
    ...extra,
  });
test("hybrid shares one total deadline across both sequential legs", async () => {
  let calls = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      calls++;
      await Bun.sleep(60);
      return Response.json({ hits: { hits: [] } });
    },
  });
  const service = new SearchService(
    options(upstream.url.origin, { MCP_TIMEOUT_MS: "100" }),
  );
  try {
    await expect(
      service.search({ query: "water", mode: "hybrid" }, "a", signal()),
    ).rejects.toThrow("upstream_timeout");
    expect(calls).toBe(2);
    expect(service.stats()).toMatchObject({ active: 0, admitted: 2 });
  } finally {
    service.close();
    upstream.stop(true);
  }
});
test("fixed-window search accepts exact2MiB upstream and rejects one byte over; context retains256KiB", async () => {
  const json = JSON.stringify({ hits: { hits: [] } });
  let body = json.padEnd(2_097_152, " ");
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(body),
  });
  const service = new SearchService(options(upstream.url.origin));
  try {
    expect(
      (await service.search({ query: "water" }, "a", signal())).results,
    ).toEqual([]);
    body += " ";
    await expect(
      service.search({ query: "water" }, "a", signal()),
    ).rejects.toThrow("upstream_size");
    body = json.padEnd(262145, " ");
    await expect(
      service.readDocument(
        { document_id: `metadata:${"a".repeat(64)}` },
        "a",
        signal(),
      ),
    ).rejects.toThrow("upstream_size");
    expect(service.stats()).toMatchObject({ active: 0, admitted: 3 });
  } finally {
    service.close();
    upstream.stop(true);
  }
});
test("large public search citations/text still enforce128KiB projected output after grouping", async () => {
  const hits = Array.from({ length: 25 }, (_, i) => ({
    _id: String(i),
    _score: i,
    _source: {
      document_id: `artificial-${i}`,
      title: "漢".repeat(512),
      body: `${i}${"漢".repeat(1200)}`,
      source_url: `https://example.org/${"a".repeat(1900)}`,
      kind: "agenda",
      meeting_dates: [],
      page: 1,
      chunk_index: 0,
    },
  }));
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ hits: { hits } }),
  });
  const service = new SearchService(options(upstream.url.origin));
  try {
    await expect(
      service.search({ query: "water", limit: 25 }, "a", signal()),
    ).rejects.toThrow("output_size");
    expect(service.stats()).toMatchObject({ active: 0, admitted: 1 });
  } finally {
    service.close();
    upstream.stop(true);
  }
});
test.each(["request", "shutdown"])(
  "%s cancellation during second leg retains the full reservation",
  async (action) => {
    let began!: () => void;
    const started = new Promise<void>((r) => (began = r));
    let calls = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        calls++;
        if (calls === 2) {
          began();
          await Bun.sleep(100);
        }
        return Response.json({ hits: { hits: [] } });
      },
    });
    const service = new SearchService(
      options(upstream.url.origin, { MCP_GLOBAL_RATE_LIMIT: "2" }),
    );
    const controller = new AbortController();
    try {
      const pending = service.search(
        { query: "water", mode: "hybrid" },
        "a",
        controller.signal,
      );
      await started;
      if (action === "request") controller.abort();
      else service.close();
      await expect(pending).rejects.toThrow("cancelled");
      expect(calls).toBe(2);
      expect(service.stats()).toMatchObject({ active: 0, admitted: 2 });
      if (action === "request")
        await expect(
          service.search({ query: "water" }, "fresh", signal()),
        ).rejects.toThrow("global_rate");
    } finally {
      service.close();
      upstream.stop(true);
    }
  },
);
const signal = () => new AbortController().signal;
test("hybrid performs two sequential requests in one held slot, reserves two budgets and pages the recomputed pool", async () => {
  let began!: () => void, finish!: () => void;
  const started = new Promise<void>((r) => (began = r)),
    gate = new Promise<void>((r) => (finish = r));
  const bodies: any[] = [];
  let active = 0,
    maxActive = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      active++;
      maxActive = Math.max(maxActive, active);
      const body = await r.json();
      bodies.push(body);
      if (bodies.length === 1) {
        began();
        await gate;
      }
      active--;
      return Response.json({ hits: { hits: [] } });
    },
  });
  const service = new SearchService(options(upstream.url.origin));
  try {
    const pending = service.search(
      { query: "What was artificial water", mode: "hybrid" },
      "a",
      signal(),
    );
    await started;
    expect(service.stats().admitted).toBe(2);
    await expect(
      service.readDocument(
        { document_id: `metadata:${"a".repeat(64)}` },
        "b",
        signal(),
      ),
    ).rejects.toThrow("busy");
    expect(bodies).toHaveLength(1);
    finish();
    expect(await pending).toMatchObject({
      score_kind: "reciprocal_rank_fusion",
      results: [],
      next_offset: null,
    });
    expect(bodies).toHaveLength(2);
    expect(maxActive).toBe(1);
    expect(bodies[0].options.ranker).toBe("bm25");
    expect(bodies[1].knn.query).toBe("What was artificial water");
    expect(service.stats().active).toBe(0);
    expect(service.stats().admitted).toBe(2);
  } finally {
    finish();
    service.close();
    upstream.stop(true);
  }
});
test.each([1, 2])(
  "failure in hybrid leg %i releases slot, retains both reserved units and never silently falls back",
  async (failedLeg) => {
    let calls = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        calls++;
        return calls === failedLeg
          ? new Response("private failure", { status: 500 })
          : Response.json({ hits: { hits: [] } });
      },
    });
    const service = new SearchService(
      options(upstream.url.origin, { MCP_GLOBAL_RATE_LIMIT: "2" }),
    );
    try {
      await expect(
        service.search({ query: "water", mode: "hybrid" }, "a", signal()),
      ).rejects.toThrow("upstream_failure");
      expect(calls).toBe(failedLeg);
      expect(service.stats()).toMatchObject({ active: 0, admitted: 2 });
      await expect(
        service.search({ query: "water" }, "fresh", signal()),
      ).rejects.toThrow("global_rate");
    } finally {
      service.close();
      upstream.stop(true);
    }
  },
);
test("cancelled first leg never starts second; startup and cost ceilings reject before upstream", async () => {
  let began!: () => void;
  const started = new Promise<void>((r) => (began = r));
  let calls = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      calls++;
      began();
      await Bun.sleep(100);
      return Response.json({ hits: { hits: [] } });
    },
  });
  const service = new SearchService(options(upstream.url.origin));
  const controller = new AbortController();
  try {
    const pending = service.search(
      { query: "water", mode: "hybrid" },
      "a",
      controller.signal,
    );
    await started;
    controller.abort();
    await expect(pending).rejects.toThrow("cancelled");
    expect(calls).toBe(1);
    expect(service.stats()).toMatchObject({ active: 0, admitted: 2 });
    const impossible = new SearchService(
      options(upstream.url.origin, { MCP_SESSION_RATE_LIMIT: "1" }),
    );
    try {
      await expect(
        impossible.search({ query: "water", mode: "hybrid" }, "a", signal()),
      ).rejects.toThrow("query_cost_exceeds_limit");
    } finally {
      impossible.close();
    }
    const held = new SearchService(
      options(upstream.url.origin, { MCP_STARTUP_HOLD_MS: "60000" }),
    );
    try {
      await expect(
        held.search({ query: "water", mode: "hybrid" }, "a", signal()),
      ).rejects.toThrow("startup_hold");
    } finally {
      held.close();
    }
    expect(calls).toBe(1);
  } finally {
    service.close();
    upstream.stop(true);
  }
});
test("empty lexical normalization reserves two but skips match-all and discloses the empty leg", async () => {
  const bodies: any[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      bodies.push(await r.json());
      return Response.json({ hits: { hits: [] } });
    },
  });
  const service = new SearchService(options(upstream.url.origin));
  try {
    const result = await service.search(
      { query: "who is it", mode: "hybrid" },
      "a",
      signal(),
    );
    expect(result.lexical_terms_empty).toBe(true);
    expect(result.mva_filter_warning).toBe(false);
    expect(result.warnings).toHaveLength(3);
    expect(result.warnings.join(" ")).not.toContain("MVA");
    expect(result.warnings.join(" ")).not.toContain("capability advisory");
    expect(bodies).toHaveLength(1);
    expect(bodies[0].knn.query).toBe("who is it");
    expect(service.stats().admitted).toBe(2);
  } finally {
    service.close();
    upstream.stop(true);
  }
});
