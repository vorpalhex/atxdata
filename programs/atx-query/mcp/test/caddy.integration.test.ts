import { test, expect } from "bun:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Actual image, native sessions, private backend and trusted local-CA HTTPS.
// No default project, public DNS, operator corpus or installed machine CA touched.
test.skipIf(process.env.ATX_MCP_CADDY_TESTS !== "1")(
  "Caddy HTTPS -> container MCP -> real Manticore with explicit CA trust",
  async () => {
    const project =
      "atx-caddy-test-" + crypto.randomUUID().replaceAll("-", "").slice(0, 10);
    const directory = await mkdtemp(join(tmpdir(), "atx-caddy-"));

    const composeFile = new URL("../../compose.yaml", import.meta.url).pathname;
    const env = {
      ...process.env,
      MANTICORE_HTTP_PORT: "0",
      MCP_HTTP_PORT: "0",
      CADDY_HTTP_PORT: "0",
      CADDY_HTTPS_PORT: "0",
      MCP_PUBLIC_ALIASES: "council=atx_documents",
      MCP_PUBLIC_ADDRESS: "localhost",
      MCP_ALLOWED_HOSTS: "localhost,127.0.0.1",
      MCP_ALLOWED_ORIGINS: "https://localhost",
    };
    const command = async (args: string[]) => {
      const child = Bun.spawn(args, { env, stdout: "pipe", stderr: "inherit" });
      const output = await new Response(child.stdout).text();
      if ((await child.exited) !== 0)
        throw new Error(
          "Fixture command failed: " + args.slice(0, 3).join(" "),
        );
      return output.trim();
    };
    const compose = (...args: string[]) =>
      command([
        "docker",
        "compose",
        "-p",
        project,
        "-f",
        composeFile,
        "--profile",
        "https",
        ...args,
      ]);
    let client: Client | undefined;
    try {
      await compose("up", "-d", "--wait", "--wait-timeout", "90", "manticore");
      const port = (await compose("port", "manticore", "9308"))
        .split(":")
        .at(-1)!;
      const sql = async (body: string) => {
        const r = await fetch(`http://127.0.0.1:${port}/sql?mode=raw`, {
          method: "POST",
          body,
        });
        const data = await r.json();
        if (!r.ok || data.some((part: { error?: string }) => part.error))
          throw new Error("Fixture SQL failed");
      };
      await sql(
        "CREATE TABLE fixture (title text, body text, document_id string, source_url string, kind string, meeting_dates multi, page uint, chunk_index uint, embedding float_vector knn_type='hnsw' knn_dims='3' hnsw_similarity='cosine')",
      );
      await sql(
        "INSERT INTO fixture (id,title,body,document_id,source_url,kind,meeting_dates,page,chunk_index,embedding) VALUES (1,'Library hours','Library hours extended on weekends.','public-fixture','https://example.org/library','agenda',(20261101),1,0,(1,0,0))",
      );
      await sql(
        "CREATE TABLE atx_documents type='distributed' local='fixture'",
      );
      await compose(
        "up",
        "-d",
        "--build",
        "--wait",
        "--wait-timeout",
        "150",
        "mcp",
        "caddy",
      );
      const caddyId = await compose("ps", "-q", "caddy");
      const caFile = join(directory, "root.crt");
      await command([
        "docker",
        "cp",
        caddyId + ":/data/caddy/pki/authorities/local/root.crt",
        caFile,
      ]);
      const ca = await readFile(caFile, "utf8");
      const httpsPort = (await compose("port", "caddy", "443"))
        .split(":")
        .at(-1)!;
      const base = `https://localhost:${httpsPort}`;
      const trustedFetch: typeof fetch = Object.assign(
        (input: string | URL | Request, init?: RequestInit) =>
          fetch(input, { ...init, tls: { ca } }),
        { preconnect: fetch.preconnect },
      );
      const probe = await trustedFetch(base + "/mcp");
      expect(probe.status).toBe(405);
      expect(probe.headers.get("server")).toBeNull();
      expect(probe.headers.get("x-content-type-options")).toBe("nosniff");
      expect(
        (await trustedFetch(base + "/session", { method: "POST" })).status,
      ).toBe(404);
      client = new Client({ name: "caddy-fixture", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
          fetch: trustedFetch,
        }),
      );
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
        "search_documents",
        "read_document_chunks",
      ]);
      const result = await client.callTool({
        name: "search_documents",
        arguments: { query: "library", mode: "keyword" },
      });
      expect(result.isError).not.toBe(true);
      expect(
        (result.structuredContent as { results: { document_id: string }[] })
          .results[0]?.document_id,
      ).toBe("public-fixture");
      expect((await trustedFetch(base + "/readyz")).status).toBe(404);
      expect(
        (
          await trustedFetch(base + "/sql", {
            method: "POST",
            body: "SHOW TABLES",
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await trustedFetch(base + "/mcp", {
            method: "POST",
            headers: { Origin: "https://untrusted.example" },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await trustedFetch(base + "/mcp", {
            method: "POST",
            headers: { Host: "untrusted.example" },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await trustedFetch(base + "/mcp", {
            method: "POST",
            body: "x".repeat(70_000),
          })
        ).status,
      ).toBe(413);
      // Runtime is nonroot and read-only; native IDs require no signing secret.
      const inspect = JSON.parse(
        await command(["docker", "inspect", await compose("ps", "-q", "mcp")]),
      )[0];
      expect(inspect.Config.User).toBe("bun");
      expect(inspect.HostConfig.ReadonlyRootfs).toBe(true);
      console.log(
        "Actual trusted-CA Caddy HTTPS / official MCP / real Manticore fixture passed",
      );
    } finally {
      await client?.close();
      await compose("down", "--volumes", "--timeout", "15", "--rmi", "local");
      await rm(directory, { recursive: true, force: true });
    }
  },
  300_000,
);
