import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { once } from "node:events";
import { boundConnections } from "../../src/lib/connection-bound.ts";

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

async function listening(max: number) {
  const server = createServer((req, res) => {
    if (req.url === "/stream")
      return void res.writeHead(200, { "content-type": "text/event-stream" }).write(": open\n\n");
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  boundConnections(server, max);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const sockets: Socket[] = [];
  const dial = async (send?: string): Promise<Socket> => {
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => {});
    sockets.push(socket);
    await once(socket, "connect");
    if (send !== undefined) socket.write(send);
    return socket;
  };
  const close = async () => {
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return { url: `http://127.0.0.1:${port}`, dial, close };
}

test("M-6, B-3: idle sockets that hold each place do not keep a probe out: the oldest goes, the new one stays", async () => {
  const { url, dial, close } = await listening(8);
  try {
    // Idle sockets, sockets whose headers do not end, and sockets whose body does not come.
    const held: Socket[] = [];
    for (let i = 0; i < 3; i++) held.push(await dial());
    for (let i = 0; i < 3; i++) held.push(await dial("GET /x HTTP/1.1\r\nhost: a\r\n"));
    for (let i = 0; i < 2; i++) held.push(await dial("POST /x HTTP/1.1\r\nhost: a\r\ncontent-length: 100\r\n\r\nab"));
    await settle();
    for (let i = 0; i < 20; i++) {
      const probe = await fetch(`${url}/healthz`, {
        headers: { connection: "close" },
        signal: AbortSignal.timeout(2_000),
      });
      assert.equal(probe.status, 200, `probe ${i}`);
      await probe.arrayBuffer();
    }
    await settle();
    assert.equal(held.filter((s) => s.destroyed || s.readableEnded).length > 0, true, "old connections went");
  } finally {
    await close();
  }
});

test("M-6, B-3: an answer in progress keeps its place; with each place in an answer, the new connection goes", async () => {
  const { url, dial, close } = await listening(4);
  try {
    const streams: Socket[] = [];
    for (let i = 0; i < 3; i++) streams.push(await dial("GET /stream HTTP/1.1\r\nhost: a\r\n\r\n"));
    const idle = await dial();
    await settle();
    // The idle socket is the one connection with no answer in progress: it goes for the probe.
    const probe = await fetch(`${url}/healthz`, {
      headers: { connection: "close" },
      signal: AbortSignal.timeout(2_000),
    });
    assert.equal(probe.status, 200);
    await probe.arrayBuffer();
    await settle();
    assert.equal(idle.destroyed || idle.readableEnded, true, "the idle socket went");
    assert.equal(streams.filter((s) => s.destroyed || s.readableEnded).length, 0, "no stream went");
    // Each place holds a stream now: a new connection is closed.
    streams.push(await dial("GET /stream HTTP/1.1\r\nhost: a\r\n\r\n"));
    await settle();
    const late = await dial();
    await settle();
    assert.equal(late.destroyed || late.readableEnded, true, "the new connection went");
    assert.equal(streams.filter((s) => s.destroyed || s.readableEnded).length, 0, "no stream went");
  } finally {
    await close();
  }
});
