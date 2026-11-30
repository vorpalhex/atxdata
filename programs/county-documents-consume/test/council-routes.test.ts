import { expect, test } from "bun:test";
import { pageLinks, pageUrl } from "../src/discovery";
import { Engine } from "../src/engine";
import { Transport } from "../src/transport";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import {
  cityDiscoveryLinkSelected,
  cityDiscoveryScopeYear,
} from "../src/city-discovery-scope";

const source = "austin-council-archives";
test("native CLI imports the publisher year-to-meeting navigation without originals or traffic", async () => {
  const root = await mkdtemp(join(process.env.TMPDIR!, "council-native-"));
  const href = "/council/2040/20400229-spec";
  const input = join(root, "index.html");
  await Bun.write(
    input,
    `<main><a href="${href}">February 29, 2040 Austin City Council Special Called Meeting</a></main>`,
  );
  const seed = await Engine.open(join(root, "archive"));
  await seed.importPage(
    source,
    "https://www.austintexas.gov/council/archive/city_council_meeting_archives",
    '<main><a href="/council/2040/2040_master_index">2040</a></main>',
    "authored-fixture",
  );
  await seed.close();
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../src/cli.ts"),
      "import-page",
      "--root",
      join(root, "archive"),
      "--source",
      source,
      "--page",
      "https://www.austintexas.gov/council/2040/2040_master_index",
      "--input",
      input,
      "--origin",
      "authored-fixture",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(exit, err + out).toBe(0);
  const engine = await Engine.open(join(root, "archive"));
  try {
    expect((await engine.discoveryPages(source)).map((x) => x.href)).toContain(
      href,
    );
    expect(engine.list(source, { limit: 10 })).toHaveLength(0);
  } finally {
    await engine.close();
  }
});
test("public engine traverses only source-linked calendar-consistent meetings with existing budgets", async () => {
  const root = await mkdtemp(join(process.env.TMPDIR!, "council-tree-"));
  const engine = await Engine.open(root);
  const index = "https://www.austintexas.gov/council/2040/2040_master_index";
  const meeting = "https://www.austintexas.gov/council/2040/20400229-wrk";
  const conflict = "https://www.austintexas.gov/council/2040/20400228-wrk";
  const calls: string[] = [];
  let clock = Date.now();
  try {
    await engine.importPage(
      source,
      "https://www.austintexas.gov/council/archive/city_council_meeting_archives",
      '<main><a href="/council/2040/2040_master_index">2040</a></main>',
      "authored-fixture",
    );
    const transport = new Transport(
      engine,
      {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        fetch: async (url) => {
          calls.push(url);
          return new Response(
            url === index
              ? `<main><a href="${meeting}">February 29, 2040 Austin City Council Work Session</a><a href="${conflict}">February 29, 2040 Austin City Council Work Session</a></main>`
              : "<main>City of Austin</main>",
            { headers: { "content-type": "text/html" } },
          );
        },
      },
      { maxRequests: 3, maxPages: 3 },
    );
    await transport.discoverTree(source, index, { year: "2040" });
    expect(calls).toEqual([index, meeting]);
    expect(
      (await engine.discoveryPages(source)).some((x) => x.url === conflict),
    ).toBe(true);
    expect(engine.list(source, { limit: 10 })).toHaveLength(0);
  } finally {
    await engine.close();
  }
});
test("direct discovery refuses conflicting meeting label/date before HTTP", async () => {
  const root = await mkdtemp(join(process.env.TMPDIR!, "council-direct-"));
  const engine = await Engine.open(root);
  let calls = 0;
  const index = "https://www.austintexas.gov/council/2040/2040_master_index";
  try {
    await engine.importPage(
      source,
      "https://www.austintexas.gov/council/archive/city_council_meeting_archives",
      '<main><a href="/council/2040/2040_master_index">2040</a></main>',
      "authored-fixture",
    );
    await engine.importPage(
      source,
      index,
      '<main><a href="/council/2040/20400229-reg">February 28, 2040 Austin City Council Regular Meeting</a></main>',
      "authored-fixture",
    );
    await expect(
      new Transport(engine, {
        fetch: async () => {
          calls++;
          return new Response("<main>City</main>", {
            headers: { "content-type": "text/html" },
          });
        },
      }).discover(
        source,
        "https://www.austintexas.gov/council/2040/20400229-reg",
      ),
    ).rejects.toThrow(/unapproved/);
    expect(calls).toBe(0);
  } finally {
    await engine.close();
  }
});
const page = "https://www.austintexas.gov/council/2024/2024_master_index";
for (const route of [
  "2039/20400229-reg",
  "2040/20400230-spec",
  "2041/20410229-wrk",
]) {
  test(`reject invalid or conflicting Council calendar ${route}`, () => {
    expect(() => pageUrl(source, `/council/${route}`, page)).toThrow();
  });
}
for (const suffix of ["reg", "spec", "wrk"]) {
  test(`arbitrary leap-year ${suffix} route`, () => {
    const url = `https://www.austintexas.gov/council/2040/20400229-${suffix}`;
    expect(pageUrl(source, url, page)).toBe(url);
    expect(
      cityDiscoveryLinkSelected(
        source,
        { url, label: "February 29, 2040" },
        "2040",
      ),
    ).toBe(true);
    for (const label of ["Meeting", "February 30, 2040", "February 29, 2039"]) {
      expect(cityDiscoveryLinkSelected(source, { url, label }, "2040")).toBe(
        false,
      );
    }
    expect(
      cityDiscoveryLinkSelected(
        source,
        { url, label: "February 28, 2040" },
        "2040",
      ),
    ).toBe(false);
    expect(
      cityDiscoveryLinkSelected(source, {
        url,
        label: "February 29, 2040 and 2039",
      }),
    ).toBe(false);
    expect(() =>
      cityDiscoveryScopeYear(source, url, { year: "2039" }),
    ).toThrow();
  });
}
for (const href of [
  "https://evil.example/council/2040/20400229-reg",
  "https://www.austintexas.gov.evil.example/council/2040/20400229-reg",
  "https://user@www.austintexas.gov/council/2040/20400229-reg",
  "https://www.austintexas.gov:444/council/2040/20400229-reg",
  "http://www.austintexas.gov/council/2040/20400229-reg",
  " /council/2040/20400229-reg",
  "/council/2040/../2040/20400229-reg",
  "/council/2040/%2e%2e/2040/20400229-reg",
  "/council/2040/20400229-reg?x=1",
  "/council/2040/20400229-reg#x",
  "/council/2040/20400229-reg\\\\",
  "/council/2040/20400229-other",
  "/council/2040/20400229-reg/extra",
])
  test(`reject navigation alias or hostile authority ${href}`, () => {
    expect(() => pageUrl(source, href, page)).toThrow();
  });
test("retained Council index admits its literal regular meeting link", () => {
  const href = "/council/2024/20241212-reg";
  const label = "December 12, 2024  Austin City Council Regular Meeting ";
  expect(
    pageLinks(source, page, `<main><a href="${href}">${label}</a></main>`),
  ).toEqual([{ href, label, url: "https://www.austintexas.gov" + href }]);
});
