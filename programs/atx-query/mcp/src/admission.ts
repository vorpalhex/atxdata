export class SearchError extends Error {
  constructor(
    public code: string,
    public retryAfterMs = 0,
  ) {
    super(code);
  }
}
export interface AdmissionOptions {
  sessionLimit: number;
  globalLimit: number;
  startupHoldMs: number;
  maxSessions?: number;
}
const WINDOW = 60_000;
export class Admission {
  private global: number[] = [];
  private sessions = new Map<string, number[]>();
  private active = 0;
  private admitted = 0;
  private rejected: Record<string, number> = {};
  private started: number;
  constructor(
    public options: AdmissionOptions,
    private clock = () => performance.now(),
  ) {
    this.started = clock();
  }
  private reject(code: string, retry = 0): never {
    this.rejected[code] = (this.rejected[code] ?? 0) + 1;
    throw new SearchError(code, retry);
  }
  private prune(now: number) {
    const cutoff = now - WINDOW;
    this.global = this.global.filter((t) => t > cutoff);
    for (const [key, times] of this.sessions) {
      const live = times.filter((t) => t > cutoff);
      if (live.length) this.sessions.set(key, live);
      else this.sessions.delete(key);
    }
  }
  private checkRates(own: number[], now: number) {
    const waits: { code: string; ms: number }[] = [];
    if (own.length >= this.options.sessionLimit)
      waits.push({
        code: "session_rate",
        ms: own[own.length - this.options.sessionLimit]! + WINDOW - now,
      });
    if (this.global.length >= this.options.globalLimit)
      waits.push({
        code: "global_rate",
        ms:
          this.global[this.global.length - this.options.globalLimit]! +
          WINDOW -
          now,
      });
    if (waits.length) {
      const w = waits.sort((a, b) => b.ms - a.ms)[0]!;
      this.reject(w.code, w.ms);
    }
  }
  enter(id: string): () => void {
    const now = this.clock();
    this.prune(now);
    if (now < this.started + this.options.startupHoldMs)
      this.reject(
        "startup_hold",
        this.started + this.options.startupHoldMs - now,
      );
    const own = this.sessions.get(id) ?? [];
    this.checkRates(own, now);
    if (this.active) this.reject("busy");
    if (
      !this.sessions.has(id) &&
      this.sessions.size >= (this.options.maxSessions ?? 4096)
    )
      this.reject("state_capacity", WINDOW);
    // No await between checking both counters, acquiring the slot and recording.
    own.push(now);
    this.sessions.set(id, own);
    this.global.push(now);
    this.active = 1;
    this.admitted++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.active = 0;
      }
    };
  }
  stats() {
    return {
      admitted: this.admitted,
      rejected: { ...this.rejected },
      active: this.active,
      sessions: this.sessions.size,
    };
  }
  holding() {
    return this.clock() < this.started + this.options.startupHoldMs;
  }
}
