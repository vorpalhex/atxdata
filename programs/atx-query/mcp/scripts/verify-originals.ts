import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { parseArgs } from "node:util";
import { originalOutput } from "../src/original";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
async function digest(stream: ReadableStream<Uint8Array>) {
  const hash = new Bun.CryptoHasher("sha256");
  let length = 0;
  for await (const bytes of stream) {
    hash.update(bytes);
    length += bytes.byteLength;
  }
  return { sha256: hash.digest("hex"), byte_length: length };
}
async function download(
  result: ReturnType<typeof originalOutput.parse>,
  origin: string,
) {
  const url = new URL(result.download_url);
  check(url.origin === origin, "Unexpected download origin");
  check(url.searchParams.get("versionId"), "Missing version pin");
  const response = await fetch(url, { redirect: "error" });
  check(response.ok, "Download rejected");
  check(
    response.headers.get("content-disposition") ===
      `attachment; filename="${result.filename}"`,
    "Attachment mismatch",
  );
  check(
    !response.headers.has("content-encoding"),
    "Unexpected ContentEncoding",
  );
  check(
    response.headers.get("content-type") === result.media_type,
    "Media type mismatch",
  );
  const actual = await digest(response.body!);
  check(actual.sha256 === result.sha256, "Download SHA256 mismatch");
  check(actual.byte_length === result.byte_length, "Download length mismatch");
  return actual;
}
async function verifyRecord(
  client: Client,
  row: Record<string, string>,
  origin: string,
) {
  const local = await digest(Bun.file(row.path!).stream());
  check(local.sha256 === row.sha256, "Manifest/local source mismatch");
  const response = await client.callTool({
    name: "get_original_document",
    arguments: { document_id: row.document_id, corpus: row.corpus },
  });
  check(!response.isError, "Original tool failed");
  const result = originalOutput.parse(response.structuredContent);
  check(result.document_id === row.document_id, "Document ID mismatch");
  const actual = await download(result, origin);
  check(
    actual.byte_length === local.byte_length,
    "Source/download length mismatch",
  );
  return {
    document_id: result.document_id,
    ...actual,
    filename: result.filename,
  };
}
export async function verifyOriginals(
  records: Record<string, string>[],
  mcpUrl: string,
  s3Origin: string,
) {
  const client = new Client({ name: "local-original-verifier", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
    const receipts = [];
    for (const row of records)
      receipts.push(await verifyRecord(client, row, s3Origin));
    return { verified: receipts };
  } finally {
    await client.close();
  }
}
export async function main(args?: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      manifest: { type: "string" },
      "mcp-url": { type: "string" },
      "s3-origin": { type: "string" },
    },
    strict: true,
  });
  check(values.manifest, "--manifest required");
  check(values["mcp-url"], "--mcp-url required");
  check(values["s3-origin"], "--s3-origin required");
  const manifest = await Bun.file(values.manifest).json();
  check(manifest.version === 1, "Manifest version must be 1");
  const receipt = await verifyOriginals(
    manifest.records,
    values["mcp-url"],
    values["s3-origin"],
  );
  console.log(JSON.stringify(receipt, null, 2));
}
if (import.meta.main) await main();
