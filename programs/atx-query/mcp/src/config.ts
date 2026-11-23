import { originalsConfig } from "./original-config";
type Environment = Record<string, string | undefined>;
function integer(
  env: Environment,
  name: string,
  fallback: number,
  min: number,
  max: number,
) {
  const raw = env[name],
    n = raw === undefined ? fallback : Number(raw);
  if (raw !== undefined && !/^\d+$/.test(raw))
    throw new Error(`Invalid ${name}`);
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw new Error(`Invalid ${name}`);
  return n;
}
function identifier(value: string | undefined): value is string {
  return !!value && /^[a-z][a-z0-9_]{0,31}$/.test(value);
}
function publicAliases(raw: string) {
  const aliases: Record<string, string> = {};
  for (const item of raw.split(",")) {
    const [name, alias, ...extra] = item.split("=");
    if (!identifier(name) || !identifier(alias) || extra.length)
      throw new Error("Explicit MCP_PUBLIC_ALIASES=name=alias required");
    if (alias.startsWith("atxq_") || Object.hasOwn(aliases, name))
      throw new Error("Explicit MCP_PUBLIC_ALIASES=name=alias required");
    aliases[name] = alias;
  }
  if (Object.keys(aliases).length > 16)
    throw new Error("Too many public aliases");
  return aliases;
}
function httpProtocol(url: URL) {
  return ["http:", "https:"].includes(url.protocol);
}
function backendOrigin(raw: string) {
  const url = new URL(raw);
  if (!httpProtocol(url) || url.username || url.password)
    throw new Error("Invalid MANTICORE_URL origin");
  if (url.pathname !== "/" || url.search || url.hash)
    throw new Error("Invalid MANTICORE_URL origin");
  return url.origin;
}
function startupHold(env: Environment) {
  const hold = integer(env, "MCP_STARTUP_HOLD_MS", 60_000, 0, 600_000);
  if (hold < 60_000 && env.MCP_TEST_ALLOW_SHORT_HOLD !== "1")
    throw new Error("Short startup hold requires explicit test override");
  return hold;
}
function validatedList(values: string[], pattern: RegExp, message: string) {
  if (values.length > 32 || values.some((value) => !pattern.test(value)))
    throw new Error(message);
  return values;
}
function allowedHosts(raw: string) {
  return validatedList(
    raw.split(","),
    /^(?:[a-z0-9][a-z0-9.-]{0,252}|\[[a-f0-9:]+\])$/,
    "Invalid allowed hosts",
  );
}
function allowedOrigins(raw: string) {
  const origins = raw.split(",").filter(Boolean);
  if (origins.length > 32) throw new Error("Too many origins");
  for (const o of origins)
    if (!httpProtocol(new URL(o)) || new URL(o).origin !== o)
      throw new Error("Invalid allowed origin");
  return origins;
}
function publicKinds(raw: string) {
  return validatedList(
    raw.split(",").filter(Boolean),
    /^[a-z][a-z0-9_-]{0,63}$/,
    "Invalid public kinds",
  );
}
function bindHost(raw: string) {
  if (!/^[a-zA-Z0-9.:_-]{1,253}$/.test(raw))
    throw new Error("Invalid MCP_HOST");
  return raw;
}
export function config(env: Environment = process.env) {
  const aliases = publicAliases(env.MCP_PUBLIC_ALIASES ?? "");
  const backendUrl = backendOrigin(
    env.MANTICORE_URL ?? "http://manticore:9308",
  );
  const startupHoldMs = startupHold(env);
  const hosts = allowedHosts(env.MCP_ALLOWED_HOSTS ?? "localhost,127.0.0.1");
  const origins = allowedOrigins(env.MCP_ALLOWED_ORIGINS ?? "");
  const kinds = publicKinds(
    env.MCP_PUBLIC_KINDS ?? "agenda,minutes,backup,transcript",
  );
  const bind = bindHost(env.MCP_HOST ?? "127.0.0.1");
  return {
    originals: originalsConfig(env),
    aliases,
    backendUrl,
    hosts,
    origins,
    port: integer(env, "MCP_PORT", 3000, 0, 65535),
    bind,
    sessionLimit: integer(env, "MCP_SESSION_RATE_LIMIT", 200, 1, 10_000),
    globalLimit: integer(env, "MCP_GLOBAL_RATE_LIMIT", 800, 1, 20_000),
    startupHoldMs,
    ttlMs: integer(env, "MCP_SESSION_TTL_MS", 3_600_000, 60_000, 86_400_000),
    issueLimit: integer(env, "MCP_ISSUE_LIMIT", 120, 1, 1000),
    maxSessions: integer(env, "MCP_MAX_SESSIONS", 4096, 1, 10_000),
    timeoutMs: integer(env, "MCP_TIMEOUT_MS", 5000, 10, 30_000),
    cheapLimit: integer(env, "MCP_HTTP_LIMIT", 6000, 10, 50_000),
    kinds,
  };
}
export type Config = ReturnType<typeof config>;
