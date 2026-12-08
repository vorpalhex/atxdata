import { hostHeaderValidationResponse } from "@modelcontextprotocol/server";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Config } from "./config";
import { SearchError } from "./admission";
import { Sessions } from "./sessions";
import { SearchService } from "./service";
import { McpSession } from "./mcp-session";
import { OriginalService } from "./original-service";
function requestError(error: unknown) {
  if (error instanceof SearchError)
    return Response.json(
      { code: error.code, retry_after_ms: error.retryAfterMs },
      {
        status: 429,
        headers: {
          "Retry-After": String(
            Math.max(1, Math.ceil(error.retryAfterMs / 1000)),
          ),
        },
      },
    );
  return Response.json({ code: "request_failed" }, { status: 400 });
}
class Application {
  private service: SearchService;
  private originals?: OriginalService;
  private context = new AsyncLocalStorage<AbortSignal>();
  private cleanup = new Set<Promise<void>>();
  private sessions: Sessions<McpSession>;
  private timer: ReturnType<typeof setInterval>;
  private closed = false;
  private requests: number[] = [];
  private inflight = 0;
  constructor(
    private c: Config,
    private clock: () => number,
  ) {
    this.service = new SearchService(c, clock);
    if (c.originals) this.originals = new OriginalService(c, clock);
    this.sessions = new Sessions(c, (entry) => this.dispose(entry), clock);
    this.timer = setInterval(() => this.sessions.sweep(), 1000);
    this.timer.unref();
  }
  private dispose(entry: McpSession) {
    const pending = entry.close();
    this.cleanup.add(pending);
    void pending.finally(() => this.cleanup.delete(pending));
  }
  private reserve() {
    const entry = new McpSession(
      this.c,
      this.service,
      this.context,
      {
        delete: (id) => this.sessions.delete(id),
        current: (id) => this.sessions.get(id),
        closed: () => this.closed,
      },
      this.originals,
    );
    // Reserve synchronously, including pending handshakes, before connect/body reads.
    entry.id = this.sessions.reserve(entry);
    return entry;
  }
  private mcp(request: Request): Promise<Response> | Response {
    const supplied = request.headers.get("Mcp-Session-Id");
    const entry = supplied ? this.sessions.get(supplied) : undefined;
    if (supplied && !entry)
      return Response.json({ code: "session_not_found" }, { status: 404 });
    // No notifications/subscriptions: never allocate an unbounded standalone SSE.
    if (request.method === "GET")
      return new Response(null, {
        status: 405,
        headers: { Allow: "POST, DELETE" },
      });
    if (!entry && request.method !== "POST")
      return Response.json({ code: "missing_session" }, { status: 400 });
    return (entry ?? this.reserve()).request(request, !entry);
  }
  private guard(request: Request) {
    const host = hostHeaderValidationResponse(request, this.c.hosts);
    if (host) return host;
    const origin = request.headers.get("Origin");
    if (origin !== null && !this.c.origins.includes(origin))
      return Response.json({ code: "invalid_origin" }, { status: 403 });
    if (this.closed)
      return Response.json({ code: "shutdown" }, { status: 503 });
    return this.httpAdmission();
  }
  private httpAdmission() {
    const now = this.clock();
    this.requests = this.requests.filter((t) => t > now - 60_000);
    if (this.requests.length >= this.c.cheapLimit)
      return Response.json(
        { code: "http_rate" },
        { status: 429, headers: { "Retry-After": "60" } },
      );
    this.requests.push(now);
    if (this.inflight >= 32)
      return Response.json({ code: "http_busy" }, { status: 503 });
  }
  private async route(request: Request) {
    const path = new URL(request.url).pathname;
    if (path === "/healthz" && request.method === "GET")
      return Response.json({ status: "ok" });
    if (path === "/readyz" && request.method === "GET") {
      const ready = await this.service.ready();
      return Response.json(
        { status: ready ? "ready" : "not_ready" },
        { status: ready ? 200 : 503 },
      );
    }
    if (path === "/mcp") return this.mcp(request);
    return Response.json({ code: "not_found" }, { status: 404 });
  }
  async fetch(request: Request): Promise<Response> {
    const denied = this.guard(request);
    if (denied) return denied;
    this.inflight++;
    try {
      return await this.route(request);
    } catch (e) {
      return requestError(e);
    } finally {
      this.inflight--;
    }
  }
  stats() {
    return {
      ...this.service.stats(),
      ...(this.originals
        ? { originals: this.originals.admission.stats() }
        : {}),
    };
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.service.close();
    this.originals?.close();
    this.sessions.close();
    await Promise.all([...this.cleanup]);
  }
}
export function createApp(c: Config, clock = () => performance.now()) {
  const app = new Application(c, clock);
  return {
    fetch: (request: Request) => app.fetch(request),
    stats: () => app.stats(),
    close: () => app.close(),
  };
}
