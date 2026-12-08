import { expect, test } from "bun:test";
import { createHttpClient } from "../../src/util/http";
import type { AppConfig } from "../../src/config";

for (const stop of ["cancel", "deadline"] as const) {
  test(`pending source read cannot terminate twice after ${stop}`, async () => {
    const prototype = ReadableStreamDefaultController.prototype;
    const originalClose = prototype.close;
    const originalError = prototype.error;
    let closes = 0;
    let errors = 0;
    let cancels = 0;
    let calls = 0;
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    prototype.close = function () {
      closes++;
      return originalClose.call(this);
    };
    prototype.error = function (reason) {
      errors++;
      return originalError.call(this, reason);
    };
    try {
      const client = createHttpClient(
        {
          userAgent: "offline",
          httpTimeoutMs: 20,
          maxDownloadRetries: 0,
        } as AppConfig,
        { info() {}, warn() {}, error() {} },
        {
          fetch: async () => {
            calls++;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull() {
                  return delayed;
                },
                cancel() {
                  cancels++;
                  release();
                },
              }),
              {
                status: 200,
                headers: { "content-length": "100", "x-original": "yes" },
              },
            );
          },
        },
      );
      const response = await client.fetchWithRetry("offline-no-network");
      expect(response.headers.get("content-length")).toBe("100");
      expect(response.headers.get("x-original")).toBe("yes");
      const reader = response.body!.getReader();
      const pending = reader.read();
      if (stop === "cancel") {
        await reader.cancel(new Error("first stop"));
        expect(await pending).toEqual({ done: true, value: undefined });
      } else {
        await expect(pending).rejects.toThrow("Request timed out");
        await expect(reader.read()).rejects.toThrow("Request timed out");
      }
      await Bun.sleep(30);
      expect(calls).toBe(1);
      expect(cancels).toBe(1);
      expect(closes).toBe(0);
      expect(errors).toBe(stop === "deadline" ? 1 : 0);
    } finally {
      release();
      prototype.close = originalClose;
      prototype.error = originalError;
    }
  });
}
