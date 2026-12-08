import { test, expect } from "bun:test";
import { Admission, SearchError } from "../src/admission";

test("search failures without a retry window report zero wait", () => {
  expect(new SearchError("invalid_input")).toMatchObject({
    code: "invalid_input",
    retryAfterMs: 0,
  });
});

test("exact rolling 200/session and 800/global, joint admission and no queue", () => {
  let now = 0;
  const a = new Admission(
    { sessionLimit: 200, globalLimit: 800, startupHoldMs: 0 },
    () => now,
  );
  const run = (id: string) => {
    const end = a.enter(id);
    end();
  };
  for (let i = 0; i < 200; i++) run("a");
  expect(() => run("a")).toThrow("session_rate");
  for (const id of ["b", "c", "d"]) for (let i = 0; i < 200; i++) run(id);
  expect(() => run("fresh")).toThrow("global_rate");
  expect(a.stats().admitted).toBe(800);
  now = 60_000;
  const end = a.enter("a");
  expect(() => a.enter("b")).toThrow("busy");
  end();
  end();
  run("b");
  expect(a.stats().active).toBe(0);
});
test("startup hold, retry timing, reductions and concurrent boundary retain history", async () => {
  let now = 0;
  const options = {
    sessionLimit: 2,
    globalLimit: 3,
    startupHoldMs: 60_000,
    maxSessions: 2,
  };
  const a = new Admission(options, () => now);
  expect(() => a.enter("a")).toThrow("startup_hold");
  now = 60_000;
  a.enter("a")();
  now = 61_000;
  a.enter("a")();
  options.sessionLimit = 1;
  try {
    a.enter("a");
    throw new Error("unexpected admission");
  } catch (e) {
    expect((e as { retryAfterMs: number }).retryAfterMs).toBe(60_000);
  }
  a.enter("b")();
  expect(() => a.enter("c")).toThrow("global_rate");
  now = 120_000;
  options.sessionLimit = 2;
  const attempts = await Promise.all(
    Array.from({ length: 20 }, async () => {
      try {
        const end = a.enter("a");
        await Promise.resolve();
        end();
        return true;
      } catch {
        return false;
      }
    }),
  );
  expect(attempts.filter(Boolean)).toHaveLength(1);
  expect(a.stats().admitted).toBe(4);
});

test("startup hold exposes exact remaining wait and opens on its boundary", () => {
  let now = 1000;
  const a = new Admission(
    { sessionLimit: 2, globalLimit: 2, startupHoldMs: 60_000 },
    () => now,
  );
  now = 2000;
  expect(a.holding()).toBe(true);
  let error: unknown;
  try {
    a.enter("a");
  } catch (e) {
    error = e;
  }
  expect(error).toMatchObject({
    code: "startup_hold",
    retryAfterMs: 60_000 - (now - 1000),
  });
  now = 61_000;
  expect(a.holding()).toBe(false);
  a.enter("a")();
});

test("retry diagnostics select the longer blocking window after limit reductions", () => {
  let now = 1000;
  const options = { sessionLimit: 1, globalLimit: 2, startupHoldMs: 0 };
  const a = new Admission(options, () => now);
  a.enter("older")();
  now = 2000;
  a.enter("newer")();
  now = 3000;
  let own: unknown;
  try {
    a.enter("newer");
  } catch (e) {
    own = e;
  }
  expect(own).toMatchObject({
    code: "session_rate",
    retryAfterMs: 60_000 - (now - 2000),
  });
  options.globalLimit = 1;
  let global: unknown;
  try {
    a.enter("older");
  } catch (e) {
    global = e;
  }
  expect(global).toMatchObject({
    code: "global_rate",
    retryAfterMs: 60_000 - (now - 2000),
  });
  expect(a.stats().rejected).toEqual({ session_rate: 1, global_rate: 1 });
  expect(a.stats().admitted).toBe(2);
});

test("capacity rejects new identities without evicting existing rate history", () => {
  const a = new Admission(
    { sessionLimit: 3, globalLimit: 8, startupHoldMs: 0, maxSessions: 1 },
    () => 0,
  );
  a.enter("existing")();
  let error: unknown;
  try {
    a.enter("new");
  } catch (e) {
    error = e;
  }
  expect(error).toMatchObject({ code: "state_capacity", retryAfterMs: 60_000 });
  a.enter("existing")();
  expect(a.stats()).toMatchObject({
    sessions: 1,
    admitted: 2,
    rejected: { state_capacity: 1 },
  });
});

test("an old release cannot free a newer search slot and busy diagnostics count rejections", () => {
  const a = new Admission(
    { sessionLimit: 5, globalLimit: 8, startupHoldMs: 0 },
    () => 0,
  );
  const old = a.enter("a");
  old();
  const current = a.enter("b");
  old();
  for (let i = 0; i < 2; i++) {
    let error: unknown;
    try {
      a.enter("c");
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ code: "busy", retryAfterMs: 0 });
  }
  expect(a.stats()).toMatchObject({
    active: 1,
    admitted: 2,
    rejected: { busy: 2 },
  });
  current();
  expect(a.stats().active).toBe(0);
});
