// The tests' confiner and spawner (ADR-0076, ADR-0077): the real `effector` binary, built from this
// checkout with Go, so every test that starts a process of the Harness or does a file tool's I/O
// does it through the real spawner, in a Landlock domain on the host's kernel, as a pod does. There
// is no unconfined branch to test against: a host without Go or without Landlock fails these tests,
// loudly.
//
// With `JR2_TEST_GUEST=1`, the spawner of each `testChildren` is the guest agent instead (ADR-0084):
// `jr2-guest`, built from this checkout, started here as a local process that dials a guest
// listener on 127.0.0.1 over TLS. There is no Landlock domain then: a test that asserts a denied
// path skips in that mode (`GUEST_MODE`), and says why. In that mode the guest agent shares this
// process's files, so a place where the Harness touches a Sandbox path itself still works.
//
// The apart rig (`apartChildren`) does not share them (ADR-0084): it starts `jr2-guest` under
// `unshare` in user, mount and pid namespaces of its own, with a tmpfs mounted over a folder (the
// apart root). The files under it exist in the guest agent's view alone; on this process's side the
// same path is an empty folder, and the guest agent's pids are not this process's. The Agents' HOME,
// TMPDIR and work folder are under the apart root. A host that refuses `unshare` fails each apart
// test, with the reason.

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { childPolicy, guestChildPolicy, type ChildPolicy } from "../../src/children.ts";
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
  // The guard's folders are empty folders of the test (ADR-0061): this guest agent runs beside the
  // test's own processes, whose cgroup and /dev/shm are not its to guard or empty.
  const guard = mkdtempSync(join(tmpdir(), "jr2-guest-guard-"));
  return startGuest((bin) => ({ file: bin, args: [] }), {
    JR2_GUEST_CGROUP: join(guard, "cgroup"),
    JR2_GUEST_SHM: join(guard, "shm"),
  }).transport;
}

/**
 * The env that gives a test's guest agent a socket name of its own for its probe (ADR-0063). The
 * name is the network namespace's, and each guest agent of a test runs in the host's, so two guest
 * agents with the one name of a pod could not both start.
 */
export function guestProbeEnv(): Record<string, string> {
  return { JR2_GUEST_PROBE: `@jr2/test-guest-${randomBytes(12).toString("hex")}` };
}

/** A guest agent started by `command`, with `env` and its config, and its transport. `exited`
 * settles with what the started program said when it ends. */
function startGuest(
  command: (bin: string) => { file: string; args: string[] },
  env: Record<string, string>,
): { transport: GuestTransport; exited: Promise<string> } {
  const keyCert = makeKeyCert();
  const value = randomBytes(24).toString("base64url");
  const listener = new GuestListener({ keyPem: keyCert.keyPem, certPem: keyCert.certPem, value });
  const transport = new GuestTransport(listener);
  const bin = testGuestBinary();
  let guest: ReturnType<typeof spawn> | undefined;
  let closed = false;
  let resolveExited!: (said: string) => void;
  const exited = new Promise<string>((resolve) => (resolveExited = resolve));
  const kill = () => {
    if (guest === undefined) return;
    guests.delete(guest);
    guest.kill("SIGKILL");
  };
  void listener.listening.then(({ port }) => {
    if (closed) return;
    const { file, args } = command(bin);
    guest = spawn(file, args, {
      env: {
        ...env,
        JR2_GUEST_HARNESS: `127.0.0.1:${port}`,
        JR2_GUEST_HARNESS_KEY: keyCert.publicKey,
        JR2_GUEST_HARNESS_VALUE: value,
        ...guestProbeEnv(),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let said = "";
    guest.stderr?.setEncoding("utf8").on("data", (text: string) => {
      said = (said + text).slice(-4096);
      if (process.env.JR2_TEST_GUEST_LOG === "1") process.stderr.write(text);
    });
    (guest.stderr as { unref?: () => void } | null)?.unref?.();
    guest.on("error", (err) => resolveExited(err.message));
    guest.on("exit", (code, signal) => resolveExited(`${said.trim()} (exit ${signal ?? code})`));
    guest.unref();
    guests.add(guest);
  });
  const close = transport.close.bind(transport);
  transport.close = () => {
    closed = true;
    close();
    kill();
  };
  return { transport, exited };
}

/** A domain whose files the Harness does not share (ADR-0084): see the comment at the top. */
export type Apart = {
  /** The apart root: a tmpfs in the guest agent's view, an empty folder in this process's. */
  root: string;
  home: string;
  tmp: string;
  work: string;
  /** The guard's cgroup folder and its shm folder, in the guest agent's view alone (ADR-0061):
   * missing until a test writes them through the guest agent. A real cgroup limit cannot be set in
   * the unprivileged namespaces, so a test drives the guard by these files. */
  cgroup: string;
  shm: string;
  children: ChildPolicy;
  close(): void;
};

/**
 * Start a guest agent apart (ADR-0084): under `unshare -Urmpf --mount-proc --kill-child`, a tmpfs
 * mounted over a new empty folder, the folders `home`, `tmp` and `work` made in it, then `jr2-guest`
 * as the first process of its pid namespace. The domain's env comes from the guest agent's start env
 * (`guestChildPolicy`): `PATH`, `HOME` and `TMPDIR` under the apart root, and `env`. A host that
 * refuses the namespaces throws, with what `unshare` said.
 */
export async function apartChildren(
  opts: {
    env?: Record<string, string>;
    standIns?: ReadonlyMap<string, string>;
    granted?: readonly string[];
    control?: string;
  } = {},
): Promise<Apart> {
  const root = mkdtempSync(join(tmpdir(), "jr2-apart-"));
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const work = join(root, "work");
  const cgroup = join(root, "guard", "cgroup");
  const shm = join(root, "guard", "shm");
  const script = 'mount -t tmpfs -o mode=0755 jr2-apart "$1" && mkdir -p "$1/home" "$1/tmp" "$1/work" && exec "$2"';
  const { transport, exited } = startGuest(
    (bin) => ({
      file: "unshare",
      args: ["-Urmpf", "--mount-proc", "--kill-child", "sh", "-c", script, "sh", root, bin],
    }),
    {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      TMPDIR: tmp,
      // The guest agent is PID 1 here, so it empties its shm folder at its start: the host's
      // /dev/shm is in this mount namespace too, and must not be that folder.
      JR2_GUEST_CGROUP: cgroup,
      JR2_GUEST_SHM: shm,
      ...opts.env,
    },
  );
  const refused = exited.then((said) => {
    throw new Error(
      `the apart tests need unprivileged user, mount and pid namespaces (\`unshare -Urmpf\`), and this host ` +
        `refused them, or the guest agent ended: ${said || "no word"}`,
    );
  });
  let children: ChildPolicy;
  try {
    children = await Promise.race([
      guestChildPolicy({
        transport,
        standIns: opts.standIns ?? new Map(),
        control: opts.control,
        granted: opts.granted ?? [],
        log: () => {},
      }),
      refused,
    ]);
  } catch (err) {
    transport.close();
    throw err;
  }
  refused.catch(() => {});
  return {
    root,
    home,
    tmp,
    work,
    cgroup,
    shm,
    children,
    close: () => {
      // The spawner's close closes the transport, which kills `unshare`, and `--kill-child` the guest.
      children.spawner.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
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
    /** The confined spawner even with `JR2_TEST_GUEST=1`: for a test of a program that only the
     * confined child runs (a step's program, `handoff-bundle-main.ts`), which has no guest form. */
    confined?: boolean;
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
    ...(GUEST_MODE && opts.confined !== true ? { transport: testGuestTransport() } : {}),
  });
}
