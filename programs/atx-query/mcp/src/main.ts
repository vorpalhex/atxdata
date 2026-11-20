import { config } from "./config";
import { createApp } from "./app";
const c = config();
const app = createApp(c);
const server = Bun.serve({
  hostname: c.bind,
  port: c.port,
  maxRequestBodySize: 16_384,
  idleTimeout: 10,
  fetch: app.fetch,
});
console.log(
  JSON.stringify({
    event: "listening",
    url: server.url.origin,
    protocol: "2025-11-25",
  }),
);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await app.close();
  await server.stop(true);
  console.log(JSON.stringify({ event: "stopped", ...app.stats() }));
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
