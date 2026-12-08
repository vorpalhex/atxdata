import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Admission, SearchError } from "./admission";
import type { Config } from "./config";
import { originalInput, originalOutput } from "./original";
import { lookupOriginal } from "./original-catalog";
export type OriginalSigner = (
  command: GetObjectCommand,
  ttl: number,
  now: Date,
) => Promise<string>;
export class OriginalService {
  readonly admission: Admission;
  private shutdown = new AbortController();
  private client: S3Client;
  private sign: OriginalSigner;
  constructor(
    private c: Config,
    clock = () => performance.now(),
    signer?: OriginalSigner,
  ) {
    const options = c.originals!;
    this.admission = new Admission(
      {
        ...options,
        startupHoldMs: c.startupHoldMs,
        maxSessions: c.maxSessions,
      },
      clock,
    );
    this.client = new S3Client({
      endpoint: options.endpoint,
      region: options.region,
      credentials: {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
      },
      forcePathStyle: options.forcePathStyle,
      maxAttempts: 1,
    });
    this.sign =
      signer ??
      ((command, ttl, now) =>
        getSignedUrl(this.client, command, {
          expiresIn: ttl,
          signingDate: now,
        }));
  }
  private check(signal: AbortSignal) {
    if (signal.aborted || this.shutdown.signal.aborted)
      throw new SearchError("cancelled");
  }
  private async signed(
    command: GetObjectCommand,
    now: Date,
    signal: AbortSignal,
  ) {
    const combined = AbortSignal.any([
      signal,
      this.shutdown.signal,
      AbortSignal.timeout(this.c.timeoutMs),
    ]);
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new SearchError("cancelled"));
      if (combined.aborted) abort();
      else combined.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([
        this.sign(command, this.c.originals!.ttlSeconds, now),
        cancelled,
      ]);
    } finally {
      combined.removeEventListener("abort", abort);
    }
  }
  async issue(raw: unknown, id: string, signal: AbortSignal) {
    const parsed = originalInput.safeParse(raw);
    if (!parsed.success) throw new SearchError("invalid_input");
    const q = parsed.data,
      corpus = q.corpus ?? Object.keys(this.c.aliases)[0]!;
    if (!Object.hasOwn(this.c.aliases, corpus))
      throw new SearchError("invalid_input");
    this.check(signal);
    const release = this.admission.enter(id);
    try {
      if (q.document_id.startsWith("metadata:"))
        throw new SearchError("no_original");
      const options = this.c.originals!,
        sha = q.document_id.slice(7);
      const row = lookupOriginal(options, corpus, sha);
      const now = new Date(Math.floor(Date.now() / 1000) * 1000);
      const command = new GetObjectCommand({
        Bucket: options.bucket,
        Key: row.object_key,
        VersionId: row.version_id,
        ResponseContentType: row.media_type,
        ResponseContentDisposition: `attachment; filename="${row.filename}"`,
      });
      const download_url = await this.signed(command, now, signal);
      this.check(signal);
      return originalOutput.parse({
        document_id: q.document_id,
        sha256: sha,
        byte_length: row.byte_length,
        media_type: row.media_type,
        filename: row.filename,
        download_url,
        expires_at: new Date(
          now.getTime() + options.ttlSeconds * 1000,
        ).toISOString(),
      });
    } catch (error) {
      this.check(signal);
      throw error instanceof SearchError
        ? error
        : new SearchError("original_unavailable");
    } finally {
      release();
    }
  }
  close() {
    this.shutdown.abort();
    this.client.destroy();
  }
}
