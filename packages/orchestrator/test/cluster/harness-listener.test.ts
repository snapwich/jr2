// The Orchestrator's listener for Harnesses (ADR-0058, ADR-0013): mutual TLS, placement by the TLS
// server name, the agent routes alone, each request as the placement's Harness. Socket-free
// (ADR-0010): each connection is a linked pair of streams that the test hands to the TLS server.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { harnessListener, registrationNameOf } from "../../src/cluster/harness-listener.ts";
import { makeKeyCert, type KeyCert } from "@jr2/agent-protocol/key-cert";
import { isKeyRefusal, KEY_REFUSED, PEER_KEY, pinnedFetch } from "@jr2/agent-protocol/pinned-tls";
import { placementKey } from "../../src/cluster/placement-key.ts";
import { createAuthenticator, type Principal } from "../../src/config/tokens.ts";
import { linkedPair } from "../_tls-pair.ts";
import { SLOT_HEADER } from "@jr2/agent-protocol/wire";

const SIGNING = Buffer.alloc(32, 9);
const INSTANCE_TOKEN = "the-instance-token";

function rig(signingKey = SIGNING) {
  const harnesses = new Map<string, KeyCert>([
    ["ws-1", makeKeyCert()],
    ["ws-2", makeKeyCert()],
    ["instance", makeKeyCert()],
  ]);
  const auth = createAuthenticator({ instanceToken: INSTANCE_TOKEN, signingKey });
  const seen: Array<{ path: string; principal: Principal | undefined }> = [];
  const listener = harnessListener({
    signingKey,
    harnessKeys: (p) => harnesses.get(p)?.publicKey,
    // The app's own authenticator reads the bearer that the listener puts: what principal a request
    // on this listener is.
    fetch: async (r) => {
      const bearer = r.headers.get("authorization")?.replace(/^Bearer /, "");
      seen.push({
        path: new URL(r.url).pathname,
        principal: await auth(bearer, r.headers.get(SLOT_HEADER) ?? undefined),
      });
      return Response.json({ ok: true });
    },
    log: () => {},
  });
  let secure = 0;
  listener.tls.prependListener("secureConnection", () => secure++);
  const connect = () => {
    const [server, client] = linkedPair();
    listener.tls.emit("connection", server);
    return client;
  };
  const harnessFetch = (placement: string | undefined, own: KeyCert, pin: string) =>
    pinnedFetch({ own, peerKey: pin, ...(placement ? { servername: placement } : {}), connect });
  return { harnesses, listener, seen, connect, harnessFetch, secure: () => secure };
}

async function keyRefusal(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (err) {
    assert.ok(isKeyRefusal(err), `a key refusal: ${String((err as { cause?: unknown }).cause)}`);
    return ((err as { cause?: { code?: string } }).cause ?? {}).code;
  }
  assert.fail("answered");
}

test("the Harness of a placement speaks as that placement, with the slot it states, and a bearer it sends is dropped", async () => {
  const { harnesses, seen, harnessFetch } = rig();
  const f = harnessFetch("ws-1", harnesses.get("ws-1")!, placementKey(SIGNING, "ws-1").publicKey);
  const res = await f("https://orchestrator:9443/agents/run1%2Fm%2Fcoder/surface", {
    // The Instance token, which a Harness never holds: the listener does not read it.
    headers: { authorization: `Bearer ${INSTANCE_TOKEN}`, [SLOT_HEADER]: "m/coder" },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [
    { path: "/agents/run1%2Fm%2Fcoder/surface", principal: { kind: "agent", sandbox: "ws-1", slot: "m/coder" } },
  ]);
  // Each of the five agent routes is served; each other route is 404 and reaches nothing.
  for (const [method, path] of [
    ["POST", "/agents/i/events"],
    ["GET", "/agents/i/deliveries/d1"],
    ["POST", "/agents/i/notices"],
    ["POST", "/agents/i/conversation"],
  ] as const) {
    const r = await f(`https://o${path}`, { method, ...(method === "POST" ? { body: "{}" } : {}) });
    assert.equal(r.status, 200, `${method} ${path}`);
  }
  for (const [method, path] of [
    ["POST", "/runs/r1/gates/review/events"],
    ["POST", "/workflows/w/runs"],
    ["GET", "/runs/r1"],
    ["POST", "/agents/i/surface"],
    ["GET", "/agents/i/events"],
    ["POST", "/sandboxes/ws-1/fetch"],
  ] as const) {
    const r = await f(`https://o${path}`, { method, ...(method === "POST" ? { body: "{}" } : {}) });
    assert.equal(r.status, 404, `${method} ${path}`);
  }
  assert.equal(seen.length, 5);
});

test("the Instance Harness speaks as the Instance Harness's registrations", async () => {
  const { harnesses, seen, harnessFetch } = rig();
  const f = harnessFetch("instance", harnesses.get("instance")!, placementKey(SIGNING, "instance").publicKey);
  assert.equal((await f("https://o/agents/i/surface", { headers: { [SLOT_HEADER]: "m/a" } })).status, 200);
  assert.deepEqual(seen[0]?.principal, { kind: "agent", sandbox: registrationNameOf("instance"), slot: "m/a" });
});

test("no certificate, another placement's Harness key, an unknown placement and no server name: refused in the handshake", async () => {
  const { harnesses, seen, harnessFetch, connect, secure } = rig();
  const pin1 = placementKey(SIGNING, "ws-1").publicKey;
  // The Harness of ws-2 names ws-1.
  assert.equal(
    await keyRefusal(harnessFetch("ws-1", harnesses.get("ws-2")!, pin1)("https://o/agents/i/surface")),
    KEY_REFUSED,
  );
  // A key that no Harness has.
  assert.equal(await keyRefusal(harnessFetch("ws-1", makeKeyCert(), pin1)("https://o/agents/i/surface")), KEY_REFUSED);
  // A placement with no known key: the handshake ends at the server name.
  await assert.rejects(
    harnessFetch("ws-9", makeKeyCert(), placementKey(SIGNING, "ws-9").publicKey)("https://o/agents/i/surface"),
  );
  // No server name: the default context proves a key that is no placement's.
  assert.equal(
    await keyRefusal(harnessFetch(undefined, harnesses.get("ws-1")!, pin1)("https://o/agents/i/surface")),
    PEER_KEY,
  );
  // No certificate at all.
  const plain = tlsConnect({ socket: connect(), servername: "ws-1", rejectUnauthorized: false });
  let got = "";
  plain.on("data", (d: Buffer) => (got += d.toString("latin1")));
  plain.on("error", () => {});
  plain.on("secureConnect", () => plain.write("GET /agents/i/surface HTTP/1.1\r\nhost: o\r\n\r\n"));
  await new Promise((resolve) => plain.on("close", resolve));
  assert.equal(got, "", "no answer");
  assert.equal(seen.length, 0);
  assert.equal(secure(), 0, "no handshake ended");
});

test("a dialer with a kept session and no key gets no answer, and its handshake never ends", async () => {
  const { harnesses, seen, connect, secure } = rig();
  const { keyPem: key, certPem: cert } = harnesses.get("ws-1")!;
  let session: Buffer | undefined;
  const visit = async (options: { key?: string; cert?: string; session?: Buffer }): Promise<string> => {
    const client = tlsConnect({ socket: connect(), servername: "ws-1", rejectUnauthorized: false, ...options });
    let got = "";
    client.on("session", (s: Buffer) => (session = s));
    client.on("data", (d: Buffer) => (got += d.toString("latin1")));
    client.on("error", () => {});
    client.write("GET /agents/i/surface HTTP/1.1\r\nhost: o\r\nconnection: close\r\n\r\n");
    await new Promise((resolve) => client.once("close", resolve));
    return got;
  };
  assert.match(await visit({ key, cert }), /HTTP\/1\.1 200/);
  assert.deepEqual([seen.length, secure()], [1, 1]);
  assert.equal(await visit({ session: session ?? assert.fail("node gave no session") }), "", "no byte of an answer");
  assert.deepEqual([seen.length, secure()], [1, 1], "the gate saw no connection");
});

test("a Harness that pins another key than its placement's refuses the listener", async () => {
  const { harnesses, harnessFetch, seen } = rig();
  const f = harnessFetch("ws-1", harnesses.get("ws-1")!, placementKey(SIGNING, "ws-2").publicKey);
  assert.equal(await keyRefusal(f("https://o/agents/i/surface")), PEER_KEY);
  assert.equal(seen.length, 0);
});

test("the bytes of a good connection, sent again on a second connection, reach no route", async () => {
  const { harnesses, listener, seen } = rig();
  const recorded: Buffer[] = [];
  const recordingConnect = () => {
    const [server, client] = linkedPair();
    const write = client.write.bind(client) as (chunk: unknown, ...rest: unknown[]) => boolean;
    (client as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
      recorded.push(Buffer.from(chunk as Uint8Array));
      return write(chunk, ...rest);
    };
    listener.tls.emit("connection", server);
    return client;
  };
  const f = pinnedFetch({
    own: harnesses.get("ws-1")!,
    peerKey: placementKey(SIGNING, "ws-1").publicKey,
    servername: "ws-1",
    connect: recordingConnect,
  });
  assert.equal((await f("https://o/agents/i/events", { method: "POST", body: "{}" })).status, 200);
  assert.equal(seen.length, 1);
  const [server, client]: [Duplex, Duplex] = linkedPair();
  listener.tls.emit("connection", server);
  let back = Buffer.alloc(0);
  client.on("data", (d: Buffer) => (back = Buffer.concat([back, d])));
  for (const chunk of recorded) client.write(chunk);
  await new Promise((resolve) => {
    client.on("close", resolve);
    setTimeout(resolve, 2_000).unref();
  });
  client.destroy();
  assert.equal(seen.length, 1, "the replay reached no route");
  assert.ok(!back.toString("latin1").includes("HTTP/1.1"));
});

test("an Orchestrator restart: a new listener on the same signing key proves the same placement key", async () => {
  const first = rig();
  const pin = placementKey(SIGNING, "ws-1").publicKey;
  const own = first.harnesses.get("ws-1")!;
  assert.equal((await first.harnessFetch("ws-1", own, pin)("https://o/agents/i/surface")).status, 200);
  // A second listener, as a restarted process makes one; the Harness keeps its pin.
  const second = harnessListener({
    signingKey: Buffer.from(SIGNING),
    harnessKeys: (p) => (p === "ws-1" ? own.publicKey : undefined),
    fetch: () => Response.json({ ok: true }),
    log: () => {},
  });
  const connect = () => {
    const [server, client] = linkedPair();
    second.tls.emit("connection", server);
    return client;
  };
  const res = await pinnedFetch({ own, peerKey: pin, servername: "ws-1", connect })("https://o/agents/i/surface");
  assert.equal(res.status, 200);
  // A listener on another signing key is another Orchestrator: the Harness's pin refuses it.
  const other = harnessListener({
    signingKey: Buffer.alloc(32, 1),
    harnessKeys: () => own.publicKey,
    fetch: () => Response.json({ ok: true }),
    log: () => {},
  });
  const otherConnect = () => {
    const [server, client] = linkedPair();
    other.tls.emit("connection", server);
    return client;
  };
  assert.equal(
    await keyRefusal(
      pinnedFetch({ own, peerKey: pin, servername: "ws-1", connect: otherConnect })("https://o/agents/i/surface"),
    ),
    PEER_KEY,
  );
});

test("a seam that throws or answers a key that is not one refuses the placement", async () => {
  for (const answer of [
    () => {
      throw new Error("status read failed");
    },
    () => "not a key",
    () => "",
  ]) {
    const own = makeKeyCert();
    const listener = harnessListener({
      signingKey: SIGNING,
      harnessKeys: answer as () => string,
      fetch: () => Response.json({ ok: true }),
      log: () => {},
    });
    const connect = () => {
      const [server, client] = linkedPair();
      listener.tls.emit("connection", server);
      return client;
    };
    await assert.rejects(
      pinnedFetch({ own, peerKey: placementKey(SIGNING, "ws-1").publicKey, servername: "ws-1", connect })(
        "https://o/agents/i/surface",
      ),
    );
  }
});
