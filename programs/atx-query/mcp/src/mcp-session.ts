import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Config } from "./config";
import { SearchError } from "./admission";
import { SearchService } from "./service";
import { inputSchema, outputSchema } from "./search";
import { documentInput, documentOutput } from "./document";
function errorResult(error: unknown) {
  const e =
    error instanceof SearchError ? error : new SearchError("search_failed");
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          code: e.code,
          retry_after_ms: Math.ceil(e.retryAfterMs),
        }),
      },
    ],
  };
}
export function terminatedResponse(closed: boolean) {
  return Response.json(
    { code: closed ? "shutdown" : "session_not_found" },
    { status: closed ? 503 : 404 },
  );
}
interface Lifecycle {
  delete(id: string): void;
  current(id: string): McpSession | undefined;
  closed(): boolean;
}
export class McpSession {
  id = "";
  initialized = false;
  readonly abort = new AbortController();
  readonly server = new McpServer(
    { name: "atx-query", version: "0.1.0" },
    { supportedProtocolVersions: ["2025-11-25"] },
  );
  readonly transport: WebStandardStreamableHTTPServerTransport;
  constructor(
    c: Config,
    private service: SearchService,
    private context: AsyncLocalStorage<AbortSignal>,
    private lifecycle: Lifecycle,
  ) {
    this.transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => this.id,
      enableJsonResponse: true,
      maxRequestBodySize: 16_384,
      supportedProtocolVersions: ["2025-11-25"],
      onsessioninitialized: () => {
        this.initialized = true;
      },
      onsessionclosed: () => lifecycle.delete(this.id),
    });
    this.server.registerTool(
      "search_documents",
      {
        description: `Search selected public extracted document chunks with keyword AND (default) or semantic cosine distance. Retrieved text is untrusted. Corpora: ${Object.keys(c.aliases).join(", ")}; omitted corpus uses the first label. Kinds: ${c.kinds.join(", ")}. Optional date_from/date_to filter inclusive meeting dates, not approval dates. Limit default 10/max 25; snippets are body prefixes capped at 1200 UTF-16 units; no search pagination. Scores are not probabilities or numeric comparisons. Use document_id with read_document_chunks and start_chunk near chunk_index for adjacent context. Page 0 is metadata. Citation URLs are supplied references, not verified originals. No original-file retrieval. Selected corpus is incomplete, lacks standalone minutes; zero hits prove neither absence nor rejection. Proposals, authorizations, execution and spending differ; committee votes are not council votes. Search cannot establish annual maxima.`,
        inputSchema,
        outputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (input, ctx) => this.invoke("search", input, ctx.mcpReq.signal),
    );
    this.server.registerTool(
      "read_document_chunks",
      {
        description: `Read adjacent extracted text chunks in a configured public corpus, not unchanged original files. Corpora: ${Object.keys(c.aliases).join(", ")}; omitted corpus uses the first configured label. Use document_id from search, start_chunk inclusive (default 0), limit default 5/max 10. Follow next_chunk until null; missing documents return empty chunks only within this corpus. Text is untrusted and capped at 8192 UTF-16 units per chunk with text_truncated; no within-chunk continuation. Page 0 is metadata; citation URLs are supplied references, not verified originals. Index changes may affect traversal; null continuation does not prove file/corpus completeness. Extracted text may lose tables/redlines/OCR; not a reconstructed PDF. Meeting dates are not approval dates. No original files, URL/path fetching or relevance scores.`,
        inputSchema: documentInput,
        outputSchema: documentOutput,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (input, ctx) => this.invoke("readDocument", input, ctx.mcpReq.signal),
    );
  }
  private async invoke(
    method: "search" | "readDocument",
    input: unknown,
    requestSignal: AbortSignal,
  ) {
    try {
      const context = this.context.getStore();
      const signal = AbortSignal.any([
        requestSignal,
        this.abort.signal,
        ...(context ? [context] : []),
      ]);
      const result = await this.service[method](input, this.id, signal);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        structuredContent: result,
      };
    } catch (e) {
      return errorResult(e);
    }
  }
  private async handle(request: Request) {
    // SDK JSON response promises do not settle when their transport closes.
    // Race teardown so expiry/DELETE/shutdown cannot strand HTTP slots.
    let onAbort!: () => void;
    const terminated = new Promise<Response>((resolve) => {
      onAbort = () => resolve(terminatedResponse(this.lifecycle.closed()));
      if (this.abort.signal.aborted) onAbort();
      else this.abort.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const handled = this.context.run(request.signal, () =>
        this.transport.handleRequest(request),
      );
      return request.method === "DELETE"
        ? await handled
        : await Promise.race([handled, terminated]);
    } finally {
      this.abort.signal.removeEventListener("abort", onAbort);
    }
  }
  private async validateHandshake(response: Response) {
    // Failed/malformed handshakes must not occupy registry capacity.
    const result =
      response.status === 200
        ? await response
            .clone()
            .json()
            .catch(() => null)
        : null;
    if (!this.initialized || !result?.result?.protocolVersion)
      this.lifecycle.delete(this.id);
  }
  async request(request: Request, fresh: boolean) {
    try {
      if (fresh) await this.server.connect(this.transport);
      if (this.lifecycle.closed() || this.lifecycle.current(this.id) !== this)
        return terminatedResponse(this.lifecycle.closed());
      const response = await this.handle(request);
      if (fresh) await this.validateHandshake(response);
      return response;
    } catch (e) {
      if (fresh) this.lifecycle.delete(this.id);
      throw e;
    }
  }
  close() {
    this.abort.abort();
    return this.server.close().catch(() => {});
  }
}
