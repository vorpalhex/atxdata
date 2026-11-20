import { test, expect } from "bun:test";
import { Sessions } from "../src/sessions";
import { config } from "../src/config";

test("native registry expires and disposes entries, rejects forged IDs and bounds issuance", () => {
  let now = 0;
  const disposed: string[] = [];
  const s = new Sessions(
    { ttlMs: 120_000, issueLimit: 2, maxSessions: 2 },
    (v: string) => disposed.push(v),
    () => now,
  );
  const id = s.reserve("first");
  expect(s.get(id)).toBe("first");
  expect(s.get("caller-chosen")).toBeUndefined();
  s.reserve("second");
  expect(() => s.reserve("third")).toThrow("issuance_rate");
  now = 60_000;
  expect(() => s.reserve("third")).toThrow("session_capacity");
  now = 120_000;
  expect(s.get(id)).toBeUndefined();
  expect(disposed).toEqual(["first", "second"]);
  const next = s.reserve("third");
  s.delete(next);
  expect(s.get(next)).toBeUndefined();
  expect(disposed).toContain("third");
  s.close();
});
test("issuance diagnostics use the oldest retained attempt without resetting on deletion", () => {
  let now = 1000;
  const s = new Sessions(
    { ttlMs: 120_000, issueLimit: 2, maxSessions: 4 },
    () => {},
    () => now,
  );
  const first = s.reserve("first");
  now = 2000;
  s.reserve("second");
  s.delete(first);
  now = 3000;
  let error: unknown;
  try {
    s.reserve("third");
  } catch (e) {
    error = e;
  }
  expect(error).toMatchObject({
    code: "issuance_rate",
    retryAfterMs: 60_000 - (now - 1000),
  });
  now = 61_000;
  expect(s.get(s.reserve("third"))).toBe("third");
  s.close();
});

test("config needs no signing key, explicit public aliases and bounded valid values", () => {
  expect(() => config({})).toThrow();
  const env = { MCP_PUBLIC_ALIASES: "council=atx_documents" };
  const c = config(env);
  expect(c.sessionLimit).toBe(200);
  expect(c.globalLimit).toBe(800);
  expect(c.startupHoldMs).toBe(60_000);
  expect(() =>
    config({ ...env, MCP_PUBLIC_ALIASES: "x=atxq_private" }),
  ).toThrow();
  expect(() => config({ ...env, MCP_GLOBAL_RATE_LIMIT: "NaN" })).toThrow();
  expect(() => config({ ...env, MCP_STARTUP_HOLD_MS: "0" })).toThrow();
  expect(() =>
    config({ ...env, MANTICORE_URL: "http://localhost:9308/path" }),
  ).toThrow();
  expect(() => config({ ...env, MCP_PUBLIC_KINDS: "a".repeat(100) })).toThrow();
  expect(() => config({ ...env, MCP_HOST: "invalid/path" })).toThrow();
  expect(() => config({ ...env, MCP_ALLOWED_HOSTS: "*" })).toThrow();
});
