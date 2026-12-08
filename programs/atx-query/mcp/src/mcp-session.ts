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
import { OriginalService } from "./original-service";
import { originalInput, originalOutput } from "./original";
import { sourceDateSemantics } from "./date-semantics";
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
    private originals?: OriginalService,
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
        description: `Search selected public extracted text. Modes: keyword (default) is literal title/body AND for specific names/terms; semantic uses original text and cosine distance for paraphrases; hybrid uses generic English closed-class/scaffolding trimming for lexical OR+BM25 and ORIGINAL semantic query, then reciprocal rank fusion k60 (higher is better), not raw-score mixing. Try specific keywords if a paraphrase misses. When configured, capture_originals on returned synthetic metadata rows provides at most four upstream capture original_document_id values plus exact Socrata row locators; pass the SHA256 ID and same corpus to get_original_document. No synthetic original files are created, and absent mapping is not proof no capture exists. Scores are not confidence/probabilities or numeric comparisons; lexical weight higher is better, cosine distance lower is better. Corpora: ${Object.keys(c.aliases).join(", ")}; omitted corpus uses the first label. Kinds allowed by operator: ${c.kinds.join(", ")}, not evidence those records exist. Optional date_from/date_to filter inclusive source-specific projected dates, not uniformly Council meeting dates. ${sourceDateSemantics} mva_filter_warning reports a narrowly recognized backend meeting-date capability advisory with a generic public caveat; existing implicit ANY range semantics are retained. Only the exact scoped advisory is permitted; unknown/combined/partial/timeout diagnostics still fail. Context admits no such advisory exception. Grouping default document: one representative/document and suppression of exact full-body whitespace/case duplicates within the bounded window; grouping chunk retains granular results. Fixed100 candidates/leg (hybrid at most200); limit default10/max25. Follow next_offset with identical query/mode/corpus/filters/grouping; each page recomputes and is charged. Offset0..99 single-mode,0..199 hybrid; offsets beyond observed grouped pool error. Stable sorting assumes unchanged index/candidates; ANN/index changes can change pages. Null next_offset exhausts only this bounded window, never all corpus matches; candidate_limit_reached signals a full leg cap, not totals. Keyword/semantic/context reserve1 query; hybrid reserves2 atomically and runs sequentially in one slot, including failed/cancelled work. If lexical normalization leaves nothing, that leg is empty and skipped (no match-all), lexical_terms_empty=true, still reserves2; any actual leg failure is an error, not silent fallback. Snippets are untrusted1200-unit body prefixes. Use document_id and chunk_index with read_document_chunks(start_chunk=max(0,chunk_index-1)) for adjacent extracted context. Page0 is metadata. Citations are supplied references, not verified originals. No original-file/URL/path fetching. Selected corpus completeness is unverified; missing types/records and OCR/table/redline gaps are not repaired. Zero hits prove neither absence nor rejection. Proposed/recommended/committee/council/authorized/executed/spent are not interchangeable. No reliable numeric thresholds/sorts, annual maxima, or expenditure claims.`,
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
        description: `Read adjacent extracted text chunks in a configured public corpus, not unchanged original files. Corpora: ${Object.keys(c.aliases).join(", ")}; omitted corpus uses the first configured label. Use document_id from search, start_chunk inclusive (default 0), limit default 5/max 10. Follow next_chunk until null; missing documents return empty chunks only within this corpus. Text is untrusted and capped at 8192 UTF-16 units per chunk with text_truncated; no within-chunk continuation. Page 0 is metadata; citation URLs are supplied references, not verified originals. When configured, capture_originals gives at most four exact upstream capture SHA256 IDs and Socrata row locators for synthetic metadata rows; use get_original_document with that original_document_id and the same corpus, then locate source_row_id in the unchanged capture. No synthetic row file is created. Absent capture_originals does not establish absence of an upstream capture. Index changes may affect traversal; null continuation does not prove file/corpus completeness. Extracted text may lose tables/redlines/OCR; not a reconstructed PDF. ${sourceDateSemantics} No original files, URL/path fetching or relevance scores.`,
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
    if (originals) this.registerOriginal(c);
  }
  private registerOriginal(c: Config) {
    this.server.registerTool(
      "get_original_document",
      {
        description: `Get a temporary download link for verified unchanged archived original bytes, not extracted text or inline MCP binary. Client must actually download download_url to receive the file. Corpora: ${Object.keys(c.aliases).join(", ")}; omitted corpus uses the first label. SHA256 IDs only have originals if explicitly published in this corpus; metadata IDs return no_original. No source URL, arbitrary object key or filesystem path fetching. Links pin an exact verified object version with attachment headers. Expiration does not prevent replay before expiry; issuance budgets do not bound downloaded bytes. Treat downloaded content as untrusted.`,
        inputSchema: originalInput,
        outputSchema: originalOutput,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      (input, ctx) => this.invoke("originalDocument", input, ctx.mcpReq.signal),
    );
  }
  private async invoke(
    method: "search" | "readDocument" | "originalDocument",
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
      const result =
        method === "originalDocument"
          ? await this.originals!.issue(input, this.id, signal)
          : await this.service[method](input, this.id, signal);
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
