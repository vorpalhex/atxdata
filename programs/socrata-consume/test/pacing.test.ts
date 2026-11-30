import { test, expect } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { Session, transportPreflight } from "../src/transport";
import { origin } from "../src/source";

const base = process.env.SOCRATA_TEST_ROOT;
if (!base) throw Error("set SOCRATA_TEST_ROOT");
const url = origin + "/api/views/8c6z-qnmj.json";

test("source minimum is full-body completion plus 3000ms, including reopen", async () => {
  const root = await mkdtemp(join(base, "pacing-"));
  let time = 1800000000000;
  const starts: number[] = [],
    completions: number[] = [];
  const deps = {
    clockDomain: "fixture-epoch-ms",
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
    fetch: async () => {
      starts.push(time);
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("[]"));
          },
          pull(c) {
            time += 700;
            completions.push(time);
            c.close();
          },
        }),
      );
    },
  };
  let s = await Session.open(root, deps);
  try {
    const run = s.start("fixture", {});
    await s.request(run, "first", url);
    await s.request(run, "second", url);
  } finally {
    await s.close();
  }
  s = await Session.open(root, deps);
  try {
    const run = s.start("fixture", {});
    await s.request(run, "reopened", url);
    expect(starts[1]! - completions[0]!).toBeGreaterThanOrEqual(3000);
    expect(starts[2]! - completions[1]!).toBeGreaterThanOrEqual(3000);
    expect(s.archive.store.minimumSpacing()).toBe(3000);
  } finally {
    await s.close();
  }
  transportPreflight(join(root, "transport"));
});

test("source floor preserves stricter inherited spacing and server hold on reopen", async () => {
  const root = await mkdtemp(join(base, "stricter-pacing-"));
  let time = 1800000000000;
  const starts: number[] = [];
  const deps = {
    clockDomain: "fixture-epoch-ms",
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
    fetch: async () => {
      starts.push(time);
      return new Response("[]", { headers: { "Retry-After": "12" } });
    },
  };
  let s = await Session.open(root, deps);
  try {
    s.archive.setSpacing(8000);
    await s.request(s.start("fixture", {}), "first", url);
  } finally {
    await s.close();
  }
  s = await Session.open(root, deps);
  try {
    await s.request(s.start("fixture", {}), "second", url);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(12000);
    expect(s.archive.store.minimumSpacing()).toBe(8000);
  } finally {
    await s.close();
  }
  transportPreflight(join(root, "transport"));
});
