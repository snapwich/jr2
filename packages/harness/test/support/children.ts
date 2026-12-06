// The tests' confiner and spawner (ADR-0076, ADR-0077): the real `effector` binary, built from this
// checkout with Go, so every test that starts a process of the Harness or does a file tool's I/O
// does it through the real spawner, in a Landlock domain on the host's kernel, as a pod does. There
// is no unconfined branch to test against: a host without Go or without Landlock fails these tests,
// loudly.
//
// With `JR2_TEST_GUEST=1`, the spawner of each `testChildren` is the guest agent instead (ADR-0084):
// `jr2-guest`, built from this checkout, started here as a local process that dials a guest
// listener on 127.0.0.1 over TLS. There is no Landlock domain then: a test that asserts a denied
// path skips in that mode (`GUEST_MODE`), and says why.

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { childPolicy, type ChildPolicy } from "../../src/children.ts";
import { GuestListener, GuestTransport } from "../../src/guest-listener.ts";
import { makeKeyCert } from "../../src/key-cert.ts";

/** True when this run's spawners are the guest agent (`JR2_TEST_GUEST=1`), with no Landlock domain. */
export const GUEST_MODE = process.env.JR2_TEST_GUEST === "1";

const EFFECTOR_MODULE = join(dirname(fileURLToPath(import.meta.url)), "../../../../effector");

const built = new Map<string, string>();

/** The effector binary, built once for this test process (Go's build cache makes a rebuild fast). */
export function testConfiner(): string {
  return goBuild("effector");
}

/** The guest agent's binary, `jr2-guest`, built once for this test process. */
export function testGuestBinary(): string {
  return goBuild("jr2-guest");
}

function goBuild(name: string): string {
  const done = built.get(name);
  if (done !== undefined) return done;
  const dir = mkdtempSync(join(tmpdir(), `jr2-${name}-`));
  const out = join(dir, `${name}.tmp`);
  try {
    execFileSync("go", ["build", "-o", out, `./cmd/${name}`], {
      cwd: EFFECTOR_MODULE,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const e = err as { stderr?: Buffer; message: string };
    throw new Error(
      `these tests need ${name}, built with Go from ${EFFECTOR_MODULE}: ${e.stderr?.toString() || e.message}`,
    );
  }
  const bin = join(dir, name);
  renameSync(out, bin);
  built.set(name, bin);
  return bin;
}

/** Every guest agent that this test process started and has not killed: killed at its exit. */
const guests = new Set<ReturnType<typeof spawn>>();
process.on("exit", () => {
  for (const g of guests) g.kill("SIGKILL");
});

/**
 * A guest transport for a test (ADR-0084): a guest listener on 127.0.0.1 with a new key, and
 * `jr2-guest` started here, which dials it. The guest agent is killed when the transport closes
 * and when this test process exits.
 */
export function testGuestTransport(): GuestTransport {
  const keyCert = makeKeyCert();
  const value = randomBytes(24).toString("base64url");
  const listener = new GuestListener({ keyPem: keyCert.keyPem, certPem: keyCert.certPem, value });
  const transport = new GuestTransport(listener);
  const bin = testGuestBinary();
  let guest: ReturnType<typeof spawn> | undefined;
  let closed = false;
  const kill = () => {
    if (guest === undefined) return;
    guests.delete(guest);
    guest.kill("SIGKILL");
  };
  void listener.listening.then(({ port }) => {
    if (closed) return;
    guest = spawn(bin, [], {
      env: { JR2_GUEST_HARNESS: `127.0.0.1:${port}`, JR2_GUEST_HARNESS_KEY: keyCert.publicKey, JR2_GUEST_VALUE: value },
      stdio: ["ignore", "ignore", process.env.JR2_TEST_GUEST_LOG === "1" ? "inherit" : "ignore"],
    });
    guest.unref();
    guests.add(guest);
  });
  const close = transport.close.bind(transport);
  transport.close = () => {
    closed = true;
    close();
    kill();
  };
  return transport;
}

let deniedRoot: string | undefined;

/**
 * A new folder for the domain to be denied, as `/run/jr2` is in a pod, NOT under the run's TMPDIR.
 * The rules give a right to each folder beside a denied path and beside each folder above it, as
 * they stand when the spawner starts (ADR-0076): a folder made later directly in a folder ABOVE a
 * denied path has no rule. The tests make their fixtures in TMPDIR all the time, so TMPDIR may not
 * be above a denied path. The folders are removed when the test process exits.
 */
export function deniedDir(prefix = "denied-"): string {
  if (deniedRoot === undefined) {
    deniedRoot = mkdtempSync(join(dirname(tmpdir()), `${basename(tmpdir())}-denied-`));
    const root = deniedRoot;
    process.on("exit", () => rmSync(root, { recursive: true, force: true }));
  }
  return mkdtempSync(join(deniedRoot, prefix));
}

/**
 * A domain over a test's own folders: a HOME and a TMPDIR of its own unless it names them, and a
 * folder of its own that stands for `/run/jr2` (`deniedDir`), denied with each of `deny`. `standIns` and
 * `granted` are the held secrets and the `workspace()`'s grant; `control` the control Stand-in,
 * which the domain never gets; `read` the folders in a denied path that it only reads; `env` more of the container's start env. `work` and `repos` are
 * made when the test names none, and need no rule: the domain reaches every path but the denied.
 */
export function testChildren(
  opts: {
    work?: string;
    repos?: string;
    home?: string;
    tmp?: string;
    standIns?: ReadonlyMap<string, string>;
    granted?: readonly string[];
    control?: string;
    deny?: readonly string[];
    /** Folders in a path of `deny` that the domain reads and does not write (`OUTPUT_DIR` in a pod). */
    read?: readonly string[];
    env?: Record<string, string>;
  } = {},
): ChildPolicy {
  const root = mkdtempSync(join(tmpdir(), "jr2-children-"));
  const at = (name: string, given?: string) => {
    if (given !== undefined) return given;
    const p = join(root, name);
    mkdirSync(p, { recursive: true });
    return p;
  };
  at("work", opts.work);
  at("repos", opts.repos);
  return childPolicy({
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: at("home", opts.home),
      TMPDIR: at("tmp", opts.tmp),
      ...(opts.granted ? { JR2_GRANTED_SECRETS: opts.granted.join(",") } : {}),
      ...opts.env,
    },
    confiner: testConfiner(),
    standIns: opts.standIns ?? new Map(),
    control: opts.control,
    deny: [deniedDir("run-jr2-"), ...(opts.deny ?? [])],
    read: opts.read ?? [],
    ...(GUEST_MODE ? { transport: testGuestTransport() } : {}),
  });
}
