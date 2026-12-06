// `jr2 workspace ls | shell | forward | rm` (ADR-0009, ADR-0012, ADR-0021): over the Workspace objects
// and kube alone, with a fake cluster. A handle is `<run-prefix>/<path>` or the object's name; whether
// a run holds a Workspace is the Lease's hold mark, and a passed shutdown time is read on the server's
// clock. Each object is hostile data: read by its shape, printed with no control character.

import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { connect, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.ts";
import { USER_SHELL, workspace } from "../src/commands/workspace.ts";
import type { Io } from "../src/output.ts";
import {
  matchHandle,
  rowOf,
  rowsOf,
  shellEntry,
  WorkspaceChangedError,
  relayEntry,
  type RelayConnection,
  type WorkspaceKube,
  type WorkspaceRow,
} from "../src/workspaces.ts";
import { workspaceLabel } from "@jr2/orchestrator/internal";

const NOW = Date.parse("2026-11-06T12:00:00Z");
const RUN_A = "0b6c2f1e-1111-4222-8333-444455556666";
const RUN_B = "0b6c9999-1111-4222-8333-444455556666";

/** The end that a Lease which renewed a minute ago set (ADR-0001). */
const FRESH = "2026-11-06T12:29:00Z";

type WorkspaceObject = {
  metadata: Record<string, unknown> & { name: string; annotations?: Record<string, string> };
  spec: Record<string, unknown>;
  status?: Record<string, unknown>;
};

/** A Workspace object as the Orchestrator and the operator write it (workspace_types.go). */
function ws(
  name: string,
  runId: string,
  path: string,
  notes: Record<string, string>,
  user = false,
  shutdownTime = FRESH,
  status: Record<string, unknown> = {},
): WorkspaceObject {
  const containers = [
    { name: "sandbox", ready: true, restarts: 0 },
    ...(user ? [{ name: "user", ready: true, restarts: 0 }] : []),
  ];
  return {
    metadata: {
      name,
      uid: `uid-${name}`,
      resourceVersion: `rv-${name}`,
      creationTimestamp: "2026-11-06T11:00:00Z",
      labels: { "jr2.dev/run": runId, "jr2.dev/workspace": workspaceLabel(path) },
      annotations: { ...notes },
    },
    spec: { assembly: "0123456789ab", workspace: "w1", run: runId, path, shutdownTime },
    status: { phase: "Ready", sandbox: { name, pod: { name, ready: true, containers } }, ...status },
  };
}

const OBJECTS = [
  ws("ws-live", RUN_A, "ws", { "jr2.dev/hold": "held" }, true),
  ws("ws-ended", RUN_B, "ws", { "jr2.dev/hold": "released" }),
  ws("ws-lapsed", RUN_B, "review/ws", { "jr2.dev/hold": "held" }, false, "2026-11-06T11:59:00Z"),
  ws("ws-nomark", RUN_B, "other", {}),
];

const row = (o: unknown): WorkspaceRow => {
  const r = rowOf(o, NOW);
  assert.ok(r, "the object reads as a row");
  return r;
};

class FakeKube implements WorkspaceKube {
  deleted: string[] = [];
  /** The resourceVersion each delete named. */
  versions: Array<string | undefined> = [];
  /** The uid each delete named. */
  uids: Array<string | undefined> = [];
  /** A CR that a run placed again after `list`: its delete answers 409. */
  changed = new Set<string>();
  execs: Array<{ pod: string; container: string; argv: readonly string[]; tty: boolean }> = [];
  relays: Array<{ pod: string; port: number; closed: boolean; end: (code: number, said?: string) => void }> = [];
  /** What each fake relay sends first, as the port would. */
  greeting = "";
  execCode = 0;
  async context() {
    return "kind-jr2";
  }
  async list() {
    return { items: OBJECTS as unknown[], serverNow: NOW };
  }
  async delete(opts: { name: string; uid?: string; resourceVersion?: string }) {
    if (this.changed.has(opts.name)) throw new WorkspaceChangedError(opts.name);
    this.deleted.push(opts.name);
    this.versions.push(opts.resourceVersion);
    this.uids.push(opts.uid);
  }
  async exec(opts: { pod: string; container: string; argv: readonly string[]; tty: boolean }) {
    this.execs.push({ pod: opts.pod, container: opts.container, argv: opts.argv, tty: opts.tty });
    return this.execCode;
  }
  /** A relay that echoes what it gets, after the greeting; it ends on `end` or on `close`. */
  relay(opts: { pod: string; port: number }): RelayConnection {
    const echo = new PassThrough();
    let end: (v: { code: number; said: string }) => void = () => {};
    const ended = new Promise<{ code: number; said: string }>((r) => (end = r));
    let over = false;
    const row = {
      pod: opts.pod,
      port: opts.port,
      /** Killed while it ran: a close after its end kills nothing. */
      closed: false,
      end: (code: number, said = "") => {
        over = true;
        echo.end();
        end({ code, said });
      },
    };
    this.relays.push(row);
    if (this.greeting) echo.write(this.greeting);
    return {
      input: echo,
      output: echo,
      ended,
      close: () => {
        if (over) return;
        row.closed = true;
        row.end(143);
      },
    };
  }
}

function mkIo(kube: WorkspaceKube): { io: Io; out: () => string; err: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    env: {},
    cwd: "/",
    workspaces: kube,
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

test("the workspace label is a selector form of the path: legal characters, ≤63, a hash when cut", () => {
  assert.equal(workspaceLabel("review/ws"), "review-ws");
  assert.equal(workspaceLabel("pool/item #7/ws"), "pool-item--7-ws");
  const long = workspaceLabel(`${"a".repeat(80)}/ws`);
  assert.ok(long.length <= 63 && /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(long), long);
  assert.notEqual(long, workspaceLabel(`${"a".repeat(80)}/wz`));
});

test("a row's hold: the mark, a passed shutdown time on the server's clock, or unknown", () => {
  assert.deepEqual(
    OBJECTS.map((c) => row(c).hold),
    ["held", "released", "idle", "unknown"],
  );
  assert.equal(rowOf(OBJECTS[2]!, undefined)?.hold, "held", "no server clock: no shutdown time is read");
});

test("a handle: the object's name, <name>.jr2, or <run-prefix>/<path>; a short prefix can match two", () => {
  const rows = rowsOf(OBJECTS, NOW);
  assert.deepEqual(
    matchHandle(rows, "ws-live").map((r) => r.name),
    ["ws-live"],
  );
  assert.deepEqual(
    matchHandle(rows, "ws-live.jr2").map((r) => r.name),
    ["ws-live"],
  );
  assert.deepEqual(
    matchHandle(rows, "0b6c9/review/ws").map((r) => r.name),
    ["ws-lapsed"],
  );
  assert.deepEqual(
    matchHandle(rows, "0b6c/ws").map((r) => r.name),
    ["ws-live", "ws-ended"],
  );
});

test("the phase is the operator's: Lost with its reason, Refused with its message, Terminating while deleted, Pending when none is written", () => {
  const base = ws("ws-p", RUN_A, "ws", {});
  assert.equal(row(base).phase, "Ready");
  assert.equal(row({ ...base, status: {} }).phase, "Pending");
  assert.equal(row({ ...base, status: { phase: "Serving" } }).phase, "Pending", "a phase not of the CRD is none");
  assert.equal(
    row({ ...base, metadata: { ...base.metadata, deletionTimestamp: "2026-11-06T11:59:00Z" } }).phase,
    "Terminating",
  );
  const lost = row({
    ...base,
    status: { phase: "Lost", lost: { pod: "sandbox", name: "ws-p", reason: "PodDeleted", at: "2026-11-06T11:59:00Z" } },
  });
  assert.deepEqual([lost.phase, lost.reason], ["Lost", "PodDeleted"]);
  const refused = row({
    ...base,
    status: { phase: "Refused", message: "no Workspace w1 in jr2-converged-0123456789ab" },
  });
  assert.deepEqual([refused.phase, refused.reason], ["Refused", "no Workspace w1 in jr2-converged-0123456789ab"]);
});

test("an object is hostile data: a control character is not printed, a name that is not a DNS label is no row, and the status chooses no container", () => {
  const evil = ws("ws-evil", RUN_A, "a\u001b[2Jb", {});
  assert.equal(row(evil).path, "a\uFFFD[2Jb");
  assert.equal(rowOf({ ...evil, metadata: { ...evil.metadata, name: "--context=other" } }, NOW), undefined);
  assert.equal(rowOf({ ...evil, metadata: { ...evil.metadata, name: 7 } }, NOW), undefined);
  assert.equal(rowOf("not an object", NOW), undefined);
  // A status that names another Sandbox pod changes nothing: the pod is the object's own name.
  const lying = row({ ...evil, status: { phase: "Ready", sandbox: { name: "ws-live" } } });
  assert.equal(lying.name, "ws-evil");
  assert.equal(lying.user, false, "a User Container is what the status's pod lists, not a name it gives");
});

test("an object with no path prints <run-prefix>/<name>, and that handle names it", () => {
  const old = ws("ws-old", RUN_A, "", {});
  delete old.spec["path"];
  const r = row(old);
  assert.equal(r.handle, "0b6c2f1e/ws-old");
  assert.deepEqual(
    matchHandle([r, ...rowsOf(OBJECTS, NOW)], r.handle).map((x) => x.name),
    ["ws-old"],
  );
});

test("jr2 workspace ls lists every Workspace with its run's hold; [run] keeps one run's; --json", async () => {
  const kube = new FakeKube();
  const { io, out } = mkIo(kube);
  assert.equal(await main(["workspace", "ls", "-n", "inst"], io), 0);
  const lines = out().trim().split("\n");
  assert.match(lines[0]!, /^WORKSPACE\s+NAME\s+PHASE\s+AGE\s+RUN$/);
  assert.match(out(), /0b6c2f1e\/ws\s+ws-live\s+Ready\s+60m\s+held/);
  assert.match(out(), /0b6c9999\/review\/ws\s+ws-lapsed\s+Ready\s+60m\s+idle/);

  const json = mkIo(kube);
  assert.equal(await main(["workspace", "ls", "0b6c2", "--json", "-n", "inst"], json.io), 0);
  const { workspaces } = JSON.parse(json.out()) as { workspaces: { name: string }[] };
  assert.deepEqual(
    workspaces.map((w) => w.name),
    ["ws-live"],
  );
});

test("jr2 workspace rm removes a released or idle Workspace, and refuses a held one: cancel the run first", async () => {
  const kube = new FakeKube();
  for (const handle of ["ws-ended", "ws-lapsed"]) {
    const { io } = mkIo(kube);
    assert.equal(await main(["workspace", "rm", handle, "-n", "inst"], io), 0);
  }
  assert.deepEqual(kube.deleted, ["ws-ended", "ws-lapsed"]);
  assert.deepEqual(kube.versions, ["rv-ws-ended", "rv-ws-lapsed"], "each delete names the version it read");
  assert.deepEqual(kube.uids, ["uid-ws-ended", "uid-ws-lapsed"], "and the object it read");
  for (const handle of ["0b6c2f/ws", "ws-nomark"]) {
    const { io, err } = mkIo(kube);
    assert.equal(await main(["workspace", "rm", handle, "-n", "inst"], io), 1);
    assert.match(err(), /is not removed: .* — cancel the run first \(`jr2 send 0b6c\S+ --event CANCEL`\)/);
  }
  assert.deepEqual(kube.deleted, ["ws-ended", "ws-lapsed"], "nothing held is deleted");

  const { io, err } = mkIo(kube);
  assert.equal(await main(["workspace", "rm", "0b6c/ws", "-n", "inst"], io), 1);
  assert.match(err(), /"0b6c\/ws" names 2 Workspaces — give more of the run id:/);
});

test("jr2 workspace rm does not remove a Workspace that changed after it was read: a run may hold it again", async () => {
  const kube = new FakeKube();
  kube.changed.add("ws-ended"); // a re-invoke placed the same name between the list and the delete
  const { io, err } = mkIo(kube);
  assert.equal(await main(["workspace", "rm", "ws-ended", "-n", "inst"], io), 1);
  assert.match(err(), /is not removed: it changed after it was read, so a run may hold it again/);
  assert.deepEqual(kube.deleted, []);
});

test("jr2 workspace shell runs the guest agent's own program in the sandbox container; -- runs one command; --user is -c user", async () => {
  const kube = new FakeKube();
  const { io } = mkIo(kube);
  assert.equal(await main(["workspace", "shell", "ws-live", "-n", "inst"], io), 0);
  assert.equal(await main(["workspace", "shell", "ws-live", "-n", "inst", "--", "git", "status"], io), 0);
  assert.equal(await main(["workspace", "shell", "ws-live", "--user", "-n", "inst"], io), 0);
  assert.deepEqual(kube.execs, [
    { pod: "ws-live", container: "sandbox", argv: ["/opt/jr2/bin/jr2-guest", "shell"], tty: true },
    {
      pod: "ws-live",
      container: "sandbox",
      argv: ["/opt/jr2/bin/jr2-guest", "shell", "--", "git", "status"],
      tty: false,
    },
    { pod: "ws-live", container: "user", argv: USER_SHELL, tty: true },
  ]);
  assert.deepEqual(shellEntry([]), ["/opt/jr2/bin/jr2-guest", "shell"]);

  const none = mkIo(kube);
  assert.equal(await main(["workspace", "shell", "ws-ended", "--user", "-n", "inst"], none.io), 1);
  assert.match(none.err(), /has no User Container/);

  kube.execCode = 127;
  const noShell = mkIo(kube);
  assert.equal(await main(["workspace", "shell", "ws-live", "--user", "-n", "inst"], noShell.io), 127);
  assert.match(noShell.err(), /has no sh: give it a shell, or name a command after --/);
});

/** A connection to `address`, with what it has read so far. */
async function dial(address: string): Promise<{ socket: Socket; read: () => string }> {
  const [host, port] = address.split(":");
  const socket = connect({ host: host!, port: Number(port) });
  let got = "";
  socket.on("data", (d: Buffer) => (got += d.toString()));
  await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject));
  return { socket, read: () => got };
}

async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 1500 && !ok(); i++) await sleep(10);
  assert.ok(ok(), what);
}

test("jr2 workspace forward prints a local address, and carries each connection to it through its own relay to the port in the pod; it holds the port until it is ended", async () => {
  const kube = new FakeKube();
  const { io, out, err } = mkIo(kube);
  let end = () => {};
  const done = workspace(["forward", "0b6c2f/ws", "8080", "-n", "inst"], io, {
    onSignals: (close) => ((end = close), () => {}),
  });
  await until("forward printed its address", () => /^127\.0\.0\.1:\d+\n$/.test(out()));
  const address = out().trim();
  assert.match(err(), /forwarding 127\.0\.0\.1:\d+ → 0b6c2f1e\/ws:8080 — Ctrl-C ends it/);

  // Three connections at once: three relays, each its own, each carrying its own bytes.
  const conns = await Promise.all([dial(address), dial(address), dial(address)]);
  await until("three relays", () => kube.relays.length === 3);
  conns.forEach((c, i) => c.socket.write(`ping ${i}`));
  for (const [i, c] of conns.entries()) await until(`connection ${i} got its echo`, () => c.read() === `ping ${i}`);
  assert.deepEqual(
    kube.relays.map((r) => [r.pod, r.port]),
    [
      ["ws-live", 8080],
      ["ws-live", 8080],
      ["ws-live", 8080],
    ],
  );

  // A relay that fails says why, and ends its local connection alone; the forward holds.
  const closed = new Promise<void>((r) => conns[0]!.socket.once("close", () => r()));
  kube.relays[0]!.end(1, "jr2-guest relay: dial tcp 127.0.0.1:8080: connect: connection refused");
  await closed;
  assert.match(err(), /a connection to 0b6c2f1e\/ws:8080 failed: jr2-guest relay: dial tcp .* connection refused/);
  conns[1]!.socket.write("+");
  await until("the other connections live on", () => conns[1]!.read() === "ping 1+");

  // The end of the forward ends each relay that still runs.
  end();
  assert.equal(await done, 0);
  assert.deepEqual(
    kube.relays.map((r) => r.closed),
    [false, true, true],
  );
  for (const c of conns) c.socket.destroy();
});

test("jr2 workspace forward --stdio carries one connection on stdin and stdout through one relay, <name>.jr2 as ssh's %h, and says why one fails", async () => {
  const kube = new FakeKube();
  kube.greeting = "SSH-2.0-server\n";
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let seen = "";
  stdout.on("data", (d: Buffer) => (seen += d.toString()));
  const done = workspace(["forward", "ws-live.jr2", "22", "--stdio", "-n", "inst"], mkIo(kube).io, {
    pipe: { stdin, stdout },
    onSignals: () => () => {},
  });
  await until("the greeting came out", () => seen === "SSH-2.0-server\n");
  stdin.write("SSH-2.0-client\n");
  await until("stdin reached the relay", () => seen.endsWith("SSH-2.0-client\n"));
  kube.relays[0]!.end(0);
  assert.equal(await done, 0);
  assert.deepEqual(
    kube.relays.map((r) => [r.pod, r.port]),
    [["ws-live", 22]],
  );

  const failed = mkIo(kube);
  const refused = workspace(["forward", "ws-live", "22", "--stdio", "-n", "inst"], failed.io, {
    pipe: { stdin: new PassThrough(), stdout: new PassThrough() },
    onSignals: () => () => {},
  });
  await until("a second relay", () => kube.relays.length === 2);
  kube.relays[1]!.end(1, 'Error from server (NotFound): pods "ws-live" not found');
  assert.equal(await refused, 1);
  assert.match(failed.err(), /the forward to 0b6c2f1e\/ws:22 failed: Error from server \(NotFound\)/);
});

/** `promise`, or a failure that names `what` when it does not settle in `ms`: a wait that cannot
 * hang the file. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: not in ${ms / 1000} s`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

test("jr2 workspace forward closes a local connection when its relay ends, also when the client keeps its half open", async () => {
  const kube = new FakeKube();
  const { io, out } = mkIo(kube);
  let end = () => {};
  const done = workspace(["forward", "ws-live", "8080", "-n", "inst"], io, {
    onSignals: (close) => ((end = close), () => {}),
  });
  const clients: Socket[] = [];
  try {
    await until("forward printed its address", () => /^127\.0\.0\.1:\d+\n$/.test(out()));
    const [host, port] = out().trim().split(":");
    // A client that never ends its half: it does not answer the relay's end with one of its own.
    for (const [i, code] of [0, 1].entries()) {
      const socket = connect({ host: host!, port: Number(port), allowHalfOpen: true });
      clients.push(socket);
      socket.on("error", () => {});
      await within(
        new Promise<void>((resolve) => socket.once("connect", resolve)),
        15_000,
        `relay ended ${code}: the client connects`,
      );
      await until("a relay", () => kube.relays.length === i + 1);
      const ended = new Promise<void>((r) => socket.once("end", () => r()));
      const closed = new Promise<void>((r) => socket.once("close", () => r()));
      kube.relays[i]!.end(code, code ? "jr2-guest relay: dial tcp 127.0.0.1:8080: connect: connection refused" : "");
      await within(ended, 15_000, `relay ended ${code}: the client gets the end of the local connection`);
      // Nothing can carry a write now: the local end is closed, so the client gets a reset.
      const writes = setInterval(() => socket.write("late"), 20);
      try {
        await within(
          closed,
          15_000,
          `relay ended ${code}: the local connection closes while the client keeps its half open`,
        );
      } finally {
        clearInterval(writes);
      }
    }
  } finally {
    // The forward ends also when an assertion failed, so the file does not hang on its port.
    for (const socket of clients) socket.destroy();
    end();
  }
  assert.equal(await within(done, 15_000, "the forward ends"), 0);
});

test("jr2 workspace forward --stdio ends its relay when stdout fails, as when ssh closed it, and does not crash", async () => {
  const kube = new FakeKube();
  const stdout = new PassThrough();
  const { io, err } = mkIo(kube);
  const done = workspace(["forward", "ws-live", "22", "--stdio", "-n", "inst"], io, {
    pipe: { stdin: new PassThrough(), stdout },
    onSignals: () => () => {},
  });
  try {
    await until("a relay", () => kube.relays.length === 1);
    stdout.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    assert.equal(
      await within(done, 15_000, "the forward ends when stdout fails"),
      0,
      "the reader of the connection went: its end, not a failure",
    );
    assert.equal(kube.relays[0]!.closed, true, "the relay was ended");
    assert.doesNotMatch(err(), /failed/);
  } finally {
    // The relay ends also when an assertion failed, so the forward does not stay pending.
    for (const relay of kube.relays) relay.end(143);
  }
});

/** A fake `kubectl` on PATH for the real binary: it lists one Workspace object, and each exec writes its pid and
 * argv to `execs`, then echoes stdin to stdout until it is ended, as a relay to an echo port. */
async function fakeKubectl(dir: string): Promise<string> {
  const execs = join(dir, "execs");
  const list = JSON.stringify({ items: [OBJECTS[0]] });
  await writeFile(
    join(dir, "kubectl"),
    `#!/bin/sh
case "$*" in
  *" exec "*) echo "$$ $*" >> ${execs}; exec cat ;;
  *" get "*) printf '%s' '${list}' ;;
  *) echo kind-jr2 ;;
esac
`,
    { mode: 0o755 },
  );
  return execs;
}

async function dead(pid: number): Promise<boolean> {
  for (let i = 0; i < 750; i++) {
    try {
      process.kill(pid, 0);
      await sleep(20);
    } catch {
      return true;
    }
  }
  return false;
}

for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const) {
  test(`a ${signal} to \`workspace forward\` ends each kubectl exec that it holds, and the verb exits as the signal would`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "jr2-fwd-sig-"));
    try {
      const execs = await fakeKubectl(dir);
      const bin = fileURLToPath(new URL("../bin/jr2.js", import.meta.url));
      const child = spawn(process.execPath, [bin, "workspace", "forward", "ws-live", "8080", "-n", "inst"], {
        cwd: dir,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
      await until("forward printed its address", () => /127\.0\.0\.1:\d+/.test(out));
      const conns = await Promise.all([dial(out.trim()), dial(out.trim())]);
      conns.forEach((c, i) => c.socket.write(`hi ${i}`));
      for (const [i, c] of conns.entries()) await until(`connection ${i} echoed`, () => c.read() === `hi ${i}`);
      const lines = (await readFile(execs, "utf8")).trim().split("\n");
      assert.equal(lines.length, 2, "one kubectl exec for each connection");
      for (const line of lines) {
        assert.ok(line.endsWith(` exec -i -c sandbox ws-live -- ${relayEntry(8080).join(" ")}`), line);
      }
      child.kill(signal);
      assert.equal(await exited, 128 + osConstants.signals[signal], `the verb exits as ${signal} would have ended it`);
      for (const line of lines)
        assert.ok(await dead(Number(line.split(" ")[0])), "each kubectl exec ended with the verb");
      for (const c of conns) c.socket.destroy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("a SIGHUP to `workspace forward --stdio` (ssh ends its ProxyCommand so) ends its kubectl exec too", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-fwd-hup-"));
  try {
    const execs = await fakeKubectl(dir);
    const bin = fileURLToPath(new URL("../bin/jr2.js", import.meta.url));
    const child = spawn(process.execPath, [bin, "workspace", "forward", "ws-live.jr2", "22", "--stdio", "-n", "inst"], {
      cwd: dir,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    child.stdin.write("SSH-2.0-client\n");
    await until("stdin came back through the relay", () => out === "SSH-2.0-client\n");
    const line = (await readFile(execs, "utf8")).trim();
    assert.ok(line.endsWith(` exec -i -c sandbox ws-live -- ${relayEntry(22).join(" ")}`), line);
    child.kill("SIGHUP");
    assert.equal(await exited, 129, "the verb exits as SIGHUP would have ended it");
    assert.ok(await dead(Number(line.split(" ")[0])), "the kubectl exec ended with the verb");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("`workspace forward --stdio` ends when its connection ends, also while stdin stays open", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jr2-fwd-end-"));
  try {
    const execs = join(dir, "execs");
    const list = JSON.stringify({ items: [OBJECTS[0]] });
    // The port answers and closes, as an sshd does at the end of a session.
    await writeFile(
      join(dir, "kubectl"),
      `#!/bin/sh
case "$*" in
  *" exec "*) echo "$$" >> ${execs}; echo bye ;;
  *" get "*) printf '%s' '${list}' ;;
  *) echo kind-jr2 ;;
esac
`,
      { mode: 0o755 },
    );
    const bin = fileURLToPath(new URL("../bin/jr2.js", import.meta.url));
    const child = spawn(process.execPath, [bin, "workspace", "forward", "ws-live", "22", "--stdio", "-n", "inst"], {
      cwd: dir,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    const code = await Promise.race([exited, sleep(10_000).then(() => "still running")]);
    assert.equal(code, 0, "the verb ended with its connection");
    assert.equal(out, "bye\n");
    child.kill();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
