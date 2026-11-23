import { test, expect, spyOn } from "bun:test";
import { S3RequestPresigner } from "@aws-sdk/s3-request-presigner";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { OriginalService } from "../src/original-service";
import { fixtureCatalog, originalEnv, input } from "./original-fixture";
const tool = { name: "get_original_document", arguments: input };
async function connect(url: URL) {
  const client = new Client({
    name: "original-lifecycle-fixture",
    version: "1",
  });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", url));
  await client.connect(transport);
  return { client, transport };
}

test.each(["DELETE", "expiry", "shutdown", "cancel"])(
  "native %s during original presign settles and never refunds original budget",
  async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "original-native-life-"));
    const path = join(dir, "catalog.sqlite");
    fixtureCatalog(path);
    let started!: () => void;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    const signing = spyOn(
      S3RequestPresigner.prototype,
      "presign",
    ).mockImplementation(() => {
      started();
      return new Promise(() => {});
    });
    let service!: OriginalService;
    const issue = OriginalService.prototype.issue;
    const observed = spyOn(
      OriginalService.prototype,
      "issue",
    ).mockImplementation(function (this: OriginalService, ...args) {
      service = this;
      return issue.apply(this, args);
    });
    let now = 0;
    const app = createApp(
      config({ ...originalEnv(path), MCP_SESSION_TTL_MS: "60000" }),
      () => now,
    );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: app.fetch,
    });
    const { client, transport } = await connect(server.url);
    try {
      const controller = new AbortController();
      const pending = client
        .callTool(tool, { signal: controller.signal })
        .catch(() => null);
      await began;
      if (mode === "DELETE") await transport.terminateSession();
      else if (mode === "expiry") {
        now = 60000;
        await client.listTools().catch(() => {});
      } else if (mode === "shutdown") await app.close();
      else controller.abort();
      await Promise.race([
        pending,
        Bun.sleep(500).then(() => {
          throw new Error("native original request stranded");
        }),
      ]);
      for (let n = 0; n < 30 && service.admission.stats().active; n++)
        await Bun.sleep(5);
      expect(service.admission.stats().active).toBe(0);
      expect(service.admission.stats().admitted).toBe(1);
      expect(app.stats().admitted).toBe(0);
    } finally {
      observed.mockRestore();
      signing.mockRestore();
      await client.close();
      await app.close();
      server.stop(true);
      rmSync(dir, { recursive: true });
    }
  },
);

test("native global original budget survives DELETE/new session and resets only at rolling boundary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "original-native-global-"));
  const path = join(dir, "catalog.sqlite");
  fixtureCatalog(path);
  let now = 0;
  const app = createApp(
    config({ ...originalEnv(path), MCP_ORIGINALS_GLOBAL_LIMIT: "1" }),
    () => now,
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  const first = await connect(server.url),
    next = await connect(server.url);
  try {
    expect((await first.client.callTool(tool)).isError).not.toBe(true);
    await first.transport.terminateSession();
    expect(JSON.stringify(await next.client.callTool(tool))).toContain(
      "global_rate",
    );
    now = 59999;
    expect(JSON.stringify(await next.client.callTool(tool))).toContain(
      "global_rate",
    );
    now = 60000;
    expect((await next.client.callTool(tool)).isError).not.toBe(true);
    expect(app.stats().admitted).toBe(0);
  } finally {
    await first.client.close();
    await next.client.close();
    await app.close();
    server.stop(true);
    rmSync(dir, { recursive: true });
  }
});
