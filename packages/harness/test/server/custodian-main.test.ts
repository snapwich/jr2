// The Harness in a Custodian, as a process (ADR-0058, ADR-0076, ADR-0084): `src/main.ts` with
// `JR2_PLACEMENT` set runs `custodian-main.ts`. The parts are tested in `custodian-wire.test.ts`;
// this test holds the composition: which sockets the process listens on, in which order, and what
// each answers. So a later change that also starts the old pod app, serves the Harness's app on the
// keys port, or skips the check of the Orchestrator's key fails here.
//
// The ports come from `JR2_TEST_PORTS` (each 0, a port the kernel gives), and each is read from the
// process's log; `ss` says which sockets the process listens on, and on which address.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { KEY_FILE } from "../../src/server/custodian-wire.ts";
import { keyCertOf, makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { isKeyRefusal, pinnedFetch } from "@jr2/agent-protocol/pinned-tls";
import { guestProbeEnv, testGuestBinary } from "../support/children.ts";

const HARNESS_DIR = new URL("../..", import.meta.url).pathname;
const live = new Set<ChildProcess>();
after(() => {
  for (const p of live) p.kill("SIGKILL");
});

type Booted = {
  proc: ChildProcess;
  /** Every line that the process wrote, on stdout and stderr. */
  lines: string[];
  /** Resolves with the first line that matches, or rejects when the process exits first. */
  line(pattern: RegExp, ms?: number): Promise<RegExpMatchArray>;
  exited: Promise<number | null>;
};

/** Start `src/main.ts` with `env` over a clean base env: no NODE_PATH, HOME as a pod gives it. */
function boot(env: Record<string, string>): Booted {
  const proc = spawn(process.execPath, ["src/main.ts"], {
    cwd: HARNESS_DIR,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: "/run/jr2/home",
      JR2_CONVERSATIONS_DIR: mkdtempSync(join(tmpdir(), "jr2-cm-conv-")),
      JR2_STANDINS_DIR: mkdtempSync(join(tmpdir(), "jr2-cm-standins-")),
      JR2_TEST_PORTS: "0,0,0,0",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  live.add(proc);
  const lines: string[] = [];
  const waiters = new Set<() => void>();
  const exited = new Promise<number | null>((resolve) =>
    proc.on("exit", (code) => {
      live.delete(proc);
      resolve(code);
      for (const w of waiters) w();
    }),
  );
  for (const stream of [proc.stdout!, proc.stderr!]) {
    let rest = "";
    stream.setEncoding("utf8").on("data", (text: string) => {
      rest += text;
      const parts = rest.split("\n");
      rest = parts.pop()!;
      lines.push(...parts);
      for (const w of waiters) w();
    });
  }
  let done = false;
  void exited.then(() => (done = true));
  const line = (pattern: RegExp, ms = 30_000) =>
    new Promise<RegExpMatchArray>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`no line ${pattern} in ${ms}ms:\n${lines.join("\n")}`));
      }, ms);
      const check = () => {
        for (const l of lines) {
          const m = l.match(pattern);
          if (m) {
            clearTimeout(timer);
            waiters.delete(check);
            return resolve(m);
          }
        }
        if (done) {
          clearTimeout(timer);
          waiters.delete(check);
          reject(new Error(`the process exited before a line ${pattern}:\n${lines.join("\n")}`));
        }
      };
      waiters.add(check);
      check();
    });
  return { proc, lines, line, exited };
}

/** The TCP sockets that the process `pid` listens on, as `address:port`. */
function listening(pid: number): string[] {
  const out = execFileSync("ss", ["-Hltnp"], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((l) => l.includes(`pid=${pid},`))
    .map((l) => l.trim().split(/\s+/)[3]!)
    .sort();
}

/** The status of `GET http://127.0.0.1:<port><path>`. */
async function get(port: number, path: string): Promise<{ status: number; body: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: await res.text() };
}

/** A TLS client with no certificate: what it gets back from the port before the close. */
function noCertificate(port: number): Promise<string> {
  return new Promise((resolve) => {
    let got = "";
    const s = tlsConnect({ host: "127.0.0.1", port, rejectUnauthorized: false });
    s.on("secureConnect", () => s.write("GET /agents HTTP/1.1\r\nhost: h\r\nconnection: close\r\n\r\n"));
    s.on("data", (d: Buffer) => (got += d.toString()));
    s.on("error", () => {});
    s.on("close", () => resolve(got));
  });
}

/** A key dir that holds `key`, as `jr2 up` gives the Instance Harness its key. */
function keyDirWith(pem: string): string {
  const dir = mkdtempSync(join(tmpdir(), "jr2-cm-key-"));
  writeFileSync(join(dir, KEY_FILE), pem, { mode: 0o600 });
  return dir;
}

/** The ports from the log. */
async function portsOf(b: Booted) {
  const keys = Number((await b.line(/^jr2\.harness action=serve listener=keys route=\/keys port=(\d+)$/))[1]);
  const health = Number(
    (await b.line(/^jr2\.harness action=serve listener=health route=\/healthz host=127\.0\.0\.1 port=(\d+)$/))[1],
  );
  return { keys, health };
}

test("a Harness started without JR2_PLACEMENT refuses to start and names the variable: it runs no other composition (ADR-0058)", async () => {
  const b = boot({});
  await b.line(/JR2_PLACEMENT is not set: the Harness runs only as the `harness` container of a Custodian/);
  assert.equal(await b.exited, 2);
});

test("the Instance Harness: GET /keys alone on the keys port, /healthz on loopback alone, and 8443 behind the Orchestrator's key", async () => {
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const own = keyCertOf(createPrivateKey(pem));
  const orchestrator = makeKeyCert();
  const b = boot({
    JR2_PLACEMENT: "instance",
    JR2_ORCHESTRATOR_KEY: orchestrator.publicKey,
    JR2_ORCHESTRATOR_ADDR: "127.0.0.1:9443",
    JR2_KEY_DIR: keyDirWith(pem),
  });
  const orchestratorPort = Number(
    (await b.line(/^jr2\.harness action=ready listener=orchestrator port=(\d+) tls=mutual$/))[1],
  );
  const { keys, health } = await portsOf(b);

  // The sockets: the keys port and 8443 on each address, /healthz on loopback; nothing else, so no
  // old pod app and no guest listener (the Instance Harness has no Sandbox).
  assert.deepEqual(
    listening(b.proc.pid!),
    [`0.0.0.0:${keys}`, `0.0.0.0:${orchestratorPort}`, `127.0.0.1:${health}`].sort(),
  );

  // The keys port answers the given key, and 404 to each other request: the Harness's app is not there.
  const answered = await get(keys, "/keys");
  assert.equal(answered.status, 200);
  assert.deepEqual(JSON.parse(answered.body), { harness: own.publicKey });
  for (const path of ["/agents", "/echo", "/exec/x", "/healthz", "/keys/x"]) {
    assert.equal((await get(keys, path)).status, 404, path);
  }
  assert.equal((await get(health, "/healthz")).status, 204);

  // 8443: no certificate and another key get no HTTP answer; the Orchestrator's key gets the app.
  assert.doesNotMatch(await noCertificate(orchestratorPort), /HTTP\//);
  const other = pinnedFetch({ own: makeKeyCert(), peerKey: own.publicKey });
  await assert.rejects(other(`https://127.0.0.1:${orchestratorPort}/agents`), (err: unknown) => {
    assert.ok(isKeyRefusal(err), String(err));
    return true;
  });
  const right = pinnedFetch({ own: orchestrator, peerKey: own.publicKey });
  const res = await right(`https://127.0.0.1:${orchestratorPort}/agents/coder/i1?view=history`);
  await res.body?.cancel();
  // The Harness's app answers a request with the right key and no bearer: it holds no such
  // conversation (404), and it does not ask for a bearer (401).
  assert.equal(res.status, 404);
  b.proc.kill("SIGKILL");
});

for (const [what, value] of [
  ["no", undefined],
  ["a bad", "not-a-key"],
] as const) {
  test(`${what} JR2_ORCHESTRATOR_KEY: the Harness exits 1 and says why, and listens on nothing`, async () => {
    const b = boot({
      JR2_PLACEMENT: "instance",
      ...(value !== undefined ? { JR2_ORCHESTRATOR_KEY: value } : {}),
      JR2_ORCHESTRATOR_ADDR: "127.0.0.1:9443",
      JR2_KEY_DIR: keyDirWith(
        generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      ),
    });
    assert.equal(await b.exited, 1);
    assert.ok(
      b.lines.some((l) =>
        /^jr2\.harness action=refuse error="JR2_ORCHESTRATOR_KEY is not set, or it is not 32 raw bytes/.test(l),
      ),
      b.lines.join("\n"),
    );
    assert.ok(!b.lines.some((l) => /^jr2\.harness action=(serve|ready) /.test(l)), "nothing was served");
  });
}

test("a Sandbox's Harness: its key and /keys first, then the guest agent, then 8443; the Agents' env is the guest agent's", async () => {
  const orchestrator = makeKeyCert();
  const value = randomBytes(24).toString("base64url");
  // A fake loopback of `proxy`: the Harness withdraws each token of a guest harness's Turn there
  // before it admits a Turn (W2b, ADR-0086).
  const proxySeen: string[] = [];
  // It answers late: the Harness waits for the answer before it opens 8443.
  let proxyAnswered = false;
  const proxy = createServer((req, res) => {
    proxySeen.push(`${req.method} ${req.url}`);
    setTimeout(() => {
      proxyAnswered = true;
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    }, 300);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  after(() => new Promise((resolve) => proxy.close(resolve)));
  const b = boot({
    JR2_PROXY_LOOPBACK: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    JR2_PLACEMENT: "ws-test",
    JR2_ORCHESTRATOR_KEY: orchestrator.publicKey,
    JR2_ORCHESTRATOR_ADDR: "127.0.0.1:9443",
    JR2_KEY_DIR: mkdtempSync(join(tmpdir(), "jr2-cm-key-")),
    JR2_GUEST_VALUE: value,
  });
  const guestPort = Number((await b.line(/^jr2\.harness action=wait listener=guest-agent port=(\d+) /))[1]);
  const { keys, health } = await portsOf(b);

  // Before the guest agent: the key is served, the Harness is not ready, and 8443 is not open.
  const key = (JSON.parse((await get(keys, "/keys")).body) as { harness: string }).harness;
  assert.equal((await get(health, "/healthz")).status, 503);
  assert.deepEqual(listening(b.proc.pid!), [`0.0.0.0:${guestPort}`, `0.0.0.0:${keys}`, `127.0.0.1:${health}`].sort());

  // The guest agent pins the key that /keys gave, and gives the Workspace object's value.
  const guard = mkdtempSync(join(tmpdir(), "jr2-cm-guard-"));
  const guest = spawn(testGuestBinary(), [], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: guard,
      TMPDIR: guard,
      FROM_THE_GUEST: "the Sandbox's env",
      JR2_GUEST_CGROUP: join(guard, "cgroup"),
      JR2_GUEST_SHM: join(guard, "shm"),
      ...guestProbeEnv(),
      JR2_GUEST_HARNESS: `127.0.0.1:${guestPort}`,
      JR2_GUEST_HARNESS_KEY: key,
      JR2_GUEST_HARNESS_VALUE: value,
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  live.add(guest);
  const orchestratorPort = Number(
    (await b.line(/^jr2\.harness action=ready listener=orchestrator port=(\d+) tls=mutual$/))[1],
  );
  assert.deepEqual(proxySeen, ["DELETE /_jr2/guest-turns"], "the tokens were withdrawn before 8443 opened");
  assert.ok(proxyAnswered, "the Harness waited for proxy's answer before it opened 8443");
  assert.equal((await get(health, "/healthz")).status, 204);
  assert.deepEqual(
    listening(b.proc.pid!),
    [`0.0.0.0:${guestPort}`, `0.0.0.0:${keys}`, `0.0.0.0:${orchestratorPort}`, `127.0.0.1:${health}`].sort(),
  );

  // 8443 refuses another key; with the Orchestrator's key, an exec runs in the Sandbox, through the
  // guest agent, with the guest agent's env, which the Harness's own env does not hold.
  assert.doesNotMatch(await noCertificate(orchestratorPort), /HTTP\//);
  await assert.rejects(
    pinnedFetch({ own: makeKeyCert(), peerKey: key })(`https://127.0.0.1:${orchestratorPort}/`),
    (err: unknown) => isKeyRefusal(err),
  );
  const call = pinnedFetch({ own: orchestrator, peerKey: key });
  const base = `https://127.0.0.1:${orchestratorPort}`;
  const started = await call(`${base}/exec/e1`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      argv: ["sh", "-c", 'printf "%s" "$FROM_THE_GUEST"'],
      cwd: "/",
      timeoutMs: 10_000,
      tail: 1000,
    }),
  });
  assert.equal(started.status, 201, await started.text());
  let read: { state: string; output?: { tail?: string } } = { state: "running" };
  for (let i = 0; i < 20 && read.state !== "settled"; i++) {
    const r = await call(`${base}/exec/e1?live=long-poll`);
    read = (await r.json()) as typeof read;
  }
  assert.equal(read.state, "settled");
  assert.equal(read.output?.tail, "the Sandbox's env");
  assert.equal(process.env.FROM_THE_GUEST, undefined);
  b.proc.kill("SIGKILL");
  guest.kill("SIGKILL");
});
