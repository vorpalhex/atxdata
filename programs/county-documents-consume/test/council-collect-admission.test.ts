import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Engine } from "../src/engine";

for (const source of [
  "austin-council-archives",
  "austin-election-publications",
] as const)
  for (const version of [6, 7, 8, 9])
    test(`native collect admits only supported ${source} metadata${version} before writer`, async () => {
      const root = await mkdtemp(
        join(process.env.TMPDIR!, "collect-admission-"),
      );
      const engine = await Engine.open(root);
      const council = source === "austin-council-archives";
      await engine.importPage(
        source,
        council
          ? "https://www.austintexas.gov/council/archive/city_council_meeting_archives"
          : "https://www.austintexas.gov/clerk/programs/elections",
        `<main><h1>City of Austin</h1><a href="https://services.austintexas.gov/edims/document.cfm?id=436739">${council ? "City Council Minutes" : "City of Austin Election Notice"} August 14, 2024</a></main>`,
        "authored-test",
      );
      engine.db.run("UPDATE snapshot_metadata SET adapter_schema=?", [version]);
      await engine.close();
      await writeFile(join(root, ".civicclerk.lock"), "sentinel");
      const result = Bun.spawnSync([
        process.execPath,
        join(import.meta.dir, "../src/cli.ts"),
        "collect",
        "--root",
        root,
        "--source",
        source,
        "--date",
        "2024-08-14",
        "--role",
        council ? "minutes" : "election-notice",
        "--url",
        "https://services.austintexas.gov/edims/document.cfm?id=436739",
        "--limit",
        "1",
        "--allow-network",
      ]);
      const err = result.stderr.toString();
      expect(result.exitCode).toBe(1);
      if (version === 6 || (council && [7, 8].includes(version))) {
        expect(err).not.toContain("City acquisition requires metadata6");
        expect(err).toMatch(/lock/i);
      } else expect(err).toContain("City acquisition requires metadata6");
    });
