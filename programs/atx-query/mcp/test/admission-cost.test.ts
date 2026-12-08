import { test, expect } from "bun:test";
import { Admission } from "../src/admission";
test("cost two uses the longer session window and opens at the exact joint boundary", () => {
  let now = 0;
  const a = new Admission(
    { sessionLimit: 2, globalLimit: 3, startupHoldMs: 0 },
    () => now,
  );
  a.enter("b")();
  now = 1000;
  a.enter("a")();
  now = 2000;
  a.enter("a")();
  now = 3000;
  expect(rejection(() => a.enter("a", 2))).toMatchObject({
    code: "session_rate",
    retryAfterMs: 59000,
  });
  now = 61999;
  expect(rejection(() => a.enter("a", 2))).toMatchObject({
    code: "session_rate",
    retryAfterMs: 1,
  });
  now = 62000;
  a.enter("a", 2)();
  expect(a.stats().admitted).toBe(5);
});
function rejection(run: () => unknown) {
  try {
    run();
    throw new Error("unexpected admission");
  } catch (error) {
    return error;
  }
}
test("hybrid atomically reserves two units and never partially debits joint rejection", () => {
  let now = 0;
  const a = new Admission(
    { sessionLimit: 3, globalLimit: 4, startupHoldMs: 0 },
    () => now,
  );
  a.enter("a", 2)();
  expect(a.stats().admitted).toBe(2);
  expect(rejection(() => a.enter("a", 2))).toMatchObject({
    code: "session_rate",
    retryAfterMs: 60000,
  });
  expect(a.stats().admitted).toBe(2);
  a.enter("fresh", 2)();
  expect(a.stats().admitted).toBe(4);
  expect(rejection(() => a.enter("another", 2))).toMatchObject({
    code: "global_rate",
    retryAfterMs: 60000,
  });
  now = 60000;
  a.enter("a", 2)();
  expect(a.stats().admitted).toBe(6);
});
test("cost two retry waits for enough expirations and selects longest joint window", () => {
  let now = 0;
  const options = { sessionLimit: 4, globalLimit: 5, startupHoldMs: 0 };
  const a = new Admission(options, () => now);
  a.enter("a")();
  now = 1000;
  a.enter("a")();
  now = 2000;
  a.enter("a")();
  now = 3000;
  a.enter("b")();
  now = 4000;
  a.enter("b")();
  options.sessionLimit = 3;
  options.globalLimit = 4;
  now = 5000;
  expect(rejection(() => a.enter("a", 2))).toMatchObject({
    code: "global_rate",
    retryAfterMs: 57000,
  });
  now = 61999;
  expect(rejection(() => a.enter("a", 2))).toMatchObject({
    code: "global_rate",
    retryAfterMs: 1,
  });
  now = 62000;
  a.enter("a", 2)();
  expect(a.stats().admitted).toBe(7);
});
test("insufficient configured limits are permanent and invalid costs cannot bypass accounting", () => {
  const a = new Admission({
    sessionLimit: 1,
    globalLimit: 10,
    startupHoldMs: 0,
  });
  expect(rejection(() => a.enter("a", 2))).toMatchObject({
    code: "query_cost_exceeds_limit",
    retryAfterMs: 0,
  });
  for (const cost of [0, -1, 1.5, 3, NaN])
    expect(rejection(() => a.enter("a", cost))).toMatchObject({
      code: "invalid_cost",
      retryAfterMs: 0,
    });
  expect(a.stats().admitted).toBe(0);
});
test("cost two shares busy/capacity and idempotent release without spending rejected reservations", () => {
  const a = new Admission({
    sessionLimit: 10,
    globalLimit: 10,
    startupHoldMs: 0,
    maxSessions: 1,
  });
  const release = a.enter("a", 2);
  expect(() => a.enter("b", 2)).toThrow("busy");
  expect(a.stats().admitted).toBe(2);
  release();
  release();
  expect(() => a.enter("b", 2)).toThrow("state_capacity");
  expect(a.stats().admitted).toBe(2);
  a.enter("a", 2)();
  expect(a.stats().admitted).toBe(4);
});
