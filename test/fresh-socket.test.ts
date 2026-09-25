// A lane resumed from a suspend can hold pooled sockets whose peer closed while it slept: a
// request on one vanishes until its timeout (Aperture, 2026-09-25: 60 s turn-1 MCP hangs after a
// Fly suspend). A proxy that silently black-holes every connection it already holds stands in
// for that wire; new connections still work. Every non-provider outbound request must survive a
// pool an ordinary request poisoned, and must leave nothing in the pool itself.

import { afterAll, describe, expect, test } from "bun:test";
import type { Socket } from "bun";
import { BrokerCredential } from "../src/broker";
import { builtinTools } from "../src/builtins";
import { openDb } from "../src/db";
import { Events } from "../src/events";
import { Exporter } from "../src/exporter";
import { McpRegistry } from "../src/mcp";
import { RefreshingMcpCredential } from "../src/mcp-refresh";
import type { ToolCtx, Tools } from "../src/tools";

type Conn = { gen: number; up?: Socket<unknown>; pending: Uint8Array[] };

/** TCP proxy in front of `upstream`; `cut()` makes every connection it holds swallow bytes both
 * ways; `opens` counts client connections. */
function blackholeProxy(upstream: ReturnType<typeof Bun.serve>) {
  let gen = 0;
  const px = { url: "", opens: 0, cut: () => void gen++, stop: () => {} };
  const server = Bun.listen<Conn>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        px.opens++;
        client.data = { gen, pending: [] };
        Bun.connect({
          hostname: "127.0.0.1",
          port: Number(upstream.port),
          socket: {
            open(up) {
              client.data.up = up;
              if (client.data.gen === gen) for (const c of client.data.pending) up.write(c);
              client.data.pending = [];
            },
            data(_up, chunk) {
              if (client.data.gen === gen) client.write(chunk);
            },
            close() {},
          },
        }).catch(() => client.end());
      },
      data(client, chunk) {
        if (client.data.gen !== gen) return;
        if (client.data.up) client.data.up.write(chunk);
        else client.data.pending.push(new Uint8Array(chunk));
      },
      close(client) {
        client.data.up?.end();
      },
    },
  });
  px.url = `http://127.0.0.1:${server.port}`;
  px.stop = () => {
    server.stop(true);
    upstream.stop(true);
  };
  stops.push(px.stop);
  return px;
}

const stops: Array<() => void> = [];
afterAll(() => {
  for (const s of stops) s();
});

const within = <T>(ms: number, p: Promise<T> | T) =>
  Promise.race([Promise.resolve(p), Bun.sleep(ms).then(() => "HUNG" as const)]);

/** An ordinary pooled request to the proxy's origin, body consumed: its socket goes back to the
 * pool, where the cut turns it into the dead socket a suspended lane wakes up holding. */
async function poison(px: ReturnType<typeof blackholeProxy>, init: RequestInit = {}) {
  await (await fetch(`${px.url}/seed`, init)).text();
}

/** Cut, then the product call must answer, on a NEW connection. */
async function survives<T>(px: ReturnType<typeof blackholeProxy>, call: () => Promise<T>) {
  const opens = px.opens;
  px.cut();
  const out = await within(3_000, call());
  expect(px.opens).toBeGreaterThan(opens);
  return out;
}

const rpc = (id: number, method: string): RequestInit => ({
  method: "POST",
  body: JSON.stringify({ jsonrpc: "2.0", id, method }),
});

function mcpUpstream(seen: string[] = []) {
  return Bun.serve({
    port: 0,
    fetch: async (req) => {
      seen.push(req.headers.get("connection") ?? "");
      const m = (await req.json()) as { id?: number; method: string };
      if (m.id === undefined) return new Response(null, { status: 202 });
      const result =
        m.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: {} }
          : m.method === "tools/list"
            ? { tools: [{ name: "echo", description: "x", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: "echoed" }] };
      return Response.json({ jsonrpc: "2.0", id: m.id, result });
    },
  });
}
const ctx = { workspace: "/tmp/delta-fresh-ws", activate: () => {} } as unknown as ToolCtx;

describe("non-provider requests never ride a pooled socket", () => {
  test("the proxy reproduces the hang for a pooled request (control)", async () => {
    const px = blackholeProxy(Bun.serve({ port: 0, fetch: () => new Response("ok") }));
    await poison(px);
    px.cut();
    const err = await fetch(`${px.url}/`, { signal: AbortSignal.timeout(1_500) }).then(
      () => null,
      (e: Error) => e.name,
    );
    expect(err).toBe("TimeoutError"); // the deadline fired: a hang, not a refused connection
  });

  test("an MCP tool call survives a poisoned pool", async () => {
    const px = blackholeProxy(mcpUpstream());
    const tools: Tools = new Map();
    const r = await new McpRegistry(tools).add({
      name: "s",
      transport: "http",
      url: `${px.url}/mcp`,
    });
    expect(r.ok).toBe(true);
    const echo = tools.get("s__echo");
    expect(echo).toBeDefined();
    await poison(px, rpc(0, "ping"));
    expect(await survives(px, async () => echo?.execute({}, ctx))).toBe("echoed");
  });

  test("an MCP call leaves nothing in the pool, even with a configured keep-alive header", async () => {
    const seen: string[] = [];
    const px = blackholeProxy(mcpUpstream(seen));
    const tools: Tools = new Map();
    await new McpRegistry(tools).add({
      name: "s",
      transport: "http",
      url: `${px.url}/mcp`,
      headers: { Connection: "keep-alive" },
    });
    expect(await tools.get("s__echo")?.execute({}, ctx)).toBe("echoed");
    expect(seen).not.toContain("keep-alive");
    px.cut();
    // An ordinary pooled request after the cut finds no socket the MCP client left behind.
    const next = fetch(`${px.url}/mcp`, { ...rpc(9, "ping"), signal: AbortSignal.timeout(1_500) });
    expect(await next.then((r) => r.status)).toBe(200);
  });

  test("an exporter flush survives a poisoned pool", async () => {
    let received = 0;
    const px = blackholeProxy(
      Bun.serve({
        port: 0,
        fetch: async (req) => {
          received += (await req.text()).split("\n").filter(Boolean).length;
          return new Response("ok");
        },
      }),
    );
    const db = openDb(":memory:");
    const events = new Events(db, { agentId: "d" });
    const exp = new Exporter(db, { url: `${px.url}/`, capturePayloads: true });
    events.emit("model.call", { runId: "r1" }, {});
    await poison(px, { method: "POST", body: "" });
    expect(await survives(px, () => exp.flush())).toBe(1);
    expect(received).toBe(1);
  });

  test("a control-plane call survives a poisoned pool", async () => {
    const px = blackholeProxy(
      Bun.serve({ port: 0, fetch: () => Response.json({ schedules: [] }) }),
    );
    const tools = builtinTools({
      workspace: "/tmp/delta-fresh-ws",
      codeCli: ["true"],
      selfCmd: ["true"],
      subagentDepth: 0,
      controlUrl: px.url,
      controlToken: "t",
    } as never);
    const list = tools.get("list_schedules");
    expect(list).toBeDefined();
    await poison(px);
    expect(await survives(px, async () => list?.execute({}, ctx))).toBe("(no schedules)");
  });

  const credentialUpstream = () =>
    Bun.serve({
      port: 0,
      fetch: (req) =>
        new URL(req.url).pathname === "/token"
          ? Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600 })
          : Response.json({
              accessToken: "t",
              accountId: "acct",
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            }),
    });

  test("an MCP token refresh survives a poisoned pool", async () => {
    const px = blackholeProxy(credentialUpstream());
    const cred = new RefreshingMcpCredential({
      tokenUrl: `${px.url}/token`,
      clientId: "c",
      loadRefresh: () => "r",
      saveRefresh: () => {},
    });
    await poison(px);
    expect(await survives(px, () => cred.refresh())).toBeUndefined();
  });

  test("a broker mint survives a poisoned pool", async () => {
    const px = blackholeProxy(credentialUpstream());
    const broker = new BrokerCredential(`${px.url}/mint`);
    await poison(px);
    expect(await survives(px, () => broker.get())).toMatchObject({ token: "t" });
  });
});
