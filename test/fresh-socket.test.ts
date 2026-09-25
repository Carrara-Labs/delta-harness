// A lane resumed from a suspend can hold pooled sockets whose peer closed while it slept: a
// request on one vanishes until its timeout (Aperture, 2026-09-25: 60 s turn-1 MCP hangs after a
// Fly suspend). A proxy that silently black-holes every connection it already holds stands in
// for that wire; new connections still work. Every non-provider outbound request must survive it.

import { afterAll, describe, expect, test } from "bun:test";
import type { Socket } from "bun";
import { builtinTools } from "../src/builtins";
import { openDb } from "../src/db";
import { Events } from "../src/events";
import { Exporter } from "../src/exporter";
import { McpRegistry } from "../src/mcp";
import type { ToolCtx, Tools } from "../src/tools";

type Conn = { gen: number; up?: Socket<unknown>; pending: Uint8Array[] };

/** TCP proxy to `port`; `cut()` makes every connection it holds swallow bytes both ways. */
function blackholeProxy(port: number | undefined) {
  let gen = 0;
  const server = Bun.listen<Conn>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        client.data = { gen, pending: [] };
        Bun.connect({
          hostname: "127.0.0.1",
          port: Number(port),
          socket: {
            open(up) {
              client.data.up = up;
              for (const c of client.data.pending) up.write(c);
            },
            data(_up, chunk) {
              if (client.data.gen === gen) client.write(chunk);
            },
            close() {},
          },
        });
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
  return {
    url: `http://127.0.0.1:${server.port}`,
    cut: () => {
      gen++;
    },
    stop: () => server.stop(true),
  };
}

const within = <T>(ms: number, p: Promise<T>) =>
  Promise.race([p, Bun.sleep(ms).then(() => "HUNG" as const)]);

const stops: Array<() => void> = [];
afterAll(() => {
  for (const s of stops) s();
});

describe("non-provider requests never ride a pooled socket", () => {
  test("the proxy reproduces the hang for a pooled request (control)", async () => {
    const up = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const px = blackholeProxy(up.port);
    stops.push(() => up.stop(true), px.stop);
    await (await fetch(`${px.url}/`)).text();
    px.cut();
    const pooled = fetch(`${px.url}/`, { signal: AbortSignal.timeout(1_500) }).then(
      (r) => r.text(),
      () => "HUNG",
    );
    expect(await pooled).toBe("HUNG");
  });

  test("an MCP tool call after the cut answers", async () => {
    const up = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const rpc = (await req.json()) as { id?: number; method: string };
        if (rpc.id === undefined) return new Response(null, { status: 202 });
        const result =
          rpc.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: {} }
            : rpc.method === "tools/list"
              ? { tools: [{ name: "echo", description: "x", inputSchema: { type: "object" } }] }
              : { content: [{ type: "text", text: "echoed" }] };
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
      },
    });
    const px = blackholeProxy(up.port);
    stops.push(() => up.stop(true), px.stop);
    const tools: Tools = new Map();
    const r = await new McpRegistry(tools).add({
      name: "s",
      transport: "http",
      url: `${px.url}/mcp`,
    });
    expect(r.ok).toBe(true);
    const ctx = { workspace: "/tmp", activate: () => {} } as ToolCtx;
    expect(await within(3_000, Promise.resolve(tools.get("s__echo")?.execute({}, ctx)))).toBe(
      "echoed",
    );
    px.cut();
    expect(await within(3_000, Promise.resolve(tools.get("s__echo")?.execute({}, ctx)))).toBe(
      "echoed",
    );
  });

  test("an exporter flush after the cut ships", async () => {
    let received = 0;
    const up = Bun.serve({
      port: 0,
      fetch: async (req) => {
        received += (await req.text()).split("\n").filter(Boolean).length;
        return new Response("ok");
      },
    });
    const px = blackholeProxy(up.port);
    stops.push(() => up.stop(true), px.stop);
    const db = openDb(":memory:");
    const events = new Events(db, { agentId: "d" });
    const exp = new Exporter(db, { url: `${px.url}/`, capturePayloads: true });
    events.emit("model.call", { runId: "r1" }, {});
    expect(await within(3_000, exp.flush())).toBe(1);
    px.cut();
    events.emit("model.call", { runId: "r1" }, {});
    expect(await within(3_000, exp.flush())).toBe(1);
    expect(received).toBe(2);
  });

  test("a control-plane call after the cut answers", async () => {
    const up = Bun.serve({ port: 0, fetch: () => Response.json({ schedules: [] }) });
    const px = blackholeProxy(up.port);
    stops.push(() => up.stop(true), px.stop);
    const tools = builtinTools({
      workspace: "/tmp/delta-fresh-ws",
      codeCli: ["true"],
      selfCmd: ["true"],
      subagentDepth: 0,
      controlUrl: px.url,
      controlToken: "t",
    } as never);
    const ctx = { workspace: "/tmp/delta-fresh-ws", activate: () => {} } as unknown as ToolCtx;
    const list = () => Promise.resolve(tools.get("list_schedules")?.execute({}, ctx));
    expect(await within(3_000, list())).not.toBe("HUNG");
    px.cut();
    expect(await within(3_000, list())).not.toBe("HUNG");
  });
});
