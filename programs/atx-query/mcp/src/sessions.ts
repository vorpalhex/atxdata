import { SearchError } from "./admission";
interface SessionOptions {
  ttlMs: number;
  issueLimit: number;
  maxSessions: number;
}
interface Entry<T> {
  value: T;
  expiry: number;
}
// Reservations count before any asynchronous SDK setup. IDs are opaque fairness
// identities, not authorization. Expiry is absolute, measured monotonically.
export class Sessions<T> {
  private issued: number[] = [];
  private live = new Map<string, Entry<T>>();
  constructor(
    private options: SessionOptions,
    private dispose: (value: T) => void,
    private clock = () => performance.now(),
  ) {}
  sweep() {
    const now = this.clock();
    for (const [id, e] of this.live) if (e.expiry <= now) this.delete(id);
  }
  reserve(value: T): string {
    this.sweep();
    const now = this.clock();
    this.issued = this.issued.filter((t) => t > now - 60_000);
    if (this.issued.length >= this.options.issueLimit)
      throw new SearchError("issuance_rate", this.issued[0]! + 60_000 - now);
    if (this.live.size >= this.options.maxSessions)
      throw new SearchError("session_capacity", 60_000);
    const id = crypto.randomUUID();
    this.issued.push(now);
    this.live.set(id, { value, expiry: now + this.options.ttlMs });
    return id;
  }
  get(id: string): T | undefined {
    this.sweep();
    return this.live.get(id)?.value;
  }
  delete(id: string) {
    const e = this.live.get(id);
    if (e) {
      this.live.delete(id);
      this.dispose(e.value);
    }
  }
  close() {
    for (const id of this.live.keys()) this.delete(id);
  }
}
