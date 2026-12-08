import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app";
import { config } from "../src/config";
import {
  fixtureCatalog,
  originalEnv,
  sha as fixtureSha,
} from "./original-fixture";
import { verifyOriginals, main } from "../scripts/verify-originals";

test("recipe verifier really downloads bytes via native MCP link; rejects corrupt GET instead of inventing receipt", async () => {
  const bytes = new Uint8Array([0, 255, 254, 13, 10, 0, 1, 2]);
  const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const dir = mkdtempSync(join(tmpdir(), "original-recipe-"));
  const path = join(dir, "catalog.sqlite");
  fixtureCatalog(path);
  const source = join(dir, "original.bin");
  await Bun.write(source, bytes);
  const db = new Database(path);
  db.query(
    "UPDATE originals SET sha256=?,object_key=?,byte_length=?,filename=?,media_type=?",
  ).run(
    sha,
    `originals/sha256/${sha.slice(0, 2)}/${sha}`,
    bytes.length,
    "original.bin",
    "application/octet-stream",
  );
  db.query("UPDATE corpus_originals SET sha256=? WHERE sha256=?").run(
    sha,
    fixtureSha,
  );
  db.close();
  let corrupt = false,
    downloads = 0;
  // Offline HTTP boundary fixture only: not an S3 auth/provider proof.
  const s3 = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      downloads++;
      const url = new URL(request.url);
      expect(url.searchParams.get("versionId")).toBe("fixture-version");
      expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/);
      return new Response(corrupt ? bytes.slice(1) : bytes, {
        headers: {
          "Content-Type": url.searchParams.get("response-content-type")!,
          "Content-Disposition": url.searchParams.get(
            "response-content-disposition",
          )!,
        },
      });
    },
  });
  const app = createApp(
    config({
      ...originalEnv(path),
      MCP_ORIGINALS_ENDPOINT: s3.url.origin,
      MCP_ORIGINALS_GLOBAL_LIMIT: "10",
    }),
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  const records = [
    {
      document_id: "sha256:" + sha,
      sha256: sha,
      path: source,
      corpus: "public",
    },
  ];
  try {
    const receipt = await verifyOriginals(
      records,
      new URL("/mcp", server.url).href,
      s3.url.origin,
    );
    expect(receipt.verified).toEqual([
      {
        document_id: "sha256:" + sha,
        sha256: sha,
        byte_length: bytes.length,
        filename: "original.bin",
      },
    ]);
    const manifestPath = join(dir, "manifest.json");
    await Bun.write(manifestPath, JSON.stringify({ version: 1, records }));
    await main([
      "--manifest",
      manifestPath,
      "--mcp-url",
      new URL("/mcp", server.url).href,
      "--s3-origin",
      s3.url.origin,
    ]);
    await expect(main([])).rejects.toThrow("--manifest required");
    await expect(main(["--unknown"])).rejects.toMatchObject({
      code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
    });
    await Bun.write(manifestPath, JSON.stringify({ version: 2, records }));
    await expect(
      main([
        "--manifest",
        manifestPath,
        "--mcp-url",
        new URL("/mcp", server.url).href,
        "--s3-origin",
        s3.url.origin,
      ]),
    ).rejects.toThrow("Manifest version must be 1");
    corrupt = true;
    await expect(
      verifyOriginals(records, new URL("/mcp", server.url).href, s3.url.origin),
    ).rejects.toThrow("Download SHA256 mismatch");
    expect(downloads).toBe(3);
  } finally {
    await app.close();
    server.stop(true);
    s3.stop(true);
    rmSync(dir, { recursive: true });
  }
});
