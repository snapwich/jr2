// The Harness's children (ADR-0076, ADR-0084): how the Harness of a Custodian starts each process
// that a model drives or that runs Workspace code — each `bash` call, each search tool, jr2's own
// git for the attach and the sync, each `command` Effect placed here (the cut among them) — and
// where the file tools do their I/O. All of it runs in the Sandbox, which the Harness is not in: the
// guest agent of the Sandbox dials the Harness, and the Harness asks it, on that one connection
// (`spawner.ts`, `guest-listener.ts`), for each process and each file op. The Sandbox is the
// boundary, and no program of jr2's but the guest agent is in it (ADR-0037, ADR-0084).
//
// The domain's env is the env that the `sandbox` container STARTED with, which the guest agent
// answers, and which never holds `harness.env` or `harness.envFrom` (ADR-0059): without jr2's own
// `JR2_*` names (except the CPU hint `JR2_CPUS`) and without a proxy variable (the Fence takes each
// connection to the Custodian, ADR-0084), and with HOME, TMPDIR, the Stand-ins of the secrets that
// the `workspace()` grants (`JR2_GRANTED_SECRETS`), and `safe.bareRepository=explicit` for git after
// the start env's own `GIT_CONFIG_*` entries (ADR-0080). A model key's Stand-in that no grant names
// is never in it.

import { logLine } from "@jr2/agent-protocol/log-line";
import { accessSync, constants, existsSync, lstatSync, mkdirSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { GuestKills } from "./guest-kills.ts";
import { JoinedBytes } from "../lib/joined-bytes.ts";
import {
  SpawnError,
  Spawner,
  SpawnerGoneError,
  SpawnLostError,
  thereIn,
  type SpawnerTransport,
  type SpawnExit,
  type Spawned,
} from "./spawner.ts";

/** Where a Harness keeps its conversations (ADR-0031) when `JR2_CONVERSATIONS_DIR` names no other
 * folder: a volume of the `harness` container, which no process of the Sandbox reaches. */
export const CONVERSATIONS_DIR = "/run/jr2/conversations";
/** The fix of an output folder that is not there or not a folder. */
const outputFix = "give the `harness` container a TMPDIR that it can write (ADR-0076)";

/**
 * Make the Harness's output folder, the first time: a folder of this container alone, where pi's
 * `bash` writes the whole output of a long call before jr2 copies it into the Sandbox's TMPDIR
 * (`output-folder.ts`). Not recursive: its parent is made first. A folder that is there stays as it
 * is.
 */
export function makeOutputDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new Error(`the Harness cannot make its output folder ${dir} (${(err as Error).message}): ${outputFix}`);
    }
  }
}

/** The `JR2_*` names that the domain keeps: `JR2_CPUS`, the CPU hint that jr2 sets in the container
 * for a program to read, as it sets `OMP_NUM_THREADS` (ADR-0060). Each other `JR2_*` name is the
 * config of jr2's own programs, the guest agent's too. */
const KEPT_JR2: readonly string[] = ["JR2_CPUS"];

/**
 * The proxy variables (ADR-0084): no process of the Sandbox gets one, whatever the start env holds.
 * In a Sandbox each connection goes through the Fence to the Custodian, so a proxy variable could
 * only send a program's requests to another host. The list holds the upper-case form of each one;
 * {@link isProxyEnv} is the check, in any ASCII case.
 */
export const PROXY_ENV: readonly string[] = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "NODE_USE_ENV_PROXY",
];

/** True for a proxy variable in any ASCII case (`https_proxy`, `Https_Proxy`): programs read these
 * names in more than one case (curl the lower-case form, Python's urllib each case), so a check of
 * two cases would let a third through. */
export function isProxyEnv(name: string): boolean {
  return PROXY_ENV.includes(name.replace(/[a-z]/g, (c) => c.toUpperCase()));
}

/** True for a name that no held secret may take: a name of {@link RESERVED_ENV}, or a proxy
 * variable in any ASCII case. */
export function isReservedEnv(name: string): boolean {
  return RESERVED_ENV.includes(name) || isProxyEnv(name);
}

/** Names that no held secret may take: its Stand-in is an env value of that name in the domain
 * (ADR-0059). The domain's env is made of some (PATH, HOME, TMPDIR, git's system config, the CPU
 * hints); the rest change whom a program trusts (the trust variables), where
 * it sends its traffic (the proxy variables) or what code it loads (`LD_PRELOAD`, `NODE_OPTIONS`).
 * packages/operator/testdata/reserved-env.json is the one table of these names, which the operator's
 * converge and `jr2 up` refuse as a held secret's name too; a test compares the two. */
export const RESERVED_ENV: readonly string[] = [
  "PATH",
  "HOME",
  "TMPDIR",
  ...PROXY_ENV,
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "CARGO_HTTP_CAINFO",
  "PIP_CERT",
  "DENO_CERT",
  "AWS_CA_BUNDLE",
  "UV_NATIVE_TLS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  // The variables that load code from a path, and the one that makes node write files to a path (the role `loader`).
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_COMPILE_CACHE",
  "NODE_REPL_EXTERNAL_MODULE",
  "OPENSSL_CONF",
  "OPENSSL_CONF_INCLUDE",
  "OPENSSL_MODULES",
  "OPENSSL_ENGINES",
  "GCONV_PATH",
  "NODE_V8_COVERAGE",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "OMP_NUM_THREADS",
  "PYTHON_CPU_COUNT",
  "GOMAXPROCS",
];

/** How the Harness reaches the domain: the spawner, and the env that each process gets. */
export type ChildPolicy = {
  /** The domain's env (ADR-0076). */
  readonly env: Readonly<Record<string, string>>;
  /** The one spawner of the domain: the guest agent's connection. */
  readonly spawner: Spawner;
  /** The memory kills of the guest agent's guard, which come on its connection (ADR-0061,
   * ADR-0084). Undefined for a domain whose spawner takes no events (a test's). */
  readonly memoryKills?: GuestKills;
};

/** The granted names (`JR2_GRANTED_SECRETS`): a comma-separated list of held secrets' names. */
export function grantedOf(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n !== "");
}

/** The git config that each Agent process gets (ADR-0080): a commit can hold a bare repository, and
 * without it a `git status` in that folder runs the bare repository's `core.fsmonitor`. */
export const AGENT_GIT_CONFIG: readonly (readonly [string, string])[] = [["safe.bareRepository", "explicit"]];

/**
 * `env` with `pins` after its own `GIT_CONFIG_KEY_<n>` entries (ADR-0076, ADR-0080): with a
 * `GIT_CONFIG_COUNT` of n, each pin goes at n, n+1, …, and the count grows to match, so an image's
 * own entries stay and a later entry of a key wins. A `GIT_CONFIG_COUNT` that is not a count is
 * replaced, and `log` says so: git refuses each command with it.
 */
export function withGitConfig(
  env: Record<string, string>,
  pins: readonly (readonly [string, string])[],
  log: (line: string) => void,
): void {
  const raw = env.GIT_CONFIG_COUNT;
  let n = 0;
  if (raw !== undefined) {
    if (/^\d{1,6}$/.test(raw.trim())) n = Number(raw.trim());
    else
      log(
        logLine("harness", [
          ["action", "env-replaced"],
          ["name", "GIT_CONFIG_COUNT"],
          ["value", raw],
          [
            "msg",
            "the start env's value is not a count, so an Agent's git gets jr2's entries alone, from GIT_CONFIG_KEY_0 (ADR-0076, ADR-0080)",
          ],
        ]),
      );
  }
  for (const [key, value] of pins) {
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n}`] = value;
    n++;
  }
  env.GIT_CONFIG_COUNT = String(n);
}

/**
 * The domain's env (ADR-0076): `start` — the `sandbox` container's env at the start — without
 * `JR2_*` but `JR2_CPUS`, and without each name of {@link PROXY_ENV} in any ASCII case, said once in
 * `log`; then HOME and TMPDIR; then the Stand-in of each granted secret under its own name; then
 * {@link AGENT_GIT_CONFIG} after the start env's own git config entries. A granted name with no
 * Stand-in is a fault of the Custodian pod's maker, said loudly. A value equal to the Stand-in of a held
 * secret that no grant names is never put in, whatever its name.
 */
export function childEnv(
  start: Readonly<Record<string, string | undefined>>,
  standIns: ReadonlyMap<string, string>,
  granted: readonly string[],
  dirs: { home: string; tmp: string },
  log: (line: string) => void = (line) => console.error(line),
): Record<string, string> {
  const out: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [name, value] of Object.entries(start)) {
    if (value === undefined) continue;
    if (name.startsWith("JR2_") && !KEPT_JR2.includes(name)) continue;
    if (isProxyEnv(name)) {
      dropped.push(name);
      continue;
    }
    out[name] = value;
  }
  if (dropped.length > 0) {
    log(
      logLine("harness", [
        ["action", "env-dropped"],
        ["names", dropped.join(",")],
        [
          "msg",
          "no process of the Sandbox gets these names of the start env, because each connection of a Sandbox goes " +
            "through the Fence to the Custodian, so a program needs no proxy setting (ADR-0084)",
        ],
      ]),
    );
  }
  out.HOME = dirs.home;
  out.TMPDIR = dirs.tmp;
  const withheld = new Set<string>();
  for (const [name, value] of standIns) if (!granted.includes(name) && value !== "") withheld.add(value);
  for (const name of granted) {
    const value = standIns.get(name);
    if (value === undefined) {
      throw new Error(
        `the workspace() grants ${name}, and the Harness holds no Stand-in for it — ` +
          "a fault of the Custodian pod's maker (ADR-0059)",
      );
    }
    out[name] = value;
  }
  for (const [name, value] of Object.entries(out)) if (withheld.has(value)) delete out[name];
  withGitConfig(out, AGENT_GIT_CONFIG, log);
  return out;
}

/**
 * Whether a Turn's folder is there (`frameExists`, app.ts): in the Sandbox's files, by the domain's
 * spawner (ADR-0084). The Instance Harness has no domain: it looks in its own files, and admits no
 * Agent that has Working tools.
 */
export function frameExistsIn(domain: ChildPolicy | undefined): (path: string) => boolean | Promise<boolean> {
  if (domain === undefined) return (path) => existsSync(path);
  return (path) => thereIn(domain.spawner, path);
}

/** What the domain of a guest agent is made from (ADR-0084): the Harness's side alone. */
export type GuestPolicyInputs = {
  /** The guest agent's connection. */
  transport: SpawnerTransport;
  standIns: ReadonlyMap<string, string>;
  /** The held secrets that the `workspace()` grants (`JR2_GRANTED_SECRETS`, the Harness's env). */
  granted: readonly string[];
  log?: (line: string) => void;
};

/**
 * The domain of a guest agent (ADR-0084): its env is made from the Sandbox container's start env,
 * which the guest agent answers (`env`), because the Harness's container is not the Sandbox Image.
 * That env is data of the Sandbox: the spawner client checks its shape and bounds it. Every path in
 * it is the Sandbox's, and this process resolves none. The Sandbox is the boundary. The Harness's own `JR2_*` names never reach it; the Sandbox's own `JR2_*` names are
 * dropped as the start env's are (`childEnv`).
 */
export async function guestChildPolicy(inputs: GuestPolicyInputs): Promise<ChildPolicy> {
  const log = inputs.log ? { log: inputs.log } : {};
  // The guest agent's kills arrive from its first connection on, with the kills it kept while none
  // was live: the taker is there before the first frame.
  const memoryKills = new GuestKills(inputs.log);
  const spawner = new Spawner({ transport: inputs.transport, ...log, onEvent: (e) => memoryKills.receive(e) });
  let start: Record<string, string | undefined>;
  try {
    // The guest agent dials only when its Sandbox runs, and a Sandbox waits for a node with no time
    // limit (ADR-0064): the wait has none either. The `env` call then has its own time, for an answer.
    await inputs.transport.connected?.();
    start = await spawner.env();
  } catch (err) {
    spawner.close();
    throw err;
  }
  const env = childEnv(
    start,
    inputs.standIns,
    inputs.granted,
    { home: start.HOME ?? "/home/jr2", tmp: start.TMPDIR ?? "/tmp" },
    inputs.log,
  );
  return { env, spawner, memoryKills };
}

/**
 * Make `dir` this process's TMPDIR (ADR-0076): the folder where pi's `bash` makes a long command's
 * whole output (`makeOutputDir`). It must be a folder, not a link, that this process can write. The
 * domain keeps its own TMPDIR, from the Sandbox's start env (`guestChildPolicy`), so call this after
 * the domain is made. A Harness whose folder is not there cannot serve.
 */
export function useOutputDir(dir: string, env: NodeJS.ProcessEnv = process.env): void {
  const fix = outputFix;
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (err) {
    throw new Error(`the Harness's output folder ${dir} is not there (${(err as Error).message}): ${fix}`);
  }
  if (!stat.isDirectory()) throw new Error(`the Harness's output folder ${dir} is not a folder: ${fix}`);
  try {
    accessSync(dir, constants.W_OK);
  } catch {
    throw new Error(`the Harness cannot write its output folder ${dir}: ${fix}`);
  }
  env.TMPDIR = dir;
}

/** A process the domain ran to its end, as `execFile` answers one. */
export type RunResult = {
  /** Its exit code; null when it did not start, a signal ended it, or the run was stopped. */
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** As `execFile`'s: `Command failed: …` for a failed exit, the spawn error, an `AbortError`. */
  error?: Error & { code?: unknown };
};

/**
 * Run `argv` in the domain to its end, collecting its output, as `execFile` does: stdin from
 * `input` (else /dev/null), each stream bounded by `maxBuffer`, a `timeoutMs`, an abort `signal`.
 * A stop (abort, timeout, an output too long) ends the process group with SIGTERM, and with SIGKILL
 * after `RUN_TERM_GRACE_MS`. The wait for the exit after SIGKILL has the spawner's bound
 * (`EXIT_AFTER_KILL_MS`), so a stopped call ends in a bounded time.
 */
export function runIn(
  children: ChildPolicy,
  argv: readonly string[],
  opts: {
    cwd: string;
    env?: Readonly<Record<string, string | undefined>>;
    input?: Buffer | string;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxBuffer?: number;
    encoding?: BufferEncoding;
    /** The process's `oom_score_adj`, which the spawner writes when it has started (ADR-0061): 1000
     * makes it the kernel's first choice at the memory limit, never the Harness. Best effort, as for
     * `exec`. */
    oomScoreAdj?: number;
  },
): Promise<RunResult> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.env ?? children.env)) if (v !== undefined) env[k] = v;
  const encoding = opts.encoding ?? "utf8";
  const maxBuffer = opts.maxBuffer ?? 1024 * 1024;
  if (opts.signal?.aborted) {
    return Promise.resolve({ code: null, signal: null, stdout: "", stderr: "", error: abortError() });
  }
  return new Promise((resolve) => {
    const out = new JoinedBytes();
    const err = new JoinedBytes();
    let stopped: (Error & { code?: unknown }) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killer: ReturnType<typeof setTimeout> | undefined;
    let proc: Spawned | undefined;
    const stop = (why: Error & { code?: unknown }) => {
      if (stopped !== undefined) return;
      stopped = why;
      proc?.signal("SIGTERM");
      // A program that ignores SIGTERM (an `rg` of the image) does not hold the call (E-4).
      killer = setTimeout(() => proc?.signal("SIGKILL"), RUN_TERM_GRACE_MS);
    };
    const onAbort = () => stop(abortError());
    const keep = (into: JoinedBytes, chunk: Buffer, stream: string): void => {
      if (stopped !== undefined) return;
      const room = maxBuffer - into.size;
      if (chunk.length > room) {
        into.push(chunk.subarray(0, Math.max(0, room)));
        stop(
          Object.assign(new RangeError(`${stream} maxBuffer length exceeded`), {
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          }),
        );
        return;
      }
      into.push(chunk);
    };
    proc = children.spawner.spawn(
      {
        argv,
        env,
        cwd: opts.cwd,
        stdin: opts.input !== undefined,
        ...(opts.oomScoreAdj !== undefined ? { oomScoreAdj: opts.oomScoreAdj } : {}),
      },
      {
        onStdout: (c) => keep(out, c, "stdout"),
        onStderr: (c) => keep(err, c, "stderr"),
      },
    );
    if (opts.input !== undefined) {
      proc.write(opts.input);
      proc.end();
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.timeoutMs !== undefined) {
      timer = setTimeout(
        () => stop(Object.assign(new Error("timed out"), { code: null, killed: true })),
        opts.timeoutMs,
      );
    }
    const text = (bytes: JoinedBytes) => decode(bytes, encoding);
    const done = (result: RunResult) => {
      if (timer) clearTimeout(timer);
      if (killer) clearTimeout(killer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    proc.exited.then(
      (exit: SpawnExit) => {
        const stdout = text(out);
        const stderr = text(err);
        if (stopped !== undefined) {
          if (stopped.name !== "AbortError" && stopped.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            stopped = commandFailed(argv, stderr, exit, true);
          }
          return done({ code: null, signal: exit.signal, stdout, stderr, error: stopped });
        }
        if (exit.code === 0) return done({ code: 0, signal: null, stdout, stderr });
        done({ code: exit.code, signal: exit.signal, stdout, stderr, error: commandFailed(argv, stderr, exit, false) });
      },
      (e: unknown) => {
        // A stopped call whose exit never came (`SpawnLostError`) answers why it was stopped.
        const error = (
          e instanceof SpawnLostError && stopped !== undefined
            ? stopped
            : e instanceof SpawnError || e instanceof SpawnerGoneError
              ? e
              : new Error(String(e))
        ) as Error & { code?: unknown };
        done({ code: null, signal: null, stdout: text(out), stderr: text(err), error });
      },
    );
  });
}

/** How long a stopped process of `runIn` has after SIGTERM before SIGKILL. A git or an `rg` ends on
 * SIGTERM at once; a program that does not end in this time does not choose to. */
export const RUN_TERM_GRACE_MS = 2_000;

/** The text of `bytes`, which are gone after it: each piece goes as its text is made. */
function decode(bytes: JoinedBytes, encoding: BufferEncoding): string {
  const d = new StringDecoder(encoding);
  let text = "";
  for (let piece = bytes.take(); piece !== undefined; piece = bytes.take()) text += d.write(piece);
  return text + d.end();
}

function abortError(): Error & { code: string } {
  return Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" });
}

/** `execFile`'s error for a run that did not end with 0. */
function commandFailed(
  argv: readonly string[],
  stderr: string,
  exit: SpawnExit,
  killed: boolean,
): Error & { code: number | null; signal: NodeJS.Signals | null; killed: boolean } {
  return Object.assign(new Error(`Command failed: ${argv.join(" ")}\n${stderr}`), {
    code: exit.signal === null ? exit.code : null,
    signal: exit.signal,
    killed,
  });
}
