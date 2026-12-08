import { Admission, SearchError } from "./admission";
import { projectCaptures } from "./capture-projection";
import {
  boundedJson,
  inputSchema,
  parseCandidates,
  projectSearch,
  type ParsedSearchLeg,
} from "./search";
import { buildSearchPlan } from "./search-plan";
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
  private modes = { keyword: 0, semantic: 0, hybrid: 0 };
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
    const plan = buildSearchPlan(q, this.c.aliases, this.c.kinds);
    return this.execute(
      id,
      signal,
      plan.cost,
      async (read) => {
        const legs: ParsedSearchLeg[] = [];
        for (const leg of plan.legs)
          legs.push(
            leg.body
              ? parseCandidates(
                  await read(leg.body, 2_097_152),
                  leg.mode,
                  leg.body,
                )
              : { candidates: [], mva_filter_warning: false },
          );
        const result = projectSearch(legs, q, plan.lexical_terms_empty);
        return {
          ...result,
          results: projectCaptures(
            result.results,
            this.c.originals,
            q.corpus ?? Object.keys(this.c.aliases)[0]!,
          ),
        };
      },
      () => this.modes[q.mode]++,
    );
  }
  async readDocument(raw: unknown, id: string, signal: AbortSignal) {
    const q = this.validate(documentInput, raw);
    const body = buildDocumentQuery(q, this.c.aliases);
    return this.execute(id, signal, 1, async (read) => {
      const result = projectDocument(await read(body), q);
      return {
        ...result,
        chunks: projectCaptures(
          result.chunks,
          this.c.originals,
          q.corpus ?? Object.keys(this.c.aliases)[0]!,
        ),
      };
    });
  }
  private async readBackend(
    body: unknown,
    signal: AbortSignal,
    maxBytes = 262_144,
  ) {
    signal.throwIfAborted();
    const response = await fetch(this.c.backendUrl + "/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
    const result = await boundedJson(response, maxBytes);
    signal.throwIfAborted();
    return result;
  }
  private async execute<T>(
    id: string,
    signal: AbortSignal,
    cost: number,
    work: (
      read: (body: unknown, maxBytes?: number) => Promise<unknown>,
    ) => Promise<T>,
    admitted = () => {},
  ) {
    if (signal.aborted || this.shutdown.signal.aborted)
      throw new SearchError("cancelled");
    const release = this.admission.enter(id, cost),
      start = this.clock();
    admitted();
    const deadline = AbortSignal.timeout(this.c.timeoutMs);
    try {
      const combined = AbortSignal.any([
        signal,
        deadline,
        this.shutdown.signal,
      ]);
      const result = await work((body, maxBytes) =>
        this.readBackend(body, combined, maxBytes),
      );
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
