import type { Config } from "./config";
import { boundedJson } from "./search";
type Row = Record<string, unknown>;
function describeRows(raw: unknown): Row[] | undefined {
  if (!Array.isArray(raw) || raw[0]?.error || !Array.isArray(raw[0]?.data))
    return undefined;
  return raw[0].data;
}
function validLocals(locals: unknown[]): locals is string[] {
  return (
    locals.length <= 4 &&
    locals.every(
      (name) => typeof name === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(name),
    )
  );
}
function searchable(schema: Row[]) {
  const fields = new Map(
    schema.map((row) => [String(row.Field), String(row.Type)]),
  );
  const required = {
    title: "text",
    body: "text",
    document_id: "string",
    source_url: "string",
    kind: "string",
    meeting_dates: "mva",
    page: "uint",
    chunk_index: "uint",
    embedding: "float_vector",
  };
  return Object.entries(required).every(([name, type]) =>
    fields.get(name)?.toLowerCase().includes(type),
  );
}
export class SchemaCheck {
  constructor(
    private c: Config,
    private shutdown: AbortSignal,
  ) {}
  private async describe(name: string) {
    // Only validated operator identifiers; no caller-supplied SQL surface.
    const response = await fetch(this.c.backendUrl + "/sql?mode=raw", {
      method: "POST",
      body: `DESCRIBE ${name}`,
      redirect: "error",
      signal: AbortSignal.any([
        AbortSignal.timeout(this.c.timeoutMs),
        this.shutdown,
      ]),
    });
    return describeRows(await boundedJson(response));
  }
  private async localSchemas(locals: unknown[]) {
    if (!validLocals(locals)) return [];
    const schemas: Row[][] = [];
    for (const name of locals) {
      const rows = await this.describe(name);
      if (!rows) return [];
      schemas.push(rows);
    }
    return schemas;
  }
  private async aliasReady(alias: string) {
    const rows = await this.describe(alias);
    if (!rows) return false;
    const locals = rows
      .filter((row) => row.Type === "local")
      .map((row) => row.Agent);
    const schemas = locals.length ? await this.localSchemas(locals) : [rows];
    return schemas.length > 0 && schemas.every(searchable);
  }
  async ready() {
    for (const alias of Object.values(this.c.aliases))
      if (!(await this.aliasReady(alias))) return false;
    return true;
  }
}
