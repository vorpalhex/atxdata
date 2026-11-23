import { test, expect } from "bun:test";
import { config } from "../src/config";
import { originalEnv } from "./original-fixture";
test("originals disabled by default; explicit complete credentials, bounded TTL and HTTPS required", () => {
  expect(
    config({ MCP_PUBLIC_ALIASES: "public=documents" }).originals,
  ).toBeUndefined();
  expect(
    config({ ...originalEnv("fixture.sqlite"), MCP_ORIGINALS_ENABLED: "0" })
      .originals,
  ).toBeUndefined();
  const good = config({
    ...originalEnv("fixture.sqlite"),
    MCP_ORIGINALS_ENDPOINT: "https://s3.example.invalid",
    MCP_ORIGINALS_ALLOW_INSECURE_TEST: "0",
  }).originals!;
  expect(good.ttlSeconds).toBe(900);
  expect(good.globalLimit).toBe(80);
  expect(
    config({
      ...originalEnv("fixture.sqlite"),
      MCP_ORIGINALS_TTL_SECONDS: "3600",
    }).originals!.ttlSeconds,
  ).toBe(3600);
  for (const [name, value] of [
    ["MCP_ORIGINALS_ENABLED", "yes"],
    ["MCP_ORIGINALS_CATALOG", ""],
    ["MCP_ORIGINALS_REGION", ""],
    ["MCP_ORIGINALS_BUCKET", "../private"],
    ["MCP_ORIGINALS_ACCESS_KEY_ID", ""],
    ["MCP_ORIGINALS_SECRET_ACCESS_KEY", ""],
    ["MCP_ORIGINALS_ALLOW_INSECURE_TEST", "0"],
    ["MCP_ORIGINALS_ENDPOINT", "http://public.invalid"],
    ["MCP_ORIGINALS_ENDPOINT", "https://user:password@s3.invalid"],
    ["MCP_ORIGINALS_ENDPOINT", "https://s3.invalid/path"],
    ["MCP_ORIGINALS_ENDPOINT", "https://s3.invalid/?secret=private"],
    ["MCP_ORIGINALS_ENDPOINT", "https://s3.invalid/#private"],
    ["MCP_ORIGINALS_ENDPOINT", "file:///private/catalog"],
    ["MCP_ORIGINALS_TTL_SECONDS", "3601"],
    ["MCP_ORIGINALS_TTL_SECONDS", "0"],
    ["MCP_ORIGINALS_TTL_SECONDS", "9e2"],
    ["MCP_ORIGINALS_SESSION_LIMIT", "-1"],
    ["MCP_ORIGINALS_GLOBAL_LIMIT", "NaN"],
  ])
    expect(() =>
      config({ ...originalEnv("fixture.sqlite"), [name!]: value }),
    ).toThrow("Invalid originals configuration");
});
