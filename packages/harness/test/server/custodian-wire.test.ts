// The wires of a Harness in a Custodian (ADR-0058): its kept key, `GET :8080/keys`, the loopback
// `/healthz`, the Orchestrator's listener on 8443, and its own calls to the Orchestrator's listener
// for Harnesses. Each direction is tried with a good key, no key, the key of another placement, a
// genuine certificate with a private key that is not its own (the forger, `support/forge.ts`), and
// the bytes of a good connection sent again on a second one. The servers listen on 127.0.0.1, as
// the guest listener's tests do: TLS is the claim, and the loopback is its wire.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair, type Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { harnessListener, placementKey, placementSeed } from "@jr2/orchestrator/internal";
import { harnessApp } from "../../src/server/app.ts";
import {
  custodianEnvOf,
  custodianPortsOf,
  KEY_FILE,
  keptKey,
  orchestratorListener,
  orchestratorReach,
  serveHealth,
  serveKeys,
  serveOrchestrator,
} from "../../src/server/custodian-wire.ts";
import { sandboxSeatFacts } from "../../src/turn/briefing.ts";
import { keyCertOf, keyFromSeed, makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { isKeyRefusal, KEY_REFUSED, PEER_KEY, pinnedFetch } from "@jr2/agent-protocol/pinned-tls";
import type { AgentDefinition } from "@jr2/agent-protocol/wire";
import { forgedPeer } from "../support/forge.ts";

const SIGNING = Buffer.alloc(32, 7);
const CODER: AgentDefinition = { model: "faux/model", instructions: "code" };

/** A pair of streams that act as the two ends of one TCP connection: each end's close ends the other. */
function linkedPair(): [Duplex, Duplex] {
  const [a, b] = duplexPair();
  a.on("close", () => b.destroy());
  b.on("close", () => a.destroy());
  return [a, b];
}

/** One `GET` as a client that checks no server and keeps the session that it gets. */
async function visitKeeping(
  socket: Duplex,
  options: { key?: string; cert?: string; session?: Buffer },
): Promise<{ got: string; session?: Buffer }> {
  const client = tlsConnect({ socket, rejectUnauthorized: false, ...options });
  let got = "";
  let session: Buffer | undefined;
  client.on("session", (s: Buffer) => (session = s));
  client.on("data", (d: Buffer) => (got += d.toString("latin1")));
  client.on("error", () => {});
  client.write("GET /agents HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n");
  await new Promise((resolve) => client.once("close", resolve));
  return { got, ...(session ? { session } : {}) };
}

function counted() {
  let runs = 0;
  const app = harnessApp({
    longPollMs: 25,
    runSubmissionFor: () => () => {
      runs++;
      return new Promise<void>(() => {});
    },
    echoOut: { write: () => {} },
  });
  return { app, runs: () => runs };
}

const admit = {
  method: "POST",
  body: JSON.stringify({ message: "go", definition: CODER }),
  headers: { "content-type": "application/json" },
};

/** What the cause of a rejected fetch is. */
async function refusal(p: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await p;
  } catch (err) {
    const cause = (err as { cause?: { code?: string; message: string } }).cause;
    assert.ok(isKeyRefusal(err), `a key refusal: ${cause?.code} ${cause?.message}`);
    return cause ?? { message: String(err) };
  }
  assert.fail("a request with a wrong key was answered");
}

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("the env: JR2_PLACEMENT chooses the Custodian; the Orchestrator's key and address are required", () => {
  assert.equal(custodianEnvOf({}), undefined);
  const good = {
    JR2_PLACEMENT: "ws-1",
    JR2_ORCHESTRATOR_KEY: makeKeyCert().publicKey,
    JR2_ORCHESTRATOR_ADDR: "jr2-orchestrator.ns.svc:9443",
    JR2_KEY_DIR: "/run/jr2-key",
    JR2_GUEST_VALUE: "v",
  };
  assert.equal(custodianEnvOf(good)?.placement, "ws-1");
  assert.throws(() => custodianEnvOf({ ...good, JR2_ORCHESTRATOR_KEY: undefined }), /JR2_ORCHESTRATOR_KEY/);
  assert.throws(() => custodianEnvOf({ ...good, JR2_ORCHESTRATOR_KEY: "AAAA" }), /JR2_ORCHESTRATOR_KEY/);
  assert.throws(() => custodianEnvOf({ ...good, JR2_ORCHESTRATOR_ADDR: "https://x" }), /JR2_ORCHESTRATOR_ADDR/);
  assert.throws(() => custodianEnvOf({ ...good, JR2_KEY_DIR: "key" }), /JR2_KEY_DIR/);
  assert.throws(() => custodianEnvOf({ ...good, JR2_GUEST_VALUE: "" }), /JR2_GUEST_VALUE/);
  assert.throws(() => custodianEnvOf({ ...good, JR2_PLACEMENT: "Ws/1" }), /JR2_PLACEMENT/);
  // The Instance Harness has no guest agent.
  assert.equal(custodianEnvOf({ ...good, JR2_PLACEMENT: "instance", JR2_GUEST_VALUE: "" })?.guestValue, undefined);
});

test("the Briefing's CPUs and Size are the Sandbox's, from the env, as Kubernetes quantities", () => {
  assert.deepEqual(sandboxSeatFacts({ JR2_SANDBOX_CPUS: "2", JR2_SANDBOX_MEMORY: "4Gi" }), {
    cpus: 2,
    memoryBytes: 4 * 2 ** 30,
  });
  assert.deepEqual(sandboxSeatFacts({ JR2_SANDBOX_CPUS: "1500m", JR2_SANDBOX_MEMORY: "512Mi" }), {
    cpus: 2,
    memoryBytes: 512 * 2 ** 20,
  });
  assert.deepEqual(sandboxSeatFacts({ JR2_SANDBOX_MEMORY: "1073741824" }), { memoryBytes: 2 ** 30 });
  for (const bad of ["", "-1", "1e9", "4 Gi", "x", "9".repeat(40), "0"]) {
    assert.deepEqual(sandboxSeatFacts({ JR2_SANDBOX_CPUS: bad, JR2_SANDBOX_MEMORY: bad }), {}, bad);
  }
  // Never the Harness's own cgroup: no env, no facts.
  assert.deepEqual(sandboxSeatFacts({}), {});
});

test("the key is made at the first start, kept with mode 0600, and the same after a restart of the container", () => {
  const dir = tmp("jr2-key-");
  const first = keptKey(dir, { make: true });
  assert.equal(statSync(join(dir, KEY_FILE)).mode & 0o777, 0o600);
  const restarted = keptKey(dir, { make: true });
  assert.equal(restarted.publicKey, first.publicKey, "a restart of the container keeps the key");
  // A new pod (a new memory volume) has a new key.
  assert.notEqual(keptKey(tmp("jr2-key-"), { make: true }).publicKey, first.publicKey);
});

test("the Instance Harness is given its key and makes none; a key file that is not a key, or a link, fails the start", () => {
  const dir = tmp("jr2-key-");
  assert.throws(() => keptKey(dir, { make: false }), /makes none/);
  const given = makeKeyCert();
  writeFileSync(join(dir, KEY_FILE), given.keyPem, { mode: 0o600 });
  assert.equal(keptKey(dir, { make: false }).publicKey, given.publicKey);

  const bad = tmp("jr2-key-");
  writeFileSync(join(bad, KEY_FILE), "not a key");
  assert.throws(() => keptKey(bad, { make: true }));
  const linked = tmp("jr2-key-");
  symlinkSync(join(dir, KEY_FILE), join(linked, KEY_FILE));
  assert.throws(() => keptKey(linked, { make: true }), /ELOOP/);
  const large = tmp("jr2-key-");
  writeFileSync(join(large, KEY_FILE), "x".repeat(10_000));
  assert.throws(() => keptKey(large, { make: true }), /larger than a key/);
});

test("GET :8080/keys answers the public key by plain HTTP, and nothing else is served there", async () => {
  const kc = makeKeyCert();
  const served = await serveKeys(kc.publicKey, { port: 0, host: "127.0.0.1" });
  try {
    const base = `http://127.0.0.1:${served.address.port}`;
    const res = await fetch(`${base}/keys`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { harness: kc.publicKey });
    assert.equal((await fetch(`${base}/agents/coder/i1`, admit)).status, 404);
    assert.equal((await fetch(`${base}/keys`, { method: "POST", body: "x" })).status, 404);
  } finally {
    await served.close();
  }
});

test("/healthz is on loopback alone, and says 204 only when the wire serves", async () => {
  let ready = false;
  const served = await serveHealth(() => ready, { port: 0 });
  try {
    assert.equal(served.address.address, "127.0.0.1");
    const url = `http://127.0.0.1:${served.address.port}`;
    assert.equal((await fetch(`${url}/healthz`)).status, 503);
    ready = true;
    assert.equal((await fetch(`${url}/healthz`)).status, 204);
    assert.equal((await fetch(`${url}/keys`)).status, 404);
  } finally {
    await served.close();
  }
});

test("8443: the Orchestrator's key of this placement is served; no key and another placement's key get no answer", async () => {
  const own = keptKey(tmp("jr2-key-"), { make: true });
  const orchestrator = placementKey(SIGNING, "ws-1");
  const { app, runs } = counted();
  const served = await serveOrchestrator({
    own,
    orchestratorKey: orchestrator.publicKey,
    fetch: (r) => app.fetch(r),
    port: 0,
    host: "127.0.0.1",
    log: () => {},
  });
  const url = `https://127.0.0.1:${served.address.port}/agents/coder/i1`;
  try {
    const res = await pinnedFetch({ own: orchestrator, peerKey: own.publicKey })(url, admit);
    assert.equal(res.status, 200);
    assert.equal(runs(), 1);

    // The key of another placement: refused in the handshake, before any route.
    const other = await refusal(
      pinnedFetch({ own: placementKey(SIGNING, "ws-2"), peerKey: own.publicKey })(url, admit),
    );
    assert.equal(other.code, KEY_REFUSED);
    // A key that no one derived.
    assert.equal(
      (await refusal(pinnedFetch({ own: makeKeyCert(), peerKey: own.publicKey })(url, admit))).code,
      KEY_REFUSED,
    );

    // No key at all: the client is told nothing but the end; not a byte of HTTP comes back.
    const plain = tlsConnect({ host: "127.0.0.1", port: served.address.port, rejectUnauthorized: false });
    let got = "";
    plain.on("data", (d: Buffer) => (got += d.toString("latin1")));
    plain.on("secureConnect", () =>
      plain.write("POST /agents/coder/i2 HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}"),
    );
    await new Promise((resolve) => {
      plain.on("close", resolve);
      plain.on("error", () => {});
    });
    assert.equal(got, "", "no 401, no 404, no body");
    assert.equal(runs(), 1, "no refused caller reached a route");

    // The Harness pins the Orchestrator's key, so the client sees the Harness's key it expected.
    assert.equal(
      (await refusal(pinnedFetch({ own: orchestrator, peerKey: makeKeyCert().publicKey })(url, admit))).code,
      PEER_KEY,
    );
    assert.equal(runs(), 1);
  } finally {
    await served.close();
  }
});

test("8443: a genuine certificate of the Orchestrator's key, with a private key that is not its own, is refused in the handshake", async () => {
  const own = makeKeyCert();
  const orchestrator = placementKey(SIGNING, "ws-1");
  const { app, runs } = counted();
  const { tls } = orchestratorListener({
    own,
    orchestratorKey: orchestrator.publicKey,
    fetch: (r) => app.fetch(r),
    log: () => {},
  });
  let secure = 0;
  tls.prependListener("secureConnection", () => secure++);
  // The forger shows the Orchestrator's own certificate, which a peer can copy, and signs the
  // handshake with another key. OpenSSL takes the certificate (the pinned key signed it) and
  // refuses the proof of the private key.
  const forged = forgedPeer("client", orchestrator.certPem, makeKeyCert().keyPem);
  tls.emit("connection", forged.connection);
  // The forger may die by SIGPIPE when the server ends the pipe, before it says what it read: the
  // claim is the server's side, and that no answer came back.
  const said = await forged.said;
  assert.doesNotMatch(said, /HTTP\//, said);
  assert.equal(secure, 0, "the handshake never ended");
  assert.equal(runs(), 0);

  // The same forger with the Orchestrator's real private key gets in: the test sees the forger work.
  const real = forgedPeer("client", orchestrator.certPem, orchestrator.keyPem);
  tls.emit("connection", real.connection);
  assert.match(await real.said, /HTTP\/1\.1 404/, "the real key reaches the Harness's routes");
  assert.equal(secure, 1);
});

test("8443: a dialer with a kept session and no key gets no answer, and its handshake never ends", async () => {
  const own = makeKeyCert();
  const orchestrator = placementKey(SIGNING, "ws-1");
  const { app, runs } = counted();
  const { tls } = orchestratorListener({
    own,
    orchestratorKey: orchestrator.publicKey,
    fetch: (r) => app.fetch(r),
    log: () => {},
  });
  let secure = 0;
  tls.prependListener("secureConnection", () => secure++);
  const connect = () => {
    const [server, client] = linkedPair();
    tls.emit("connection", server);
    return client;
  };
  // The Orchestrator's key, by a client that keeps the session that the listener gives.
  const first = await visitKeeping(connect(), { key: orchestrator.keyPem, cert: orchestrator.certPem });
  assert.match(first.got, /HTTP\/1\.1 404/);
  assert.equal(secure, 1);
  const second = await visitKeeping(connect(), { session: first.session ?? assert.fail("node gave no session") });
  assert.equal(second.got, "", "no byte of an answer");
  assert.equal(secure, 1, "the gate saw no connection");
  assert.equal(runs(), 0);
});

test("8443: the bytes of a good connection, sent again on a new connection, reach no route", async () => {
  const own = makeKeyCert();
  const orchestrator = placementKey(SIGNING, "ws-1");
  const { app, runs } = counted();
  const { tls } = orchestratorListener({
    own,
    orchestratorKey: orchestrator.publicKey,
    fetch: (r) => app.fetch(r),
    log: () => {},
  });
  const recorded: Buffer[] = [];
  const connect = () => {
    const [server, client] = linkedPair();
    const write = client.write.bind(client) as (chunk: unknown, ...rest: unknown[]) => boolean;
    (client as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
      recorded.push(Buffer.from(chunk as Uint8Array));
      return write(chunk, ...rest);
    };
    tls.emit("connection", server);
    return client;
  };
  const res = await pinnedFetch({ own: orchestrator, peerKey: own.publicKey, connect })(
    "https://harness:8443/agents/coder/i1",
    admit,
  );
  assert.equal(res.status, 200);
  assert.equal(runs(), 1);
  assert.ok(recorded.length > 0);

  // The replay: the client's bytes, in their order, on a new connection.
  const [server, client] = linkedPair();
  tls.emit("connection", server);
  let back = Buffer.alloc(0);
  client.on("data", (d: Buffer) => (back = Buffer.concat([back, d])));
  for (const chunk of recorded) client.write(chunk);
  await new Promise((resolve) => {
    client.on("close", resolve);
    setTimeout(resolve, 2_000).unref();
  });
  assert.equal(runs(), 1, "the replay admitted nothing");
  assert.ok(!back.toString("latin1").includes("HTTP/1.1"), "no answer in clear");
  client.destroy();
});

test("8443: a restarted container serves with its kept key, and the Orchestrator's pin of it still holds", async () => {
  const dir = tmp("jr2-key-");
  const orchestrator = placementKey(SIGNING, "ws-1");
  const first = keptKey(dir, { make: true });
  const pinned = first.publicKey;
  for (let start = 0; start < 2; start++) {
    const { app } = counted();
    const own = keptKey(dir, { make: true });
    const served = await serveOrchestrator({
      own,
      orchestratorKey: orchestrator.publicKey,
      fetch: (r) => app.fetch(r),
      port: 0,
      host: "127.0.0.1",
      log: () => {},
    });
    try {
      const res = await pinnedFetch({ own: orchestrator, peerKey: pinned })(
        `https://127.0.0.1:${served.address.port}/agents/coder/i1`,
        admit,
      );
      assert.equal(res.status, 200, `start ${start}`);
    } finally {
      await served.close();
    }
  }
});

test("8443: a close ends an idle connection at once, lets an open answer finish, and cuts a parked long-poll", async () => {
  const own = keptKey(tmp("jr2-key-"), { make: true });
  const orchestrator = placementKey(SIGNING, "ws-1");
  const parked: Array<(res: Response) => void> = [];
  const serveOne = (flushMs: number) =>
    serveOrchestrator({
      own,
      orchestratorKey: orchestrator.publicKey,
      fetch: (r) =>
        r.url.endsWith("/parked") ? new Promise<Response>((done) => parked.push(done)) : new Response("ok"),
      port: 0,
      host: "127.0.0.1",
      log: () => {},
      flushMs,
    });
  const took = async (close: () => Promise<void>): Promise<number> => {
    const at = Date.now();
    await close();
    return Date.now() - at;
  };
  const arrived = async (): Promise<void> => {
    while (parked.length === 0) await new Promise((r) => setTimeout(r, 5));
  };
  const call = pinnedFetch({ own: orchestrator, peerKey: own.publicKey });

  // The client keeps the connection of an answered request alive.
  const idle = await serveOne(60_000);
  assert.equal(await (await call(`https://127.0.0.1:${idle.address.port}/quick`)).text(), "ok");
  assert.ok((await took(idle.close)) < 2_000, "an idle connection held the close");

  const busy = await serveOne(60_000);
  const answer = call(`https://127.0.0.1:${busy.address.port}/parked`).then((r) => r.text());
  await arrived();
  const closed = took(busy.close);
  parked.pop()!(new Response("last words"));
  assert.equal(await answer, "last words");
  assert.ok((await closed) < 2_000, "the connection of a finished answer held the close");

  const poll = await serveOne(50);
  const cut = assert.rejects(call(`https://127.0.0.1:${poll.address.port}/parked`));
  await arrived();
  assert.ok((await took(poll.close)) < 2_000, "a parked long-poll held the close");
  await cut;
});

test("the Harness's calls for an Agent: TLS to the Orchestrator's listener, its placement as the server name, its key, the Orchestrator's key pinned", async () => {
  const harnessOf = new Map([
    ["ws-1", makeKeyCert()],
    ["ws-2", makeKeyCert()],
  ]);
  const seen: string[] = [];
  const listener = harnessListener({
    signingKey: SIGNING,
    harnessKeys: (p: string) => harnessOf.get(p)?.publicKey,
    fetch: async (r: Request) => {
      seen.push(`${r.method} ${new URL(r.url).pathname} ${r.headers.get("authorization")?.split(".")[0]}`);
      return Response.json({ ok: true });
    },
    log: () => {},
  });
  const address = await listener.listen(0, "127.0.0.1");
  const addr = `127.0.0.1:${address.port}`;
  const reach = (
    placement: string,
    own = harnessOf.get(placement)!,
    pin = placementKey(SIGNING, placement).publicKey,
  ) => orchestratorReach({ own, orchestratorKey: pin, orchestratorAddr: addr, placement });
  try {
    const good = reach("ws-1");
    const res = await good.fetch!(`${good.url}/agents/run%2Fm%2Fcoder/surface`, {
      headers: { "x-jr2-slot": "m/coder" },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ["GET /agents/run%2Fm%2Fcoder/surface Bearer agent:ws-1"]);
    // A route that is not an agent route is not served on this listener: a Harness reaches no Gate.
    assert.equal(
      (await good.fetch!(`${good.url}/runs/r1/gates/review/events`, { method: "POST", body: "{}" })).status,
      404,
    );

    // The Harness of ws-2 names ws-1: its key is not ws-1's Harness's.
    const crossed = reach("ws-1", harnessOf.get("ws-2")!);
    assert.equal((await refusal(crossed.fetch!(`${crossed.url}/agents/i/surface`))).code, KEY_REFUSED);
    // No placement known for the name: the handshake ends.
    await assert.rejects(reach("ws-9", makeKeyCert()).fetch!(`https://${addr}/agents/i/surface`));
    // A Harness that pins another placement's Orchestrator key refuses the listener.
    const wrongPin = reach("ws-1", harnessOf.get("ws-1")!, placementKey(SIGNING, "ws-2").publicKey);
    assert.equal((await refusal(wrongPin.fetch!(`${wrongPin.url}/agents/i/surface`))).code, PEER_KEY);
    assert.equal(seen.length, 1, "no refused connection reached a route");

    // The forger: ws-1's Harness's genuine certificate, with a key that is not its own.
    let secure = 0;
    listener.tls.prependListener("secureConnection", () => secure++);
    const forged = forgedPeer("client", harnessOf.get("ws-1")!.certPem, makeKeyCert().keyPem, "ws-1");
    listener.tls.emit("connection", forged.connection);
    assert.doesNotMatch(await forged.said, /HTTP\//);
    assert.equal(secure, 0);
    assert.equal(seen.length, 1);
  } finally {
    await listener.close();
  }
});

test("the Harness's client refuses a server that shows the Orchestrator's genuine certificate without its private key", async () => {
  const orchestrator = placementKey(SIGNING, "ws-1");
  const forged = forgedPeer("server", orchestrator.certPem, makeKeyCert().keyPem);
  const reach = orchestratorReach({
    own: makeKeyCert(),
    orchestratorKey: orchestrator.publicKey,
    orchestratorAddr: "orchestrator:9443",
    placement: "ws-1",
    connect: () => forged.connection,
  });
  const cause = await refusal(reach.fetch!(`${reach.url}/agents/i/surface`));
  assert.equal(cause.code, PEER_KEY);
  await forged.said;
});

test("an Orchestrator restart derives the same placement key, so a Harness's pin holds", async () => {
  const pinned = placementKey(SIGNING, "ws-1").publicKey;
  // A new process derives from the signing key alone: the seed, then the key pair.
  const again = keyCertOf(keyFromSeed(placementSeed(Buffer.from(SIGNING), "ws-1")));
  assert.equal(again.publicKey, pinned);
  const own = makeKeyCert();
  const { app } = counted();
  const served = await serveOrchestrator({
    own,
    orchestratorKey: pinned,
    fetch: (r) => app.fetch(r),
    port: 0,
    host: "127.0.0.1",
    log: () => {},
  });
  try {
    const res = await pinnedFetch({ own: again, peerKey: own.publicKey })(
      `https://127.0.0.1:${served.address.port}/agents/coder/i1`,
      admit,
    );
    assert.equal(res.status, 200);
  } finally {
    await served.close();
  }
});

test("the ports are the shared names, unless a test gives four others; a value that is not four ports is refused", () => {
  assert.deepEqual(custodianPortsOf({}), { keys: 8080, health: 8079, orchestrator: 8443, guest: 7443 });
  assert.deepEqual(custodianPortsOf({ JR2_TEST_PORTS: "0,1,2,65535" }), {
    keys: 0,
    health: 1,
    orchestrator: 2,
    guest: 65535,
  });
  for (const bad of [
    "0,0,0",
    "0,0,0,0,0",
    "0,0,0,65536",
    "a,0,0,0",
    "-1,0,0,0",
    " 0,0,0,0",
    `${"0".repeat(70)},0,0,0`,
  ]) {
    assert.throws(() => custodianPortsOf({ JR2_TEST_PORTS: bad }), /JR2_TEST_PORTS/, bad);
  }
});
