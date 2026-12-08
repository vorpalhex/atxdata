import { test, expect } from "bun:test";
test("entrypoint listens, reports hold readiness and exits cleanly on SIGTERM", async () => {
  const p = Bun.spawn([process.execPath, "src/main.ts"], {
    env: {
      ...process.env,
      MCP_PORT: "0",
      MCP_PUBLIC_ALIASES: "public=atx_documents",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const reader = p.stdout.getReader();
    const first = await reader.read();
    const event = JSON.parse(new TextDecoder().decode(first.value));
    expect(event.event).toBe("listening");
    expect(event.protocol).toBe("2025-11-25");
    expect((await fetch(event.url + "/healthz")).status).toBe(200);
    expect((await fetch(event.url + "/readyz")).status).toBe(503);
    p.kill("SIGTERM");
    expect(await p.exited).toBe(0);
  } finally {
    p.kill();
  }
});
