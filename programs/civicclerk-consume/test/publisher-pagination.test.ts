import { expect, test } from "bun:test";
import { CivicClerkClient } from "../src/client";

const from = "2024-08-14";
const to = "2026-11-25";
const base = "https://traviscotx.api.civicclerk.com/v1/";
// Authored equivalent of the retained HTTP200: 15 of 201, exact nextLink.
const publisherNext =
  "https://traviscotx.api.civicclerk.com/v1/Events?$count=true&$filter=eventDate%20ge%202024-08-14T00%3A00%3A00Z%20and%20eventDate%20lt%202026-11-26T00%3A00%3A00Z%20and%20isPublished%20eq%20%27Published%27&$top=10&$skiptoken=id-2595";
const events = (start: number, length: number) =>
  Array.from({ length }, (_, i) => ({
    id: start + i,
    eventName: "Commissioners Court Voting Session",
    eventDate: "2025-02-04T09:00:00Z",
    publishedFiles: [],
  }));
function fixture(responses: unknown[]) {
  const urls: URL[] = [];
  const api = new CivicClerkClient(
    {
      async getJson<T>(url: string): Promise<T> {
        urls.push(new URL(url));
        if (!responses.length) throw new Error("unexpected metadata request");
        return responses.shift() as T;
      },
      async request<T>(): Promise<T> {
        throw new Error("document transfer forbidden");
      },
    },
    base,
  );
  return { api, urls };
}
const first = () => ({
  value: events(2576, 15),
  "@odata.count": 201,
  "@odata.nextLink": publisherNext,
});

test("publisher smaller top resumes the 15-of-201 census without truncation", async () => {
  const f = fixture([first()]);
  const page = await f.api.listEventsPage(from, to, { maxPages: 1 });
  expect(page.complete).toBe(false);
  expect(page.events).toHaveLength(15);
  expect(page.continuation?.count).toBe(201);
  const remaining = Array.from({ length: 19 }, (_, i) => ({
    value: events(3000 + i * 10, i === 18 ? 6 : 10),
    "@odata.count": 201,
    ...(i < 18 ? { "@odata.nextLink": `?$top=10&$skiptoken=opaque-${i}` } : {}),
  }));
  const resumed = fixture(remaining);
  const rest = await resumed.api.listEventsPage(from, to, {
    maxPages: 19,
    continuation: page.continuation,
  });
  expect(rest.complete).toBe(true);
  expect(rest.events).toHaveLength(186);
  expect(new Set([...page.events, ...rest.events].map((e) => e.id)).size).toBe(
    201,
  );
  expect(resumed.urls).toHaveLength(19);
  for (const url of resumed.urls) {
    expect(url.origin + url.pathname).toBe(base + "Events");
    expect(url.searchParams.get("$top")).toBe("10");
    expect(url.searchParams.get("$filter")).toBe(
      f.urls[0]!.searchParams.get("$filter"),
    );
    expect(url.searchParams.get("$count")).toBe("true");
  }
});

test("smaller publisher top remains a response row ceiling", async () => {
  const f = fixture([
    first(),
    { value: events(3000, 11), "@odata.count": 201 },
  ]);
  await expect(f.api.listEvents(from, to)).rejects.toThrow(
    "event page ceiling exceeded",
  );
  expect(f.urls).toHaveLength(2);
});

for (const top of [
  "0",
  "26",
  "100",
  "01",
  "1.0",
  "+1",
  "-1",
  "1e1",
  "",
  "9007199254740992",
]) {
  test(`rejects noncanonical or raised publisher top ${JSON.stringify(top)}`, async () => {
    const next = new URL(publisherNext);
    next.searchParams.set("$top", top);
    const f = fixture([{ ...first(), "@odata.nextLink": next.href }]);
    await expect(f.api.listEvents(from, to)).rejects.toThrow(
      "pagination bounds",
    );
    expect(f.urls).toHaveLength(1);
  });
}

for (const [name, change] of [
  [
    "filter",
    (u: URL) => u.searchParams.set("$filter", "eventDate ge 2000-01-01"),
  ],
  ["count", (u: URL) => u.searchParams.set("$count", "false")],
  [
    "origin",
    (u: URL) => {
      u.hostname = "elsewhere.test";
    },
  ],
  [
    "route",
    (u: URL) => {
      u.pathname += "/2576";
    },
  ],
  ["duplicate top", (u: URL) => u.searchParams.append("$top", "10")],
  ["token", (u: URL) => u.searchParams.set("$skiptoken", "\n")],
] as const) {
  test(`smaller top does not admit changed ${name}`, async () => {
    const next = new URL(publisherNext);
    change(next);
    const f = fixture([{ ...first(), "@odata.nextLink": next.href }]);
    await expect(f.api.listEvents(from, to)).rejects.toThrow("pagination");
    expect(f.urls).toHaveLength(1);
  });
}

test("smaller top preserves page budget and incomplete result", async () => {
  const f = fixture([
    first(),
    { value: events(3000, 10), "@odata.nextLink": "?$top=10&$skiptoken=next" },
  ]);
  const page = await f.api.listEventsPage(from, to, { maxPages: 2 });
  expect(page.complete).toBe(false);
  expect(page.events).toHaveLength(25);
  expect(page.continuation?.count).toBe(201);
  expect(f.urls).toHaveLength(2);
  await expect(
    fixture([first()]).api.listEvents(from, to, { maxPages: 1 }),
  ).rejects.toThrow("ceiling");
});

for (const [name, response, diagnostic] of [
  ["duplicate ID", { value: events(2576, 1) }, "duplicate"],
  [
    "cycle",
    { value: events(3000, 10), "@odata.nextLink": publisherNext },
    "cyclic",
  ],
  [
    "skip gap",
    { value: events(3000, 10), "@odata.nextLink": "?$top=10&$skip=26" },
    "offset/history",
  ],
  ["terminal count", { value: events(3000, 10) }, "count mismatch"],
  [
    "changed count",
    { value: events(3000, 10), "@odata.count": 200 },
    "event count",
  ],
] as const) {
  test(`smaller top still rejects ${name}`, async () => {
    const f = fixture([first(), response]);
    await expect(f.api.listEvents(from, to)).rejects.toThrow(diagnostic);
    expect(f.urls).toHaveLength(2);
  });
}
