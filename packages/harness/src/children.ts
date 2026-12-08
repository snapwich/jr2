// The Harness's children (ADR-0076, ADR-0077): how the Harness of a Sandbox starts each process
// that a model drives or that runs Workspace code — each `bash` call, each search tool, jr2's own
// git for the attach and the sync, each `command` Effect placed here (the cut among them), and the
// child that reads an Agent's project context (`project-context.ts`) — and
// where the file tools do their I/O. All of it runs in ONE Landlock domain, which the Harness is not
// in: the Harness starts the spawner once (`spawner.ts`), confined by the Effector's confiner on the
// runtime volume, and asks it for each process and each file op:
//
//   /opt/jr2/bin/effector confine <rules> -- /opt/jr2/bin/effector spawner
//
// The rules are `confine.ForHarness`'s, which `effector harness-rules --deny /run/jr2 --read
// /run/jr2/harness/output` writes once at start: every right on every path except `/run/jr2`, and
// read alone in `/run/jr2/harness/output` (and in `/run/jr2/user-context`, when the pod mounts the
// image user's context there, ADR-0062). `/run/jr2` holds the control Stand-in and each held
// secret's Stand-in, and its Harness folder `/run/jr2/harness` holds the Harness's conversations,
// the socket of a person's shell, and, in its folder `output`, the whole output of a long `bash`
// call, which the model reads (`OUTPUT_DIR`). A confined process cannot ptrace one outside its domain, so
// `/proc/<harness>/environ` and `/mem` stay closed.
//
// The domain's env is the env that the container STARTED with — the image's `ENV`, the CA
// variables; with the guest agent, the `sandbox` container's start env, which never holds
// `harness.env` or `harness.envFrom` (ADR-0059, ADR-0076) — with startup.ts's PATH, HOME and git identity, without jr2's own
// `JR2_*` names (except `JR2_CUSTODIAN_URL` and the CPU hint `JR2_CPUS`) and without a proxy variable (the Fence takes each
// connection to the Custodian, ADR-0084), and with HOME, TMPDIR, the Stand-ins of
// the secrets that the `workspace()` grants (`JR2_GRANTED_SECRETS`), and `safe.bareRepository=explicit`
// for git after the start env's own `GIT_CONFIG_*` entries (ADR-0080). It never holds what the Harness
// put in its own env after the start: the control Stand-in, a model key's Stand-in that no grant
// names.
//
// There is no unconfined branch (ADR-0077): a Harness of a Sandbox that cannot confine refuses to
// serve (`probeLandlock`), and every process here starts through the spawner.

import { execFileSync, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { GuestKills } from "./guest-kills.ts";
import {
  SpawnError,
  Spawner,
  SpawnerGoneError,
  thereIn,
  type SpawnerTransport,
  type SpawnExit,
  type Spawned,
} from "./spawner.ts";

/** The Effector's binary on the runtime volume: the confiner and the spawner (ADR-0068, ADR-0076). */
export const CONFINER = "/opt/jr2/bin/effector";
/** Every path that jr2 holds for the Harness alone (ADR-0076): denied to the domain. */
export const RUNTIME_SECRETS = "/run/jr2";
/** Where the control Stand-in's file is mounted, in the Harness container alone (ADR-0076). */
export const CONTROL_STANDIN_FILE = `${RUNTIME_SECRETS}/control/standin`;
/** Where each held secret's Stand-in is mounted, one file a name (ADR-0059). */
export const STANDINS_DIR = `${RUNTIME_SECRETS}/standins`;
/** Where a Harness keeps its conversations (ADR-0031): under `/run/jr2`, so no process of the
 * domain reads another Agent's conversation (ADR-0076). The Instance Harness's volume is mounted
 * here; a Sandbox gives `JR2_CONVERSATIONS_DIR`, a folder of its Harness folder. */
export const CONVERSATIONS_DIR = `${RUNTIME_SECRETS}/conversations`;
/**
 * The Harness folder of a Sandbox (ADR-0005, ADR-0085): one emptyDir of the Harness container's
 * alone (sandbox-kube.ts), under `/run/jr2`. The Harness makes a folder in it for its conversations,
 * its shell socket and its output. `/run/jr2` itself stays a read-only volume.
 */
export const HARNESS_FOLDER = `${RUNTIME_SECRETS}/harness`;
/** The fix of an output folder that is not there or not a folder. */
const outputFix = (dir: string): string =>
  `mount a folder of the Harness container's own at ${dirname(dir)} (ADR-0076, ADR-0085)`;

/**
 * Make the output folder in the Harness folder, the first time (ADR-0085): the pod mounts the Harness
 * folder empty, and the domain's rules name the output folder by its real path, so it is made before
 * the domain. Not recursive: the Harness folder itself is the pod's volume, never a folder that this
 * process makes, and `/run/jr2` stays read-only. A folder that is there stays as it is: a Harness that
 * restarts in its pod finds it.
 */
export function makeOutputDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new Error(
        `the Harness cannot make its output folder ${dir} (${(err as Error).message}): ${outputFix(dir)}`,
      );
    }
  }
}

/**
 * The Harness's own folder for the whole output of a long `bash` call (ADR-0076): a folder of the
 * Harness folder, which the Harness makes at its start, and which the domain reads and does not write. pi's
 * `bash` makes that file in this process's `os.tmpdir()` and opens it by its path again to read
 * it, so the Harness's TMPDIR is this folder (`useOutputDir`): there, no process of the domain can
 * put a link or a FIFO in the file's place. The model reads the file by the path that pi gives.
 */
export const OUTPUT_DIR = `${HARNESS_FOLDER}/output`;
/**
 * Where the pod mounts the image user's context folder (`~/.pi/agent`) a second time, read-only
 * from the Sandbox Image (ADR-0062): the Harness and the child that loads the project context read
 * it here alone. The domain reads it and changes nothing there, and it can move neither this folder
 * nor a folder above it, as it can move `~/.pi` in its HOME. `@jr2/orchestrator`'s `USER_CONTEXT_DIR`
 * is the mount's path; a test holds the two equal, as the other paths here that the pod mounts.
 */
export const USER_CONTEXT_DIR = `${RUNTIME_SECRETS}/user-context`;
/** Where the Harness of a Sandbox listens for a person's shell (`workspace-shell.ts`): in a folder
 * of its Harness folder under `/run/jr2`, where no process of the domain makes a file. */
export const SHELL_SOCKET = `${HARNESS_FOLDER}/shell/shell.sock`;

/**
 * The Harness process's own HOME (ADR-0076): not the domain's. The domain writes its HOME, and code
 * in this process reads files under HOME: node, once at its start, for the folders where a bare
 * require() looks last (`$HOME/.node_modules`, `module-paths.ts`); the AWS SDK's `~/.aws/config`
 * (which can name a `credential_process` to run) for a Bedrock model; Google's `~/.config/gcloud`
 * for Vertex. So `effector nocore --harness-env` gives node this HOME before node starts. Under
 * `/run/jr2`, the domain cannot make, write or link anything there. The folder does not exist, and
 * nothing makes it: `/run/jr2` is a read-only volume, for the Harness too. Each reader takes a HOME
 * that does not exist as one with no files in it. Nothing in this process writes under HOME.
 */
export const HARNESS_HOME = `${RUNTIME_SECRETS}/home`;

/** Check that the Harness process started with its own HOME and that the domain has another one.
 * `env` is `process.env` in the Harness. A HOME set here, after node started, is too late: node
 * read HOME at its start (`module-paths.ts`). So this changes nothing, and throws instead. */
export function assertHarnessHome(env: NodeJS.ProcessEnv, policy: ChildPolicy): void {
  if (env.HOME !== HARNESS_HOME) {
    throw new Error(
      `the Harness process's HOME is ${env.HOME ?? "not set"}, not ${HARNESS_HOME}: node read it at its start, so ` +
        "a module that the Agent's code puts under it would run in the Harness. Start the Harness with " +
        "`effector nocore --harness-env` (ADR-0076)",
    );
  }
  if (policy.env.HOME === undefined || policy.env.HOME === HARNESS_HOME) {
    throw new Error(`the domain's env has no HOME of its own: it would share ${HARNESS_HOME} (ADR-0076)`);
  }
}

/**
 * The container's whole start env, as data (ADR-0076): `effector nocore --harness-env` gives the
 * Harness process only the names that jr2 composed, less each name that loads code from a path
 * (`NODE_OPTIONS`, `LD_*`, `OPENSSL_CONF` …), and puts the whole start env here, base64 of
 * `NAME=value` entries each ended by a NUL byte. The domain's env is made from it, so the image's
 * `ENV` reaches each program of the Agent as it did. No program reads this name.
 */
export const START_ENV = "JR2_START_ENV";

/**
 * The container's start env: `JR2_START_ENV` decoded, or, in a start without it (a test, a run on
 * a host), `env` itself. It removes `JR2_START_ENV` from `env`, so that nothing passes it on.
 */
export function takeStartEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const data = env[START_ENV];
  delete env[START_ENV];
  const out: Record<string, string> = {};
  if (data === undefined) {
    for (const [name, value] of Object.entries(env)) if (value !== undefined) out[name] = value;
    return out;
  }
  for (const entry of Buffer.from(data, "base64").toString("utf8").split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0) out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

/** The `JR2_*` names that the domain keeps: `jr2-upload-pack` reads `JR2_CUSTODIAN_URL` for a fetch
 * (ADR-0053), and `JR2_CPUS` is the CPU hint that jr2 sets in the container for a program to read,
 * as it sets `OMP_NUM_THREADS` (ADR-0060). Each other `JR2_*` name is the config of jr2's own
 * programs, the guest agent's too. */
const KEPT_JR2: readonly string[] = ["JR2_CUSTODIAN_URL", "JR2_CPUS"];

/**
 * The proxy variables (ADR-0084): no process of the domain gets one, whatever the start env holds.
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
 * hints, `JR2_CUSTODIAN_URL`); the rest change whom a program trusts (the trust variables), where
 * it sends its traffic (the proxy variables) or what code it loads (`LD_PRELOAD`, `NODE_OPTIONS`).
 * operator/testdata/reserved-env.json is the one table of these names, which the operator's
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
  // The variables that load code from a path (the role `loader`).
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
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "JR2_CUSTODIAN_URL",
  "OMP_NUM_THREADS",
  "PYTHON_CPU_COUNT",
  "GOMAXPROCS",
];

/** How the Harness reaches the domain: the spawner, and the env that each process gets. */
export type ChildPolicy = {
  /** The domain's env (ADR-0076). */
  readonly env: Readonly<Record<string, string>>;
  /** The one spawner of the domain. */
  readonly spawner: Spawner;
  /** The confiner that made the domain. A process of the domain can confine a child of its own
   * further with it (`effector confine`): Landlock adds the new rules to the domain's. Empty for a
   * guest agent's domain, which no confiner made. */
  readonly confiner: string;
  /** The memory kills of the guest agent's guard, which come on its connection (ADR-0061,
   * ADR-0084). Only a guest agent's domain has them: there the Harness runs no guard of its own,
   * because the Sandbox's cgroup is not the Harness's. Undefined for the confined child. */
  readonly memoryKills?: GuestKills;
};

/** The Stand-ins in `dir`, by the held secret's name: each file's value, one trailing newline off. */
export function readStandIns(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return out;
    throw err;
  }
  for (const name of names) {
    // A projected Secret volume holds `..data` and its timestamped folder beside the keys.
    if (name.startsWith(".")) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    const file = join(dir, name);
    if (!statSync(file).isFile()) continue;
    out.set(name, readFileSync(file, "utf8").replace(/\r?\n$/, ""));
  }
  return out;
}

/** The control Stand-in (ADR-0076): read once at start from its file, held in memory, sent as the
 * bearer of every control request. Never in an env. */
export function readControlStandIn(file: string): string {
  let value: string;
  try {
    value = readFileSync(file, "utf8").replace(/\r?\n$/, "");
  } catch (err) {
    throw new Error(
      `no control Stand-in at ${file} (${(err as NodeJS.ErrnoException).code ?? String(err)}) — the Harness reads ` +
        "its Menu and delivers its picks with it, so it cannot serve (ADR-0076)",
      { cause: err },
    );
  }
  if (value === "") throw new Error(`the control Stand-in at ${file} is empty — the Harness cannot serve (ADR-0076)`);
  return value;
}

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
        `the start env's GIT_CONFIG_COUNT ${JSON.stringify(raw)} is not a count, so an Agent's git gets jr2's ` +
          "entries alone, from GIT_CONFIG_KEY_0 (ADR-0076, ADR-0080)",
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
 * The domain's env (ADR-0076): `start` — the container's env at the start, with startup.ts's PATH,
 * HOME and git identity — without `JR2_*` but `JR2_CUSTODIAN_URL` and `JR2_CPUS`, and without each name of
 * {@link PROXY_ENV} in any ASCII case, said once in `log`; then HOME and TMPDIR; then the
 * Stand-in of each granted secret under its own name; then {@link AGENT_GIT_CONFIG} after the start
 * env's own git config entries. A granted name with no Stand-in is a fault of the pod's maker, said
 * loudly. A value equal to the control Stand-in, or to the Stand-in of a held secret that no grant
 * names, is never put in, whatever its name.
 */
export function childEnv(
  start: Readonly<Record<string, string | undefined>>,
  standIns: ReadonlyMap<string, string>,
  granted: readonly string[],
  control: string | undefined,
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
      `the start env's ${dropped.join(", ")}: no process of the domain gets them, because each connection of a ` +
        "Sandbox goes through the Fence to the Custodian, so a program needs no proxy setting (ADR-0084)",
    );
  }
  out.HOME = dirs.home;
  out.TMPDIR = dirs.tmp;
  const withheld = new Set<string>();
  if (control !== undefined && control !== "") withheld.add(control);
  for (const [name, value] of standIns) if (!granted.includes(name) && value !== "") withheld.add(value);
  for (const name of granted) {
    const value = standIns.get(name);
    if (value === undefined) {
      throw new Error(
        `the workspace() grants ${name}, and the pod holds no Stand-in for it in its Stand-ins folder — ` +
          "a fault of the pod's maker (ADR-0059, ADR-0076)",
      );
    }
    out[name] = value;
  }
  for (const [name, value] of Object.entries(out)) if (withheld.has(value)) delete out[name];
  withGitConfig(out, AGENT_GIT_CONFIG, log);
  return out;
}

/** The real path of `p` in this process's filesystem, or `p` when it does not exist: the confined
 * child's paths alone, which are this process's too. */
function ownReal(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * The rules of the domain, as `effector harness-rules` writes them (`confine.ForHarness`): one call
 * at start. Every right on every path but each of `deny`, and read alone in each of `read`, which
 * lies in a path of `deny`.
 */
export function harnessRules(confiner: string, deny: readonly string[], read: readonly string[] = []): string[] {
  const args = [...deny.flatMap((d) => ["--deny", d]), ...read.flatMap((r) => ["--read", r])];
  const out = execFileSync(confiner, ["harness-rules", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {},
  });
  return out.split("\0").filter((a) => a !== "");
}

/**
 * The Landlock probe (ADR-0077): the Harness of a Sandbox runs `effector probe` at start, and refuses
 * to serve without Landlock. Undefined when the kernel offers it; else the line the Harness says,
 * with the node's name.
 */
export function probeLandlock(confiner: string, node: string): string | undefined {
  const r = spawnSync(confiner, ["probe"], { encoding: "utf8", timeout: 10_000, env: {} });
  if (r.status === 0) return undefined;
  // No confiner to ask: the runtime volume is not this Harness's, which is no fact about the node.
  if (r.error !== undefined) {
    return `the confiner ${confiner} did not run (${r.error.message}): the Harness of a Sandbox confines each process it starts with it, so it cannot serve (ADR-0076)`;
  }
  const why = (r.stderr || r.stdout || `exit ${r.status}`).trim();
  return (
    `landlock: unavailable on node ${node} (${why.replace(/^landlock: /, "")}): jr2 requires Landlock on every ` +
    "Sandbox node, and this Harness confines each process it starts with it (ADR-0076, ADR-0077) — " +
    "keep this node out with sandbox.nodeSelector or a taint, or enable Landlock in its kernel"
  );
}

/** What the domain is made from: the container's start env and the pod's paths. Seams for tests. */
export type PolicyInputs = {
  /** The container's env at the start, with startup.ts's PATH, HOME and git identity. */
  env: Readonly<Record<string, string | undefined>>;
  confiner?: string;
  standIns: ReadonlyMap<string, string>;
  control: string | undefined;
  /** The paths that the domain may not reach. Default: `/run/jr2` alone. */
  deny?: readonly string[];
  /** The folders in a path of `deny` that the domain may read and not write. Default: `OUTPUT_DIR`. */
  read?: readonly string[];
  /** Where the spawner's start and restarts are said. Default: `console.error`. */
  log?: (line: string) => void;
  /** The spawner's channel. Default: the confined child, in the domain of the rules above. Given:
   * the guest agent's connection (ADR-0084), where the Sandbox is the boundary and no rule is made. */
  transport?: SpawnerTransport;
};

/** The domain of this Harness (ADR-0076): its rules from the confiner, its env, its one spawner.
 * With a `transport`, the paths are the Sandbox's: this process does not resolve them in its own
 * filesystem (ADR-0084). */
export function childPolicy(inputs: PolicyInputs): ChildPolicy {
  const confiner = inputs.confiner ?? CONFINER;
  const real = inputs.transport === undefined ? ownReal : (p: string) => p;
  const home = real(inputs.env.HOME ?? "/home/jr2");
  const tmp = real(inputs.env.TMPDIR ?? tmpdir());
  const deny = (inputs.deny ?? [RUNTIME_SECRETS]).map(real);
  // A folder that the domain works in cannot be one that it may not reach.
  for (const [what, dir] of [
    ["HOME", home],
    ["TMPDIR", tmp],
  ] as const) {
    const held = deny.find((d) => dir === d || dir.startsWith(`${d}/`));
    if (held !== undefined) {
      throw new Error(
        `${what} is ${dir}, which is in ${held}: no process of the domain reaches ${held} (ADR-0076) — ` +
          "give the container another HOME or TMPDIR",
      );
    }
  }
  const env = childEnv(
    inputs.env,
    inputs.standIns,
    grantedOf(inputs.env.JR2_GRANTED_SECRETS),
    inputs.control,
    { home, tmp },
    inputs.log,
  );
  const log = inputs.log ? { log: inputs.log } : {};
  if (inputs.transport !== undefined) {
    return { env, spawner: new Spawner({ transport: inputs.transport, ...log }), confiner };
  }
  const rules = harnessRules(confiner, deny, (inputs.read ?? [OUTPUT_DIR]).map(real));
  const spawner = new Spawner({
    argv: [confiner, "confine", ...rules, "--", confiner, "effector", "spawner"],
    env: {},
    ...log,
  });
  return { env, spawner, confiner };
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
  control: string | undefined;
  /** The held secrets that the `workspace()` grants (`JR2_GRANTED_SECRETS`, the Harness's env). */
  granted: readonly string[];
  /** What the Harness adds to the Sandbox's start env before the domain's env is made from it:
   * PATH and HOME (`conditionPathAndHome`, startup.ts). */
  shape?: (env: Record<string, string | undefined>) => void;
  log?: (line: string) => void;
};

/**
 * The domain of a guest agent (ADR-0084): its env is made from the Sandbox container's start env,
 * which the guest agent answers (`env`), because the Harness's container is not the Sandbox Image.
 * That env is data of the Sandbox: the spawner client checks its shape and bounds it. Every path in
 * it is the Sandbox's, and this process resolves none. No Landlock rule is made: the Sandbox is the
 * boundary. The Harness's own `JR2_*` names never reach it; the Sandbox's own `JR2_*` names are
 * dropped as the start env's are (`childEnv`).
 */
export async function guestChildPolicy(inputs: GuestPolicyInputs): Promise<ChildPolicy> {
  const log = inputs.log ? { log: inputs.log } : {};
  // The guest agent's kills arrive from its first connection on, with the kills it kept while none
  // was live: the taker is there before the first frame.
  const memoryKills = new GuestKills(inputs.log);
  const spawner = new Spawner({ transport: inputs.transport, ...log, onEvent: (f) => memoryKills.receive(f) });
  let start: Record<string, string | undefined>;
  try {
    start = await spawner.env();
  } catch (err) {
    spawner.close();
    throw err;
  }
  inputs.shape?.(start);
  const env = childEnv(
    start,
    inputs.standIns,
    inputs.granted,
    inputs.control,
    { home: start.HOME ?? "/home/jr2", tmp: start.TMPDIR ?? "/tmp" },
    inputs.log,
  );
  // No confiner made this domain: the Sandbox is the boundary, and no program of jr2's but the
  // guest agent is in it (ADR-0037, ADR-0084).
  return { env, spawner, confiner: "", memoryKills };
}

/**
 * Make `dir` this process's TMPDIR (ADR-0076): the folder where pi's `bash` makes a long command's
 * whole output (`OUTPUT_DIR`). It must be a folder, not a link, that this process can write. The
 * domain keeps its own TMPDIR, from the start env (`childPolicy`), so call this after the domain is
 * made. A Harness whose folder is not there cannot serve: pi would write the file where the domain
 * writes, and open it there by its path again.
 */
export function useOutputDir(dir: string, env: NodeJS.ProcessEnv = process.env): void {
  const fix = outputFix(dir);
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
 * A stop (abort, timeout, an output too long) ends the process group with SIGTERM.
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
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let stopped: (Error & { code?: unknown }) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let proc: Spawned | undefined;
    const stop = (why: Error & { code?: unknown }) => {
      stopped ??= why;
      proc?.signal("SIGTERM");
    };
    const onAbort = () => stop(abortError());
    const keep = (into: Buffer[], len: number, chunk: Buffer, stream: string): number => {
      if (stopped !== undefined) return len;
      const room = maxBuffer - len;
      if (chunk.length > room) {
        into.push(chunk.subarray(0, Math.max(0, room)));
        stop(
          Object.assign(new RangeError(`${stream} maxBuffer length exceeded`), {
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          }),
        );
        return maxBuffer;
      }
      into.push(chunk);
      return len + chunk.length;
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
        onStdout: (c) => void (outLen = keep(out, outLen, c, "stdout")),
        onStderr: (c) => void (errLen = keep(err, errLen, c, "stderr")),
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
    const text = (bufs: Buffer[]) => decode(bufs, encoding);
    const done = (result: RunResult) => {
      if (timer) clearTimeout(timer);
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
        const error = (e instanceof SpawnError || e instanceof SpawnerGoneError ? e : new Error(String(e))) as Error & {
          code?: unknown;
        };
        done({ code: null, signal: null, stdout: text(out), stderr: text(err), error });
      },
    );
  });
}

function decode(bufs: Buffer[], encoding: BufferEncoding): string {
  const d = new StringDecoder(encoding);
  return bufs.map((b) => d.write(b)).join("") + d.end();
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
