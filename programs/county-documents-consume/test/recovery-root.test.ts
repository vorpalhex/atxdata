import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";

const hash = "17d0c295314fa75ce59e5548addcd6ddef2bbd012fb68f5bbe1f7c19cc5b19d6";
async function invoke(root: string, approved?: string) {
  const env = { ...process.env };
  delete env.ATX_COUNCIL_RECOVERY_ROOT;
  if (approved !== undefined) env.ATX_COUNCIL_RECOVERY_ROOT = approved;
  const child = Bun.spawn(
    [process.execPath, "src/recover-council-minutes.ts", root],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  const stderr = await new Response(child.stderr).text();
  return { exit: await child.exited, stderr };
}

test("an explicitly approved canonical root reaches captured-byte validation", async () => {
  const root = await mkdtemp(join(process.env.TMPDIR!, "recovery-root-"));
  await writeFile(join(root, hash + ".candidate"), "not the captured PDF");
  const result = await invoke(root, root);
  expect(result.exit).not.toBe(0);
  expect(result.stderr).toContain("captured original mismatch");
});

test("recovery refuses missing or different operator root approval", async () => {
  const root = await mkdtemp(join(process.env.TMPDIR!, "recovery-root-"));
  for (const approved of [undefined, root + "-different"]) {
    const result = await invoke(root, approved);
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain("root outside");
  }
});
