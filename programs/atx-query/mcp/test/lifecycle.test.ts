import { test, expect } from "bun:test";
import { createApp } from "../src/app";
import { config } from "../src/config";
const options = (extra: Record<string, string> = {}) =>
  config({
    MCP_PUBLIC_ALIASES: "public=atx_documents",
    MCP_STARTUP_HOLD_MS: "0",
    MCP_TEST_ALLOW_SHORT_HOLD: "1",
    ...extra,
  });
const init = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "fixture", version: "1" },
  },
};
function request(
  app: ReturnType<typeof createApp>,
  body: unknown = init,
  id?: string,
  method = "POST",
) {
  return app.fetch(
    new Request("http://localhost/mcp", {
      method,
      headers: {
        host: "localhost",
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        ...(id
          ? { "Mcp-Session-Id": id, "MCP-Protocol-Version": "2025-11-25" }
          : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    }),
  );
}
async function initialize(app: ReturnType<typeof createApp>) {
  const r = await request(app);
  expect(r.status).toBe(200);
  expect((await r.json()).result.protocolVersion).toBe("2025-11-25");
  return r.headers.get("Mcp-Session-Id")!;
}
test("unknown/forged IDs, absolute expiry, DELETE and restart return standard 404; no GET stream", async () => {
  let now = 0;
  const app = createApp(options({ MCP_SESSION_TTL_MS: "60000" }), () => now);
  try {
    expect((await request(app, {}, "forged")).status).toBe(404);
    const id = await initialize(app);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await request(app, {}, id, "GET")).status).toBe(405);
    now = 60000;
    expect((await request(app, {}, id)).status).toBe(404);
    const next = await initialize(app);
    expect((await request(app, {}, next, "DELETE")).status).toBe(200);
    expect((await request(app, {}, next)).status).toBe(404);
    const fresh = createApp(options());
    try {
      expect((await request(fresh, {}, id)).status).toBe(404);
    } finally {
      await fresh.close();
    }
  } finally {
    await app.close();
  }
});
test("issuance window survives DELETE and concurrent initialization reserves capacity", async () => {
  const app = createApp(options({ MCP_ISSUE_LIMIT: "1" }));
  try {
    const id = await initialize(app);
    await request(app, {}, id, "DELETE");
    const denied = await request(app);
    expect(denied.status).toBe(429);
    expect(await denied.json()).toMatchObject({ code: "issuance_rate" });
  } finally {
    await app.close();
  }
  const capped = createApp(options({ MCP_MAX_SESSIONS: "1" }));
  try {
    const first = request(capped);
    const second = await request(capped);
    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({ code: "session_capacity" });
    const accepted = await first;
    expect(accepted.status).toBe(200);
  } finally {
    await capped.close();
  }
});
test("malformed handshake frees capacity and shutdown cannot resurrect pending initialization", async () => {
  const app = createApp(options({ MCP_MAX_SESSIONS: "1" }));
  try {
    expect((await request(app, {})).status).toBe(400);
    await initialize(app);
  } finally {
    await app.close();
  }
  const pending = createApp(options());
  const response = request(pending);
  await pending.close();
  expect((await response).status).toBe(503);
  expect((await request(pending)).status).toBe(503);
});
for (const action of ["DELETE", "expiry", "shutdown"])
  test.each([
    { name: "search_documents", arguments: { query: "water" } },
    { name: "search_documents", arguments: { query: "water", mode: "hybrid" } },
    {
      name: "read_document_chunks",
      arguments: { document_id: `metadata:${"a".repeat(64)}` },
    },
  ])(
    `${action} during active $name settles the HTTP request and retains spent budget`,
    async (tool) => {
      let started!: () => void;
      const began = new Promise<void>((r) => (started = r));
      const upstream = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch() {
          started();
          await Bun.sleep(100);
          return Response.json({ hits: { hits: [] } });
        },
      });
      let now = 0;
      const app = createApp(
        options({
          MANTICORE_URL: upstream.url.origin,
          MCP_SESSION_TTL_MS: "60000",
        }),
        () => now,
      );
      try {
        const id = await initialize(app);
        const pending = request(
          app,
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: tool,
          },
          id,
        );
        await began;
        if (action === "DELETE")
          expect((await request(app, {}, id, "DELETE")).status).toBe(200);
        else if (action === "expiry") {
          now = 60000;
          expect((await request(app, {}, id)).status).toBe(404);
        } else await app.close();
        const response = await Promise.race([
          pending,
          Bun.sleep(300).then(() => null),
        ]);
        expect(response?.status).toBe(action === "shutdown" ? 503 : 404);
        expect(app.stats().admitted).toBe(
          tool.arguments.mode === "hybrid" ? 2 : 1,
        );
        for (let n = 0; n < 20 && app.stats().active; n++) await Bun.sleep(5);
        expect(app.stats().active).toBe(0);
      } finally {
        await app.close();
        upstream.stop(true);
      }
    },
  );
test.each([
  { mode: "keyword", cost: "1" },
  { mode: "hybrid", cost: "2" },
])(
  "DELETE and new native identity do not reset global query ceiling for $mode",
  async ({ mode, cost }) => {
    let calls = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        calls++;
        return Response.json({ hits: { hits: [] } });
      },
    });
    const app = createApp(
      options({
        MANTICORE_URL: upstream.url.origin,
        MCP_GLOBAL_RATE_LIMIT: cost,
      }),
    );
    const search = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "search_documents", arguments: { query: "water", mode } },
    };
    try {
      const id = await initialize(app);
      expect(
        (await (await request(app, search, id)).json()).result.isError,
      ).not.toBe(true);
      await request(app, {}, id, "DELETE");
      const next = await initialize(app);
      expect(
        JSON.stringify(await (await request(app, search, next)).json()),
      ).toContain("global_rate");
      expect(calls).toBe(Number(cost));
    } finally {
      await app.close();
      upstream.stop(true);
    }
  },
);
