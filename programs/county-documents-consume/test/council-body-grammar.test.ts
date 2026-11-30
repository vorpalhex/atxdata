import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { discover } from "../src/adapters";
import { inspectPdf, requireTextIdentity } from "../src/pdf";
import { cityPdf } from "./austin-fixtures";
const page = "https://www.austintexas.gov/council/2024/20240814-reg";
const url = "https://services.austintexas.gov/edims/document.cfm?id=436739";
const row = discover(
  "austin-council-archives",
  page,
  `<main><h1>August 14, 2024 Austin City Council</h1><h4>Approved Meeting Minutes</h4><a href="${url}">Minutes</a></main>`,
  8,
)[0]!;
async function extracted(text: string) {
  const root = await mkdtemp(join(process.env.TMPDIR!, "council-body-"));
  const path = join(root, "control.pdf");
  await writeFile(path, cityPdf(text));
  return (await inspectPdf(path)).text;
}
const retained = process.env.COUNCIL_MINUTES_PDF;
test.skipIf(!retained)(
  "actual retained Council PDF public identity",
  async () => {
    const parsed = await inspectPdf(retained!);
    expect(() => requireTextIdentity(parsed.text, row)).not.toThrow();
    expect(() => requireTextIdentity(parsed.text, row, 1)).toThrow();
  },
);
test("Council full-month date admits comma without following space through real PDF extraction", async () => {
  const text = await extracted(
    "City of Austin City Council Minutes August 14,2024",
  );
  expect(() => requireTextIdentity(text, row)).not.toThrow();
  expect(() => requireTextIdentity(text, row, 1)).toThrow();
});
test("real extracted PDF controls reject wrong publisher/date/role and prose-prefix anchors", async () => {
  for (const title of [
    "Dallas City Council Minutes August 14,2024",
    "Austin City Council Minutes August 15,2024",
    "Austin City Council Agenda August 14,2024",
    "Report about Austin City Council Minutes August 14,2024",
    "Austin City Council Report August 14,2024 Minutes",
    "Austin City Council Minutes February 30,2024",
    "Austin City Council Minutes August 142024",
  ]) {
    const text = await extracted(title);
    expect(() => requireTextIdentity(text, row)).toThrow(
      /City publication PDF body identity/,
    );
  }
  for (const title of [
    "Austin City Council Minutes August 14,2024",
    "Austin City Council Minutes August 14, 2024",
    "City of Austin City Council Minutes August 14, 2024",
  ]) {
    const text = await extracted(title);
    expect(() => requireTextIdentity(text, row)).not.toThrow();
  }
});
