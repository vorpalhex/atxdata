import { Admission, SearchError } from "./admission";
import { boundedJson, buildQuery, inputSchema, project } from "./search";
import type { Config } from "./config";
import { SchemaCheck } from "./schema";
import { documentInput, buildDocumentQuery, projectDocument } from "./document";
import type { z } from "zod";
export class SearchService {
  readonly admission: Admission;
  private shutdown = new AbortController();
  private readyPromise?: Promise<boolean>;
  private readyUntil = 0;
  private readyValue = false;
  private failures = 0;
  private validationFailures = 0;
  private completed = 0;
  private latencyMs = 0;
  private modes = { keyword: 0, semantic: 0 };
  constructor(
    private c: Config,
    private clock = () => performance.now(),
  ) {
    this.admission = new Admission(c, clock);
  }
  private validate<T>(schema: z.ZodType<T>, raw: unknown): T {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      this.validationFailures++;
      throw new SearchError("invalid_input");
    }
    return parsed.data;
  }
  async search(raw: unknown, id: string, signal: AbortSignal) {
    const q = this.validate(inputSchema, raw);
    const body = buildQuery(q, this.c.aliases, this.c.kinds);
    return this.execute(
      body,
      id,
      signal,
      (raw) => project(raw, q.mode, q.limit),
      () => this.modes[q.mode]++,
    );
  }
  async readDocument(raw: unknown, id: string, signal: AbortSignal) {
    const q = this.validate(documentInput, raw);
    const body = buildDocumentQuery(q, this.c.aliases);
    return this.execute(body, id, signal, (raw) => projectDocument(raw, q));
  }
  private async execute<T>(
    body: unknown,
    id: string,
    signal: AbortSignal,
    projectResult: (raw: unknown) => T,
    admitted = () => {},
  ) {
    if (signal.aborted || this.shutdown.signal.aborted)
      throw new SearchError("cancelled");
    const release = this.admission.enter(id),
      start = this.clock();
    admitted();
    const deadline = AbortSignal.timeout(this.c.timeoutMs);
    try {
      const response = await fetch(this.c.backendUrl + "/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.any([signal, deadline, this.shutdown.signal]),
      });
      const result = projectResult(await boundedJson(response));
      if (Buffer.byteLength(JSON.stringify(result)) > 131_072)
        throw new SearchError("output_size");
      return result;
    } catch (e) {
      this.failures++;
      throw this.searchFailure(e, deadline, signal);
    } finally {
      this.completed++;
      this.latencyMs += this.clock() - start;
      release();
    }
  }
  private searchFailure(
    error: unknown,
    deadline: AbortSignal,
    signal: AbortSignal,
  ) {
    if (deadline.aborted) return new SearchError("upstream_timeout");
    if (signal.aborted || this.shutdown.signal.aborted)
      return new SearchError("cancelled");
    return error instanceof SearchError
      ? error
      : new SearchError("upstream_failure");
  }
  ready(): Promise<boolean> {
    if (this.shutdown.signal.aborted || this.admission.holding())
      return Promise.resolve(false);
    if (this.readyPromise) return this.readyPromise;
    if (this.clock() < this.readyUntil) return Promise.resolve(this.readyValue);
    this.readyPromise = new SchemaCheck(this.c, this.shutdown.signal)
      .ready()
      .catch(() => false)
      .then((value) => {
        this.readyValue = value;
        this.readyUntil = this.clock() + 5000;
        this.readyPromise = undefined;
        return value;
      });
    return this.readyPromise;
  }
  stats() {
    return {
      ...this.admission.stats(),
      modes: { ...this.modes },
      upstreamFailures: this.failures,
      validationFailures: this.validationFailures,
      completed: this.completed,
      latencyMs: this.latencyMs,
    };
  }
  close() {
    this.shutdown.abort();
  }
}
