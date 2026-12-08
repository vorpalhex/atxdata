import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { discover, select } from "../src/adapters";
import { Engine } from "../src/engine";
import { requireCityBody } from "../src/city-publications";
const source = "austin-council-archives";
const page = "https://www.austintexas.gov/council/2024/20240814-reg";
const url = "https://services.austintexas.gov/edims/document.cfm?id=436739";
const fixture = process.env.COUNCIL_MINUTES_RETAINED_HTML;
const contextHtml = (
  heading = "August 14, 2024 Austin City Council",
  label = "Minutes",
  section = "Approved Meeting Minutes",
) =>
  `<main><h1>${heading}</h1><h4>${section}</h4><a href="${url}">${label}</a></main>`;
test("metadata8 requires agreeing publisher heading, route, date/year and minutes context", () => {
  expect(discover(source, page, contextHtml(), 8)[0]?.date).toBe("2024-08-14");
  for (const html of [
    contextHtml("August 15, 2024 Austin City Council"),
    contextHtml("August 14, 2023 Austin City Council"),
    contextHtml("August 14, 2024 Other Council"),
    contextHtml("Austin City Council"),
    contextHtml(undefined, "Minutes August 15, 2024"),
    contextHtml(undefined, "Minutes 2023"),
    contextHtml(undefined, "Minutes", "Draft Minutes"),
    contextHtml("August 14, 2024 Austin City Council August 15, 2024"),
  ])
    expect(discover(source, page, html, 8)).toHaveLength(0);
  for (const route of [
    page.replace("20240814", "20240815"),
    page.replace("/2024/", "/2023/"),
    page.replace("20240814", "20240230"),
    page.replace("www.austintexas.gov", "evil.example"),
  ]) {
    try {
      expect(discover(source, route, contextHtml(), 8)).toHaveLength(0);
    } catch (e) {
      expect(String(e)).toMatch(
        /discovery|unapproved|unsupported|official HTTPS/,
      );
    }
  }
});
test("metadata6 and metadata7 keep label-only interpretation unchanged", () => {
  for (const schema of [6, 7]) {
    const row = discover(source, page, contextHtml(), schema)[0]!;
    expect(row.date).toBeNull();
    expect(row.cityIdentity?.dateOrigin).toBeNull();
    expect(select([row], { limit: 1, date: "2024-08-14" })).toHaveLength(0);
    expect(
      discover(
        source,
        page,
        contextHtml(undefined, "Minutes August 14, 2024"),
        schema,
      )[0]?.date,
    ).toBe("2024-08-14");
  }
});
test.skipIf(!fixture)(
  "retained Minutes label gets source-context date through Engine, not caller selection",
  async () => {
    const html = await Bun.file(fixture!).text();
    const engine = await Engine.open(
      await mkdtemp(join(process.env.TMPDIR!, "minutes-date-")),
    );
    try {
      await engine.importPage(
        source,
        "https://www.austintexas.gov/council/archive/city_council_meeting_archives",
        '<main><a href="/council/2024/2024_master_index">2024</a></main>',
        "fixture",
      );
      await engine.importPage(
        source,
        "https://www.austintexas.gov/council/2024/2024_master_index",
        '<main><a href="/council/2024/20240814-reg">August 14, 2024 Austin City Council</a></main>',
        "fixture",
      );
      await engine.importPage(
        source,
        page,
        html,
        "retained-fixture",
        null,
        undefined,
        true,
      );
      const row = engine.list(source, { limit: 1, url })[0]!;
      expect(row.label).toBe("Minutes");
      expect(row.date).toBe("2024-08-14");
      expect(
        engine.list(source, {
          limit: 1,
          url,
          date: "2024-08-14",
          role: "minutes",
        }),
      ).toHaveLength(1);
      expect(
        engine.list(source, { limit: 1, url, date: "2024-08-15" }),
      ).toHaveLength(0);
      expect(row.href).toBe(url);
      requireCityBody(
        "City of Austin City Council Minutes August 14, 2024",
        row,
      );
      for (const text of [
        "Travis County City Council Minutes August 14, 2024",
        "City of Austin City Council Agenda August 14, 2024",
        "City of Austin City Council Minutes August 15, 2024",
      ])
        expect(() => requireCityBody(text, row)).toThrow();
      await engine.preflight();
    } finally {
      await engine.close();
    }
  },
);
