import { z } from "zod";
const required = z.string().min(1).max(2048);
function number(raw: string | undefined, fallback: number, max: number) {
  const text = raw ?? String(fallback);
  if (!/^\d+$/.test(text)) throw new Error("Invalid originals configuration");
  return z.number().int().min(1).max(max).parse(Number(text));
}
function endpointShape(url: URL) {
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new Error("Invalid originals configuration");
}
function endpoint(raw: string, insecure: boolean) {
  const url = new URL(raw);
  endpointShape(url);
  if (url.protocol === "https:") return url.origin;
  if (
    insecure &&
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  )
    return url.origin;
  throw new Error("Invalid originals configuration");
}
export function originalsConfig(env: Record<string, string | undefined>) {
  if (
    env.MCP_ORIGINALS_ENABLED === undefined ||
    env.MCP_ORIGINALS_ENABLED === "0"
  )
    return undefined;
  try {
    if (env.MCP_ORIGINALS_ENABLED !== "1") throw new Error();
    return {
      catalog: required.parse(env.MCP_ORIGINALS_CATALOG),
      endpoint: endpoint(
        required.parse(env.MCP_ORIGINALS_ENDPOINT),
        env.MCP_ORIGINALS_ALLOW_INSECURE_TEST === "1",
      ),
      region: z
        .string()
        .regex(/^[a-z0-9-]{1,64}$/)
        .parse(env.MCP_ORIGINALS_REGION),
      bucket: z
        .string()
        .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
        .parse(env.MCP_ORIGINALS_BUCKET),
      accessKeyId: required.parse(env.MCP_ORIGINALS_ACCESS_KEY_ID),
      secretAccessKey: required.parse(env.MCP_ORIGINALS_SECRET_ACCESS_KEY),
      forcePathStyle: env.MCP_ORIGINALS_PATH_STYLE === "1",
      ttlSeconds: number(env.MCP_ORIGINALS_TTL_SECONDS, 900, 3600),
      sessionLimit: number(env.MCP_ORIGINALS_SESSION_LIMIT, 20, 10_000),
      globalLimit: number(env.MCP_ORIGINALS_GLOBAL_LIMIT, 80, 20_000),
    };
  } catch {
    throw new Error("Invalid originals configuration");
  }
}
export type OriginalsConfig = NonNullable<ReturnType<typeof originalsConfig>>;
