import { config } from "../src/config";
import { importCaptureProjections } from "../src/capture-import";

// Explicit operator action only. Uses the same configured catalog and corpus
// labels as MCP; no source bytes, uploads, network calls or credentials output.
try {
  const [corpus, mapping, ...extra] = process.argv.slice(2);
  const c = config(process.env);
  if (
    !corpus ||
    !mapping ||
    extra.length ||
    !c.originals ||
    !Object.hasOwn(c.aliases, corpus)
  )
    throw new Error();
  const records = await importCaptureProjections(c.originals, corpus, mapping);
  console.log(JSON.stringify({ status: "imported", records }));
} catch {
  console.error(JSON.stringify({ code: "capture_import_failed" }));
  process.exitCode = 1;
}
