// The Cucumber World for the jr2 e2e suite: one per scenario (so scenarios are fully isolated and the
// suite is `--parallel`-safe). It owns a fresh temp INSTANCE folder, drives the REAL `jr2` binary as a
// child process against it, and — when serving — the REAL server entrypoint the Orchestrator Kit
// image runs (ADR-0010/0019/0069: no host dev mode; the fixture boots exactly the deployed process,
// on the host, and publishes the instance's Assembly through the same door `jr2 up` does).
//
// Black-box by design (ADR-0010): steps assert only on what a user's shell sees — captured stdout
// (the one machine-readable result), stderr (human activity), and the process exit code. The `jr2`
// binary is pointed at the fixture's server the supported way: `JR2_URL` + `JR2_TOKEN` env. The
// wire-compatible stub Harness (ADR-0011) is a fixture owned by this tier, started in-process.
// @kind owns a second in-process fixture: the scripted MODEL its pods talk to (ADR-0038) — there
// the Harness is the REAL one, in a real pod, and only the LLM is faked. @dist fakes one thing and
// one thing only, a tier lower still: the REGISTRY (ADR-0043). Its `jr2` is not this checkout's at
// all but a globally installed npm package, so the mode users run is the mode that executes.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { cp, mkdir, mkdtemp, copyFile, link, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { setWorldConstructor } from "@cucumber/cucumber";
import {
  issueCa,
  issueLeaf,
  JR2Client,
  kubectlAdmin,
  kubectlKube,
  type FetchLike,
  type Pem,
  type RunStatus,
} from "@jr2/cli";
import {
  assemblyHash,
  callerTokenDigest,
  INSTANCE_SECRET,
  mintCallerToken,
  KIT_VERSION,
  ORCHESTRATOR_PORT,
  ORCHESTRATOR_SERVICE,
  packAssembly,
  startStubHarness,
  type Admission,
  type RunningStubHarness,
  type StubScript,
} from "@jr2/orchestrator/internal";
import type { Browser, Page } from "playwright";
import { startFakeProvider, type FakeProvider } from "../lib/fake-provider.ts";
import { startFakeAnthropic, type FakeAnthropic } from "../lib/fake-anthropic.ts";
import { LOOKUP_TOOL, orderLookupTool, startFakeMcp, type FakeMcp } from "../lib/fake-mcp.ts";
import { suiteOf, takeProfileLock } from "../lib/model-lock.ts";
import { guestHarnessOf, guestSkipLine, type GuestHarnessName } from "../lib/model-guest.ts";
import type { InstalledKit } from "../lib/dist-kit.ts";
import { startCollector, type Collector } from "../lib/otlp-collector.ts";
import { objectsOf, rest } from "../lib/shared-kind.ts";

/** The `jr2` bin (the `.js` shim that type-erases the kit's `.ts` sources), resolved from this
 * file's location. */
const BIN = fileURLToPath(new URL("../../packages/cli/bin/jr2.js", import.meta.url));
/** The Orchestrator Kit image's server entrypoint (ADR-0019, ADR-0069) — the per-scenario
 * orchestrator fixture. */
const SERVER_BIN = fileURLToPath(new URL("../../packages/orchestrator/bin/server.ts", import.meta.url));
/** @kind: the name of the scripted model's Service in each scenario's namespace (`modelService`). */
const MODEL_SERVICE = "model";
/** @kind: the names of the unbound echo's and the fake MCP server's Services (`modelService`; @model
 * has the `mcp` one too). An
 * Egress entry is a host name and never an address (ADR-0084), so each host server has a name. */
const ECHO_SERVICE = "echo";
/** @kind: the name of the scripted Anthropic model's Service (`modelService`, ADR-0086). */
const ANTHROPIC_SERVICE = "anthropic";
const MCP_SERVICE = "mcp";
/** @kind: the name of the trace collector's Service (`modelService`, ADR-0087). The kind config's
 * `traces.endpoint` is the literal `http://traces`, which a pod of the scenario's namespace resolves
 * to this Service, on port 80. */
const TRACES_SERVICE = "traces";
/** Base for per-scenario temp instances; gitignored. */
const TMP_BASE = fileURLToPath(new URL("../.tmp/", import.meta.url));
/**
 * The kind tier's instance (@kind, ADR-0010): ONE shared workspace package (`jr2 up`'s image build
 * `pnpm deploy`s it, which needs workspace membership). Scenarios isolate by NAMESPACE: each `up`s
 * into a fresh one (`-n`), and namespace deletion is the teardown.
 */
const KIND_DIR = fileURLToPath(new URL("../kind-instance/", import.meta.url));
/** @kind @docker: the Instance with Docker access (ADR-0085), shared like KIND_DIR. Its own, because
 * `jr2 up` refuses a Machine with Docker access in the node's-kernel case, which the no-KVM profile
 * converges the kind instance in. */
const DOCKER_DIR = fileURLToPath(new URL("../docker-instance/", import.meta.url));
/**
 * The @model tier's instance (ADR-0066): the kind instance's shape with a REAL model endpoint
 * behind it. Shared like KIND_DIR — scenarios isolate by namespace — and its `model-endpoint.json`
 * is materialized from the selected profile before every converge (`setupModel`).
 */
const MODEL_DIR = fileURLToPath(new URL("../model-instance/", import.meta.url));
/** Where the endpoint profiles live: `<name>.json`, selected by `JR2_MODEL_ENDPOINT`. */
const MODEL_ENDPOINTS_DIR = fileURLToPath(new URL("../model-endpoints/", import.meta.url));
/** How long one status read (`readRun`) may take. */
const READ_RUN_MS = 30_000;
/** How much of a run's feed `recordFeed` keeps: the last bytes, where an Effect's output settles. */
const FEED_KEEP = 4 * 1024 * 1024;
/** The lock on MODEL_DIR's one profile copy (`lib/model-lock.ts`): one profile per checkout at a time. */
const MODEL_LOCK = fileURLToPath(new URL("../.tmp/model-endpoint.lock", import.meta.url));

/** An endpoint profile (`e2e/model-endpoints/<name>.json`, ADR-0066), as the World and the
 * model steps read it. The instance reads the same file under its own name (`_profile.ts`). */
export type ModelEndpointProfile = {
  id: string;
  api: string;
  baseUrl: string;
  model: string;
  contextWindow?: number;
  maxTokens?: number;
  caBundle?: string;
  thinking?: Partial<Record<"off" | "on", string>>;
  trials?: number;
  parallel?: number;
  /** How many scenarios run at once: the recipe passes it to cucumber as `--parallel`. */
  workers?: number;
};

/** The captured outcome of one `jr2 …` invocation. */
export type CliResult = { stdout: string; stderr: string; code: number };

/** The serving fixture's address + credential — what `JR2_URL`/`JR2_TOKEN` carry to the `jr2` binary. */
export type ServerInfo = { url: string; token: string };

/** The entrypoint's one-line boot report. `lost`/`drifted`/`failed` appear only when non-empty —
 * the runs this boot did not resume (ADR-0030) — and so do `waiting`, the runs a boot with no
 * current Assembly left for the first publish, and `collected`, the Assemblies the boot removed
 * because no live run holds them (ADR-0069). */
export type Announcement = {
  url?: string;
  workflows?: string[];
  /** The current Assembly's hash (ADR-0069); `null` before the first publish. */
  assembly?: string | null;
  /** Why there is no current Assembly where the volume named one (ADR-0069). */
  assemblyError?: string;
  lost?: string[];
  drifted?: string[];
  failed?: string[];
  /** The live runs a boot with no current Assembly left untouched; the first publish restores them
   * (ADR-0069). */
  waiting?: string[];
  collected?: string[];
  /** The URL of the metrics port's `/metrics` (ADR-0087): a port of its own, not the API's. */
  metrics?: string;
};

/** What the door answered one `world.publish()` (ADR-0069): the status, the hash the fixture
 * sent, and the body. */
export type PublishAnswer = {
  status: number;
  hash: string;
  body: {
    hash?: string;
    workflows?: string[];
    unchanged?: boolean;
    /** Every Assembly a live run holds, the current one first (ADR-0069). */
    held?: Array<{ hash: string; kitVersion: string; runs: string[] }>;
    /** The Assemblies this publish let go, because no live run holds them (ADR-0069). */
    collected?: string[];
    error?: string;
    report?: string[];
  } & Record<string, unknown>;
};

/** What a scenario takes over from the shared Instance of its worker (`lib/shared-kind.ts`): the
 * namespace, the servers on this host that its pods reach, and the values its converge placed. */
const SHARED_FIELDS = [
  "namespace",
  "dir",
  "provider",
  "providerKey",
  "providerUrl",
  "modelEndpoint",
  "anthropic",
  "probeKey",
  "echoToken",
  "echoBearer",
  "echoUrl",
  "selfToken",
  "ghHook",
  "chatSigning",
  "glHook",
  "mcpKeys",
  "mcp",
  "envMarks",
  "traces",
] as const satisfies ReadonlyArray<keyof E2EWorld>;

type SharedKind = {
  fields: Pick<E2EWorld, (typeof SHARED_FIELDS)[number]>;
  env: Record<string, string>;
  /** What the converge's `jr2 up` said, for a step that reads it. */
  converge: CliResult;
  /** The objects of the namespace after the converge (`objectsOf`). */
  made: string[];
};

/** The Instance that this worker's scenarios share, once one converged it. */
let sharedKind: SharedKind | undefined;

export class E2EWorld {
  /** The temp instance folder (holds `jr2.config.ts`, `workflows/`, and the runtime `.jr2/`). */
  dir = "";
  /** The running server-entrypoint child, while serving. */
  private serverProc?: ChildProcess;
  /** The last boot's announce line, whole (ADR-0030 reports unresumed runs on it). */
  announced?: Announcement;
  /** What the host-booted orchestrator wrote on stderr, each boot of this scenario in order: its
   * run lines, the `jr2.incident` lines among them (ADR-0087). */
  serverStderr = "";
  /** The door's answer to the last `publish()` (ADR-0069). */
  published?: PublishAnswer;
  /** The hash of each Assembly this scenario's publishes landed, in order, each once: the first is
   * the Assembly a run started at boot started under (ADR-0069). */
  publishedHashes: string[] = [];
  /** The hash of the Assembly the last landed publish names: the current one. A re-publish of an
   * earlier hash (a rollback) makes it current again, but adds nothing to `publishedHashes`. */
  currentHash?: string;
  /** The serving orchestrator's address + Instance token, once serving. */
  server?: ServerInfo;
  /** The in-process stub Harness (ADR-0011), started on demand; its url is run input. */
  private stub?: RunningStubHarness;
  /** The most recent `jr2 …` invocation's captured output + exit code. */
  last?: CliResult;
  /** A runId carried between steps (the last run started or settled). */
  runId?: string;
  /** Worktree scenarios: the scenario that ran, and the load's report. */
  worktreeHeld?: string;
  /** @kind: the run's Sandbox CR name, captured before an orchestrator restart / reap. */
  sandboxBefore?: string;
  /** @kind: the workspace endpoint before a restart — restore must land on the same one. */
  endpointBefore?: string;
  /** @kind: stdout of the last command run INSIDE a Sandbox container (ADR-0013 boundary probes). */
  podSays?: string;
  /** A held secret's Stand-in, as the `harness` container of the Custodian holds it (ADR-0059). */
  standIn?: string;
  /** @kind: the branch head sha captured when the review worktree was attached — the ref the
   * ADR-0028 review Worktree scenario asserts unmoved after the stray commit. */
  branchHeadBefore?: string;
  /** @kind: the detached review worktree's in-pod path (ADR-0028), carried between steps. */
  reviewDir?: string;
  /** @kind: the branch this scenario pushed its own commit to on the seed (ADR-0053). Never
   * `main`: the seed is one shared repository, so a scenario moves only a ref of its own. */
  pushedBranch?: string;
  /** @kind: the sha the seed reported for that push — what a `git fetch` inside the pod must
   * reach, and the remote's own word for "now". */
  pushedSha?: string;
  /** @kind: how long the last `git fetch` inside the pod took, in ms. The claim it serves is that
   * the ask costs a round trip and not a refresh interval (ADR-0053). */
  fetchMs?: number;

  /** @kind: the tag of the labeled image the sweep scenario planted on every node (ADR-0039) —
   * garbage by construction, since no root will ever name it. */
  plantedImage?: string;
  /** @kind: every ref the plant's `kind load` ADDED, per node — the tag, the
   * `import-<date>@<digest>` only containerd knows, and the bare `sha256:<id>`. The sweep has to
   * take all of them, so the assertion (and the teardown) works from this set, not from the tag. */
  plantedRefs?: Record<string, string[]>;
  /** The refs of the instance's image map that each node held before the sweep. A node holds only
   * the images that it ran or that `kind load` put there. */
  mapRefsBefore?: Record<string, string[]>;
  /** @kind: the kind nodes whose loopback the metadata scenario gave the metadata address
   * (ADR-0076), for the After hook to take it away. */
  metadataNodes?: string[];
  /** @kind: what a connect to the metadata address got from a pod on the cluster's network. */
  metadataControl?: string;

  /** @console: the real Chromium the browser tier drives (ADR-0010 as amended) — launched by the
   * `Before("@console")` hook, closed in `After`. Type-only import: the default profile never
   * loads playwright's runtime. */
  browser?: Browser;
  /** @console: the one tab the console steps drive against this scenario's orchestrator. */
  page?: Page;

  /** The scenario's own namespace on the real cluster — set = cluster mode (runCli appends `-n`
   * and passes no JR2_URL, so the verbs resolve the REAL way). @kind and @dist both own one; it is
   * what makes the scenario, not the cluster, the isolation unit. */
  namespace?: string;
  /** @dist: the globally installed kit this scenario drives (ADR-0043). Its presence is what makes
   * `runCli` spawn the `jr2` on PATH instead of this checkout's `bin/jr2.js` — that swap IS the tier,
   * since a checkout binary would take checkout mode and never execute the branch under test. */
  dist?: InstalledKit;
  /** @dist: the Assembly hash the last `jr2 up` staged and published (ADR-0069). */
  assemblyHash?: string;
  /** @kind: the scripted MODEL this scenario's pods talk to (ADR-0038). The pod runs the stock
   * Harness, so this is the only fake left in the tier — see `lib/fake-provider.ts`. */
  provider?: FakeProvider;
  /** The key the scripted model wants (ADR-0059) — this scenario's `harness.provider.apiKey`, which
   * `proxy` holds and the `harness` container must not. */
  providerKey?: string;
  /** @kind: the scripted Anthropic Messages model (ADR-0038, ADR-0086): the model of each Agent whose
   * guest harness is Claude Code, behind `harness.catalog.anthropic.baseUrl`. See `lib/fake-anthropic.ts`. */
  anthropic?: FakeAnthropic;
  /** @kind: the value of `PROBE_KEY`, the held secret the `sibling` workflow grants its Agents'
   * programs (ADR-0076). The Custodian alone holds it. */
  probeKey?: string;
  /** This scenario's Effect secret (ADR-0068): the kind instance's `echo-token`, which only the
   * Instance Effector holds. The steps look for every form of it in what came back. */
  echoToken?: string;
  /** This scenario's `echo-bearer` (ADR-0068): the bearer of the `effected` workflow's file-body
   * http, which that Workspace's Effector holds (ADR-0068). */
  echoBearer?: string;
  /** @kind and @model: the fake remote MCP server this scenario's pods reach (ADR-0079), on the
   * host. See `lib/fake-mcp.ts`. */
  mcp?: FakeMcp;
  /** The OTLP collector that this scenario's Orchestrator sends its spans to (ADR-0087): on the
   * host for each @kind scenario (`setupKind`), or for a host-booted scenario that a step gives one
   * (`traces.steps.ts`). */
  traces?: Collector;
  /** @kind: the values of the two secrets of the fake MCP server, `MCP_A_KEY` and `MCP_B_KEY`, by
   * name. The config binds each to the server's host in `authorization`, and two servers of the
   * `mcp` block, `lookup-a` and `lookup-b`, name one each (ADR-0079, ADR-0059). */
  mcpKeys?: Record<string, string>;
  /** @kind: the mark of each tier of the user's env (ADR-0059, ADR-0076), by the env name that holds
   * it: `E2E_HARNESS_ENV` (`harness.env`), `E2E_HARNESS_ENVFROM` (a key of the Secret that
   * `harness.envFrom` loads), `E2E_SANDBOX_ENV` (`sandbox.env`) and `E2E_SANDBOX_ENVFROM` (a key of
   * the Secret that `sandbox.envFrom` loads). Each is a value that a scan can find. */
  envMarks?: Record<string, string>;
  /** @model: the payment status of each order the `mcp-then-pick` claim's fake server knows, by
   * order id: each trial's driver adds its own before it starts the run. */
  readonly mcpOrders = new Map<string, string>();
  /** @kind: the `forge`, `chat` and `lab` Hooks' secrets, per scenario (`setupKind`). */
  ghHook?: string;
  chatSigning?: string;
  glHook?: string;
  /** @kind: the `self-token` the `dispatched` workflow's target names (ADR-0071), per scenario. The
   * dispatch scenario writes it as this Instance's token before `jr2 up`. */
  selfToken?: string;
  /** @kvm: the `sandbox` container's memory.events counts before and after a kernel kill (ADR-0061). */
  oomBefore?: { oom: number; oomKill: number };
  oomAfter?: { oom: number; oomKill: number };
  /** @kvm: the User Container's memory.events counts before its hog, and what the hog's exec said (ADR-0061). */
  userOomBefore?: { oom: number; oomKill: number };
  userHog?: string;
  /** @kvm: the kernel kills that the Harness keeps, as its file holds them (ADR-0061, ADR-0062). */
  kernelKills?: Array<Record<string, unknown>>;
  /** The `m-…` segment a `called` run sends, which the echo counts (ADR-0068's one-send proof). */
  marker?: string;
  /** The unbound echo's url, as a pod reaches it. */
  echoUrl?: string;
  /** The scripted model's base url, as a pod reaches it: by the name of the `model` Service. */
  providerUrl?: string;
  /** @kind, @model: where the host Services' endpoints are: this host's address, and the port of
   * each Service by its name (`modelService`). A Service named in `plain` serves HTTP on port 80;
   * each other Service serves HTTPS on port 443. */
  modelEndpoint?: { address: string; ports: Record<string, number>; plain?: string[] };
  /** @model: the endpoint profile this scenario's instance converged against (ADR-0066) — what
   * names the model id the scorecard is keyed by, and the trial counts the claim steps use. */
  modelProfile?: ModelEndpointProfile;
  /** @model: the guest harness of the tier's Sandbox seats (`JR2_MODEL_GUEST_HARNESS`, ADR-0086), or
   * absent for jr2's own engine. It keys the scorecard apart (`lib/model-guest.ts`). */
  modelGuestHarness?: GuestHarnessName;
  /** The one port-forward to this scenario's Orchestrator that every status read (`readRun`, @model)
   * and the feed (`recordFeed`, @kind) use. Opened on the first use, closed in `cleanup`, opened
   * again when a read finds it dead. */
  private orchestrator?: Promise<{ url: string; token: string; close: () => void }>;
  /** Extra env for the `jr2` binary — @kind publishes the fake provider's address here, because a
   * deployment-varying endpoint rides env and never a committed literal (ADR-0019). */
  private extraEnv: Record<string, string> = {};
  /** The publish token this scenario's server boots with (ADR-0069): what `PUT /assembly` alone
   * accepts. The fixture plays `jr2 up`, which reads it from the instance Secret. */
  readonly publishToken = randomBytes(16).toString("hex");
  /** The Instance token this scenario's server boots with (the fixture plays `jr2 up`'s Secret). */
  private readonly token = randomBytes(16).toString("hex");
  /** The named Caller tokens this scenario made (ADR-0078), by name: the values, which the fixture
   * gives the server only as digests, in a file the server reads (`JR2_CALLER_DIGESTS`). */
  readonly callerTokens = new Map<string, string>();
  /** The scopes of each named Caller token this scenario declared, for the config's one `callers` line. */
  readonly callerScopes = new Map<string, Record<string, unknown>>();
  /** Extra env for the host-booted orchestrator: an instance option of a scenario, such as the
   * address of the Instance Effector that a `mac` Hook's check goes to (`JR2_INSTANCE_EFFECTOR`). */
  readonly serverEnv: Record<string, string> = {};
  /** What a scenario's own fixtures close in `cleanup` (a fake Instance Effector). */
  readonly closers: Array<() => Promise<void>> = [];
  /** @kind: the run's feed as the Orchestrator sent it, from `recordFeed` on (SSE frames, raw). */
  feed = "";

  /** @kind: add a variable to the env of each later `jr2` command of this scenario, such as a switch
   * that the kind instance's config reads (`JR2_E2E_SERVICE_MONITOR`). */
  setCliEnv(name: string, value: string): void {
    this.extraEnv[name] = value;
  }

  /** Allocate a fresh, isolated instance folder. Called from the `Before` hook. */
  async setup(): Promise<void> {
    await mkdir(TMP_BASE, { recursive: true });
    this.dir = await mkdtemp(join(TMP_BASE, "inst-"));
  }

  /**
   * @kind: take over the Instance that this worker's last scenario left at rest, or set up a fresh
   * one, which this scenario then converges and leaves to the next (`lib/shared-kind.ts`).
   */
  async setupSharedKind(): Promise<void> {
    this.sharesKind = true;
    if (sharedKind === undefined) return this.setupKind();
    Object.assign(this, sharedKind.fields);
    this.extraEnv = { ...sharedKind.env };
    this.last = sharedKind.converge;
  }

  /** @kind: whether this scenario may leave its Instance to the next one, and take one over. */
  sharesKind = false;

  /** @kind: whether the Instance of this scenario converged before the scenario started. */
  get tookOver(): boolean {
    return this.sharesKind && sharedKind !== undefined;
  }

  /** @kind: the converge passed, so the later scenarios of this worker can take the Instance over. */
  async shareConverged(converge: CliResult): Promise<void> {
    if (!this.sharesKind) return;
    const fields = Object.fromEntries(SHARED_FIELDS.map((name) => [name, this[name]])) as SharedKind["fields"];
    sharedKind = {
      fields,
      env: { ...this.extraEnv },
      converge,
      made: await objectsOf((args) => this.kubectlHere(args)),
    };
  }

  private async kubectlHere(args: string[]): Promise<string> {
    return execKubectl(["--namespace", this.namespace!, ...args]);
  }

  /**
   * @kind: leave the shared Instance to the next scenario. `false`: this scenario takes it down.
   * A fault here fails no scenario: the next one converges a new Instance, and the line says why.
   */
  private async leaveShared(passed: boolean): Promise<boolean> {
    if (!this.tookOver) return false;
    const shared = sharedKind!;
    sharedKind = undefined;
    if (!passed) return false;
    const why = await (async () => {
      const { url, token } = await (this.orchestrator ??= this.openOrchestrator());
      return rest((args) => this.kubectlHere(args), new JR2Client(url, undefined, token), shared.made);
    })().catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    if (why !== undefined) {
      console.error(`[kind] ${this.namespace}: the shared Instance is thrown away: ${why}`);
      return false;
    }
    for (const server of [this.provider, this.anthropic, this.mcp, this.traces]) server?.reset();
    sharedKind = shared;
    return true;
  }

  /** @kind: take down the shared Instance of this worker, after its last scenario. */
  static async endShared(): Promise<void> {
    if (sharedKind === undefined) return;
    const last = new E2EWorld();
    Object.assign(last, sharedKind.fields);
    sharedKind = undefined;
    await last.cleanup(false);
  }

  /**
   * Set up the kind instance's folder (@kind scenarios) under a FRESH namespace. The Repo its
   * workflows bind is not on disk at all: it is served in-cluster by url (`lib/seed.ts`), and
   * the Repo cache clones it the first time that a Sandbox needs it (ADR-0051).
   *
   * Also starts this scenario's scripted MODEL (ADR-0038) and publishes its address to the `jr2`
   * binary. HOST-SIDE, on an ephemeral port, so `--parallel` stays safe and the tier needs neither
   * an image nor a manifest for it. The Assembly's hash is unaffected: the config file is
   * byte-identical run to run, and the varying URL materializes into the agents ConfigMap.
   */
  async setupKind(): Promise<void> {
    this.namespace = `jr2e2e-${randomBytes(3).toString("hex")}`;
    this.dir = KIND_DIR;
    // HTTPS under the tier's own CA (the instance's `caBundle`), and a key per scenario (ADR-0059):
    // `harness.provider.apiKey` is a held secret, so the only way a turn reaches this model is
    // through the Custodian. The model has a NAME, as a hosted provider has: `model` in the
    // scenario's namespace, a Service with no selector whose one endpoint is this host
    // (`modelService`, applied before the first `jr2 up`). The leaf names it, and the Custodian
    // resolves the full name as it is written (ADR-0084). The unbound echo and the fake MCP server
    // have names too, `echo` and `mcp`: an entry of the Egress list is a name and never an address
    // (ADR-0084), so the echo is an entry by its name.
    const address = await kindHostAddress();
    const svc = (name: string): string => `${name}.${this.namespace}.svc.cluster.local`;
    const model = svc(MODEL_SERVICE);
    this.providerKey = randomBytes(16).toString("hex");
    this.provider = await startFakeProvider({
      tls: issueLeaf(await fakeProviderCa(), model),
      echoTls: issueLeaf(await fakeProviderCa(), svc(ECHO_SERVICE)),
      apiKey: this.providerKey,
    });
    this.providerUrl = `https://${model}/v1`;
    this.modelEndpoint = {
      address,
      ports: { [MODEL_SERVICE]: this.provider.port, [ECHO_SERVICE]: this.provider.echo.port },
    };
    this.extraEnv.JR2_FAKE_PROVIDER_URL = this.providerUrl;
    this.extraEnv.JR2_FAKE_PROVIDER_KEY = this.providerKey;
    // The scripted Anthropic Messages model (ADR-0086): the model of each Agent whose guest harness
    // is Claude Code. pi's catalog provider `anthropic` moves to it (`harness.catalog`, ADR-0059), and
    // `ANTHROPIC_API_KEY` is a Held secret bound to its name, the `anthropic` Service. Every converge
    // preflights its models, because the kind instance's workflows name them, so it serves every
    // scenario.
    const anthropicKey = `anthropic-${randomBytes(12).toString("hex")}`;
    this.anthropic = await startFakeAnthropic({
      tls: issueLeaf(await fakeProviderCa(), svc(ANTHROPIC_SERVICE)),
      apiKey: anthropicKey,
    });
    this.modelEndpoint.ports[ANTHROPIC_SERVICE] = this.anthropic.port;
    this.extraEnv.JR2_FAKE_ANTHROPIC_URL = `https://${svc(ANTHROPIC_SERVICE)}`;
    this.extraEnv.JR2_FAKE_ANTHROPIC_KEY = anthropicKey;
    // `PROBE_KEY` (ADR-0076): a held secret bound to the same host, which the `sibling` workflow
    // grants its Agents' programs. Set for every scenario, since every converge places it.
    this.probeKey = `probe-${randomBytes(12).toString("hex")}`;
    this.extraEnv.JR2_PROBE_KEY = this.probeKey;
    // The kind instance's one Effect secret (ADR-0068), per scenario like the provider key: the
    // `called` and `asked` workflows name it, so every converge places it in the Instance Effector.
    this.echoToken = `echo-${randomBytes(12).toString("hex")}`;
    this.extraEnv.JR2_ECHO_TOKEN = this.echoToken;
    this.echoBearer = `bearer-${randomBytes(12).toString("hex")}`;
    this.extraEnv.JR2_ECHO_BEARER = this.echoBearer;
    this.echoUrl = `https://${svc(ECHO_SERVICE)}/`;
    this.extraEnv.JR2_ECHO_URL = this.echoUrl;
    // The `dispatched` workflow's target (ADR-0071): this Instance's own Orchestrator, by its
    // Service in this scenario's namespace, and the `self-token` the dispatch names. Set for every
    // scenario, since every converge loads that workflow and places its token; only the dispatch
    // scenario makes the token the Instance token (`steps/kind.steps.ts`).
    this.extraEnv.JR2_E2E_NAMESPACE = this.namespace;
    this.selfToken = `self-${randomBytes(12).toString("hex")}`;
    this.extraEnv.JR2_SELF_TOKEN = this.selfToken;
    // The three Hooks' secrets (ADR-0078): every converge places the two `mac` ones in the Instance
    // Effector and gives the Orchestrator the digest of the `token` one. The hook steps sign each
    // delivery with them, or send the token.
    this.ghHook = `gh-${randomBytes(12).toString("hex")}`;
    this.extraEnv.JR2_GH_HOOK = this.ghHook;
    this.chatSigning = `chat-${randomBytes(12).toString("hex")}`;
    this.extraEnv.JR2_CHAT_SIGNING = this.chatSigning;
    this.glHook = `gl-${randomBytes(12).toString("hex")}`;
    this.extraEnv.JR2_GL_HOOK = this.glHook;
    // The fake remote MCP server (ADR-0079): HTTPS under the tier's CA, on another port of this
    // host, by the name of the `mcp` Service, with a leaf of its own. It takes two keys, one
    // for each server of the `mcp` block that names it, so the Custodian must choose each value by
    // the Stand-in a request carries (ADR-0059): both keys are bound to one host in one header.
    const keyA = `mcp-a-${randomBytes(12).toString("hex")}`;
    const keyB = `mcp-b-${randomBytes(12).toString("hex")}`;
    this.mcpKeys = { MCP_A_KEY: keyA, MCP_B_KEY: keyB };
    this.mcp = await startFakeMcp({
      tools: [LOOKUP_TOOL],
      tls: issueLeaf(await fakeProviderCa(), svc(MCP_SERVICE)),
      tokens: [keyA, keyB],
    });
    this.modelEndpoint.ports[MCP_SERVICE] = this.mcp.port;
    this.extraEnv.JR2_FAKE_MCP_URL = `https://${svc(MCP_SERVICE)}${this.mcp.path}`;
    this.extraEnv.JR2_MCP_A_KEY = keyA;
    this.extraEnv.JR2_MCP_B_KEY = keyB;
    // The two tiers of the user's env (ADR-0059, ADR-0076), one mark each per scenario: the kind
    // config reads the two literals from env, and `modelService` makes the two envFrom Secrets.
    const mark = (tier: string): string => `e2e-mark-${tier}-${randomBytes(12).toString("hex")}`;
    this.envMarks = {
      E2E_HARNESS_ENV: mark("harness-env"),
      E2E_HARNESS_ENVFROM: mark("harness-envfrom"),
      E2E_SANDBOX_ENV: mark("sandbox-env"),
      E2E_SANDBOX_ENVFROM: mark("sandbox-envfrom"),
    };
    this.extraEnv.JR2_E2E_HARNESS_ENV = this.envMarks.E2E_HARNESS_ENV!;
    this.extraEnv.JR2_E2E_SANDBOX_ENV = this.envMarks.E2E_SANDBOX_ENV!;
    // The trace collector (ADR-0087): the kind config sends spans to `http://traces`, a plain
    // Service of the scenario's namespace on port 80, whose one endpoint is this collector. Each
    // scenario has its own, so the Orchestrator of each scenario sends to the test process.
    const traces = await startCollector({ host: "0.0.0.0" });
    this.traces = traces;
    this.modelEndpoint.ports[TRACES_SERVICE] = traces.port;
    this.modelEndpoint.plain = [TRACES_SERVICE];
  }

  /** @kind @docker: the kind tier's setup, on the Instance with Docker access (ADR-0085). */
  async setupDocker(): Promise<void> {
    await this.setupKind();
    this.dir = DOCKER_DIR;
  }

  /**
   * @kind: the names of this host's servers in the scenario's namespace (ADR-0084): `model`, `echo`,
   * `mcp` and `traces`, each a Service with no selector and an EndpointSlice whose one endpoint is this host,
   * at that server's port, as the chat Hook's follow-up host is made (`kind-hooks.steps.ts`). Port
   * 443 (port 80 for a Service in `plain`), so a url names no port. Applied before each `jr2 up`,
   * because the converge's check pod calls the model and the MCP server by their names; the
   * namespace is made here when it does not exist yet. Idempotent.
   */
  async modelService(): Promise<void> {
    if (!this.namespace || !this.modelEndpoint) return;
    const { address, ports, plain = [] } = this.modelEndpoint;
    const items: unknown[] = [{ apiVersion: "v1", kind: "Namespace", metadata: { name: this.namespace } }];
    for (const [name, port] of Object.entries(ports)) {
      const meta = { name, namespace: this.namespace };
      const [scheme, servicePort] = plain.includes(name) ? ["http", 80] : ["https", 443];
      items.push(
        {
          apiVersion: "v1",
          kind: "Service",
          metadata: meta,
          spec: { ports: [{ name: scheme, port: servicePort, targetPort: port, protocol: "TCP" }] },
        },
        {
          apiVersion: "discovery.k8s.io/v1",
          kind: "EndpointSlice",
          metadata: { ...meta, labels: { "kubernetes.io/service-name": name } },
          addressType: "IPv4",
          ports: [{ name: scheme, port, protocol: "TCP" }],
          endpoints: [{ addresses: [address] }],
        },
      );
    }
    // The Secrets that `harness.envFrom` and `sandbox.envFrom` of the kind config load (ADR-0059,
    // ADR-0076): `jr2 up` refuses a converge whose envFrom Secret does not exist.
    if (this.envMarks) {
      for (const [secret, key] of [
        ["e2e-harness-env", "E2E_HARNESS_ENVFROM"],
        ["e2e-sandbox-env", "E2E_SANDBOX_ENVFROM"],
      ] as const) {
        items.push({
          apiVersion: "v1",
          kind: "Secret",
          metadata: { name: secret, namespace: this.namespace },
          stringData: { [key]: this.envMarks[key] },
        });
      }
    }
    const list = { apiVersion: "v1", kind: "List", items };
    await new Promise<void>((resolve, reject) => {
      // A server-side apply: a client-side one copies each Secret's value into its
      // `last-applied-configuration` annotation, which no Secret of a namespace of the tier has (ADR-0059).
      const child = execFile("kubectl", ["apply", "--server-side", "-f", "-"], (err, _out, stderr) =>
        err ? reject(new Error(`kubectl apply of the model Service: ${stderr || err.message}`)) : resolve(),
      );
      child.stdin?.end(JSON.stringify(list));
    });
  }

  /**
   * @model (ADR-0066): the kind instance's shape, a real endpoint behind the Custodian. The
   * selected profile is COPIED into the instance folder as `model-endpoint.json` — a file, not
   * env, because the instance's config and definitions are evaluated in the pod too, where env
   * set here is not (the kind config says so of its own `apiKey`). The copy changes the Assembly's
   * hash only when the profile does (ADR-0069). The key alone stays on env, as a Held secret
   * (ADR-0059) the config reads at `jr2 up` and the Custodian alone receives.
   *
   * No scripted provider, no CA of the tier's own, no echo: what `@kind` fakes, this tier has.
   */
  async setupModel(): Promise<void> {
    this.dir = MODEL_DIR;
    const name = process.env.JR2_MODEL_ENDPOINT ?? "homelab";
    const source = join(MODEL_ENDPOINTS_DIR, `${name}.json`);
    const raw = await readFile(source, "utf8").catch(() => {
      throw new Error(`no endpoint profile at ${source} (JR2_MODEL_ENDPOINT=${name})`);
    });
    this.modelProfile = JSON.parse(raw) as ModelEndpointProfile;
    assert.ok(
      this.modelProfile.id && this.modelProfile.model && this.modelProfile.baseUrl,
      `the endpoint profile ${name} names id, model and baseUrl`,
    );
    // The guest harness axis (ADR-0086): the copy names it, so the instance's seats take it in the pod
    // too (`workflows/_guest.ts`). A profile off Anthropic Messages cannot run it: the recipe skips
    // before it starts anything, and a run by hand fails here with the same reason.
    this.modelGuestHarness = guestHarnessOf(process.env);
    const skip = guestSkipLine(this.modelProfile, name, this.modelGuestHarness);
    if (skip !== undefined) throw new Error(skip);
    // The namespace only now: a scenario that the axis refuses owns nothing on the cluster to delete.
    this.namespace = `jr2e2e-${randomBytes(3).toString("hex")}`;
    const copy =
      this.modelGuestHarness === undefined
        ? raw
        : `${JSON.stringify({ ...this.modelProfile, guestHarness: this.modelGuestHarness }, null, 2)}\n`;
    // The workers of one suite share the lock; any other live suite fails here, whatever its profile.
    // The axis is part of the profile's name in the lock: a suite on another axis is another profile.
    await mkdir(dirname(MODEL_LOCK), { recursive: true });
    const locked = this.modelGuestHarness === undefined ? name : `${name}+${this.modelGuestHarness}`;
    await takeProfileLock(MODEL_LOCK, { profile: locked, ...suiteOf(process.env, process) });
    // Replaced by rename, never rewritten in place: another scenario's `jr2 up` may be reading it.
    const tmp = join(MODEL_DIR, `model-endpoint.json.${randomBytes(6).toString("hex")}`);
    await writeFile(tmp, copy);
    await rename(tmp, join(MODEL_DIR, "model-endpoint.json"));
    const key = process.env.JR2_MODEL_API_KEY;
    if (key) this.extraEnv.JR2_MODEL_API_KEY = key;
    // The `mcp-then-pick` claim's fake MCP server (ADR-0079): every converge lists its tools from
    // the check pod, so it is served for every scenario. This tier has no CA of its own, so it is
    // plain HTTP with no secret. It has a name, as in @kind: the `mcp` Service of the scenario's
    // namespace, whose one endpoint is this host (`modelService`), because an Egress entry is a name
    // and never an address (ADR-0084).
    this.mcp = await startFakeMcp({ tools: [orderLookupTool(this.mcpOrders)] });
    this.modelEndpoint = {
      address: await kindHostAddress(),
      ports: { [MCP_SERVICE]: this.mcp.port },
      plain: [MCP_SERVICE],
    };
    this.extraEnv.JR2_FAKE_MCP_URL = `http://${MCP_SERVICE}.${this.namespace}.svc.cluster.local${this.mcp.path}`;
  }

  /**
   * @dist (ADR-0043): drive the kit as a USER has it. Two facts make the tier, and both live here —
   * the `jr2` is the globally installed one (see `runCli`), and the instance is a folder in the OS
   * temp dir, outside this checkout and outside any git repo. An instance inside the workspace
   * would bundle with `pnpm deploy`; the lockfile install this proves would never run.
   *
   * The name is minted lowercase here rather than taken from `mkdtemp`, whose suffix may carry
   * uppercase: it becomes the instance's identity, its namespace, AND the repository half of every
   * Sandbox Image tag — and a docker repository may not be mixed case.
   */
  async setupDist(kit: InstalledKit): Promise<void> {
    const name = `jr2dist-${randomBytes(4).toString("hex")}`;
    this.dir = join(tmpdir(), name);
    await mkdir(this.dir);
    this.namespace = name;
    this.dist = kit;
    // The bundle's frozen install runs inside a staged COPY of the instance, and the stage drops
    // `.npmrc` along with the other credential files (ADR-0043) — so the registry reaches that
    // install the way a deployment-varying value should, on the environment `jr2 up` inherits and
    // passes down. A real user's private registry travels the same road.
    this.extraEnv.npm_config_registry = kit.registry;
  }

  /** Tear the scenario down: stop the orchestrator (if any) and delete what the scenario owns —
   * its namespace on the cluster (runs, store, Sandboxes go with it) and its temp folder. */
  async cleanup(passed: boolean): Promise<void> {
    for (const close of this.closers.splice(0)) await close().catch(() => {});
    const left = await this.leaveShared(passed);
    await this.closeOrchestrator();
    await this.stopServer();
    if (left) return;
    await this.stub?.close();
    this.stub = undefined;
    await this.provider?.close();
    this.provider = undefined;
    await this.anthropic?.close();
    this.anthropic = undefined;
    await this.mcp?.close();
    this.mcp = undefined;
    await this.traces?.close();
    this.traces = undefined;
    if (this.namespace) {
      await execKubectl(["delete", "namespace", this.namespace, "--ignore-not-found", "--wait=false"]).catch(() => {});
    }
    // @kind's instance folder is the ONE exception: it is a workspace package shared by every
    // scenario, so its scenarios own a namespace and nothing on disk. @dist's temp folder is its
    // own, and goes.
    if (this.dir && this.dir !== KIND_DIR && this.dir !== MODEL_DIR && this.dir !== DOCKER_DIR) {
      await rm(this.dir, { recursive: true, force: true });
    }
  }

  /** Restart the orchestrator against the same instance — the restore path (ADR-0007/0012). It
   * publishes nothing: `current` persists under `.jr2`, and the boot serves it (ADR-0069). */
  async restartServer(): Promise<void> {
    await this.stopServer();
    await this.bootServer();
  }

  /**
   * @model: one run's status, as `jr2 status <runId>` prints it, read from the Orchestrator API that
   * verb uses (`GET /runs/:runId`) with the same credential: the Instance token from the
   * `jr2-instance` Secret, over a port-forward of the `jr2-orchestrator` Service (ADR-0019).
   * `undefined` for a run the Orchestrator does not know.
   *
   * Why not the verb: a claim polls every run in flight every 2 s, and each `jr2 status` is a Node
   * process and a port-forward of its own, about 0.4 host cores per trial in flight. One forward
   * per scenario costs one kubectl process. A read that fails opens the forward again and reads
   * once more, so a forward that died costs one read, not the trial.
   */
  async readRun(runId: string): Promise<RunStatus | undefined> {
    for (let attempt = 0; ; attempt++) {
      const opened = (this.orchestrator ??= this.openOrchestrator());
      try {
        const target = await opened;
        // Bounded, so a forward that hangs, rather than dies, is opened again too.
        const bounded: FetchLike = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(READ_RUN_MS) });
        return await new JR2Client(target.url, bounded, target.token).read(runId);
      } catch (err) {
        if (attempt > 0) throw err;
        // Only the reader that saw this forward fail replaces it: another read may have done so already.
        if (this.orchestrator === opened) await this.closeOrchestrator();
      }
    }
  }

  /**
   * @kind: keep the run's feed (`GET /runs/:runId/events`, the Instance band) in `feed` until
   * `cleanup`, for the failure dump. Its Effect lines carry each Effect's output (ADR-0067): a
   * push's outcome, its reason and its stage. The feed replays none of them on attach, and the
   * Workspace's Effector that made them is reaped with the Workspace, so no later read finds them. A
   * read that fails writes its reason into `feed`, and the scenario goes on.
   */
  recordFeed(runId: string): void {
    const stop = new AbortController();
    this.closers.push(async () => stop.abort());
    const keep = (text: string) => {
      this.feed = (this.feed + text).slice(-FEED_KEEP);
    };
    void (async () => {
      const target = await (this.orchestrator ??= this.openOrchestrator());
      const res = await fetch(`${target.url}/runs/${encodeURIComponent(runId)}/events`, {
        headers: { authorization: `Bearer ${target.token}`, accept: "text/event-stream" },
        signal: stop.signal,
      });
      if (!res.ok || !res.body) return keep(`<the feed answered HTTP ${res.status}>\n`);
      const decoder = new TextDecoder();
      for await (const chunk of res.body) keep(decoder.decode(chunk, { stream: true }));
      keep("<the feed ended>\n");
    })().catch((err: unknown) => {
      if (!stop.signal.aborted) keep(`<the feed failed: ${err instanceof Error ? err.message : String(err)}>\n`);
    });
  }

  private async openOrchestrator(): Promise<{ url: string; token: string; close: () => void }> {
    const namespace = this.namespace;
    assert.ok(namespace, "a cluster scenario has its namespace set before it reads a run");
    const token = await kubectlKube.readSecret({ namespace, name: INSTANCE_SECRET, key: "JR2_INSTANCE_TOKEN" });
    assert.ok(token, `the ${INSTANCE_SECRET} Secret in ${namespace} holds the Instance token (\`jr2 up\` writes it)`);
    const fwd = await kubectlKube.portForward({ namespace, service: ORCHESTRATOR_SERVICE, port: ORCHESTRATOR_PORT });
    return { ...fwd, token };
  }

  private async closeOrchestrator(): Promise<void> {
    const opened = this.orchestrator;
    this.orchestrator = undefined;
    (await opened?.catch(() => undefined))?.close();
  }

  /** The Instance token as a bearer header — what the CLI sends after resolving its target. */
  authHeaders(): Record<string, string> {
    const token = this.server?.token;
    assert.ok(token, "the fixture server was booted with an Instance token (ADR-0013)");
    return { authorization: `Bearer ${token}` };
  }

  /** The stub Harness's url (started on first use) — passed as run-input `endpoint` (ADR-0011). */
  async stubHarnessUrl(): Promise<string> {
    this.stub ??= await startStubHarness();
    return this.stub.url;
  }

  /** Set what the stub Harness settles at each sweep from now on: the Usage of the Submission that
   * runs, and the delay before it writes the Settlement (ADR-0087). Starts the stub if needed. */
  async scriptStub(script: StubScript): Promise<void> {
    await this.stubHarnessUrl();
    this.stub!.settleWith(script);
  }

  /** What the stub has been asked to run so far: one entry per admitted Turn, carrying the slot
   * key and the DEFINITION the Machine handed it (ADR-0049). Empty until the stub is started. */
  stubAdmissions(): Admission[] {
    return this.stub?.admissions ?? [];
  }

  /** Run `jr2 <args>` against this instance, capturing stdout/stderr/exit code into `last`.
   * While serving on the host, the target rides `JR2_URL`/`JR2_TOKEN` — the supported "attach to a
   * deployed orchestrator" path (ADR-0009). @kind and @dist set neither: the verbs resolve the
   * REAL way (current kube context + `-n <scenario namespace>` → Secret + port-forward, ADR-0019).
   *
   * WHICH binary is the @dist tier's whole point (ADR-0043): there the command is the bare name
   * `jr2`, found on a PATH that starts with the throwaway global prefix, so the thing under test is
   * an npm install of the published package — shim, `files:` list, prod dependency chain and all.
   * Everywhere else it is this checkout's `bin/jr2.js`, run by this node.
   *
   * `env` adds variables for one call: a @kind step sends a named Caller token with `JR2_URL` and
   * `JR2_TOKEN` over its own port-forward, as a CI job outside the cluster does.
   *
   * `namespaced: false` is for the verbs that address no instance at all: `jr2 gc` decides what is
   * garbage by asking the WHOLE cluster (ADR-0039), so a namespace flag would narrow nothing — and
   * a step must invoke it the way a user does. */
  async runCli(
    args: string[],
    opts: { namespaced?: boolean; as?: string; env?: Record<string, string>; input?: string } = {},
  ): Promise<CliResult> {
    const started = this.startCli(args, opts);
    if (opts.input !== undefined) started.child.stdin?.end(opts.input);
    const code = await new Promise<number>((resolve) => {
      started.child.on("close", (c) => resolve(c ?? 0));
    });
    this.last = { ...started.output(), code };
    return this.last;
  }

  /** `jr2 …` started and not waited for: a verb that runs until it is stopped (`jr2 workspace
   * forward`). The step reads its output so far and ends it. `runCli` is this, waited for. */
  startCli(
    args: string[],
    opts: { namespaced?: boolean; as?: string; env?: Record<string, string>; input?: string } = {},
  ): { child: ChildProcess; output: () => { stdout: string; stderr: string } } {
    const base = this.sealedEnv();
    // `as`: the named Caller token whose value the binary sends (ADR-0078), with the address as the
    // `--url` flag, the way a CI job outside the cluster attaches.
    const callerToken = opts.as === undefined ? undefined : this.callerTokens.get(opts.as);
    assert.ok(opts.as === undefined || callerToken, `the scenario made no Caller token "${opts.as}"`);
    const env: NodeJS.ProcessEnv =
      this.server && callerToken
        ? { ...base, ...this.extraEnv, JR2_TOKEN: callerToken }
        : this.server
          ? { ...base, ...this.extraEnv, JR2_URL: this.server.url, JR2_TOKEN: this.server.token }
          : { ...base, ...this.extraEnv };
    // `env`: what one call adds, such as `JR2_URL` and `JR2_TOKEN` for a Caller on a cluster.
    Object.assign(env, opts.env);
    const target = this.server && callerToken ? [...args, "--url", this.server.url] : args;
    const full = this.namespace && opts.namespaced !== false ? [...target, "-n", this.namespace] : target;
    if (this.dist) env.PATH = `${this.dist.binDir}:${process.env.PATH ?? ""}`;
    const child = this.dist
      ? spawn("jr2", full, { cwd: this.dir, env })
      : spawn(process.execPath, [BIN, ...full], { cwd: this.dir, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    return { child, output: () => ({ stdout, stderr }) };
  }

  /** How another program runs this scenario's `jr2`, as `startCli` runs it: the argv before jr2's
   * own words, and the env. For a program that starts `jr2` itself, such as ssh's ProxyCommand. */
  cliCommand(): { argv: string[]; env: NodeJS.ProcessEnv } {
    const env = { ...this.sealedEnv(), ...this.extraEnv };
    if (this.dist) return { argv: ["jr2"], env: { ...env, PATH: `${this.dist.binDir}:${process.env.PATH ?? ""}` } };
    return { argv: [process.execPath, BIN], env };
  }

  /**
   * The ambient environment, with everything that STEERS jr2 taken out of it — the tier's isolation
   * unit is the scenario (ADR-0010), and an inherited variable makes the developer's shell a
   * silent participant in it. Two classes go:
   *
   * - every `JR2_*`, because they say where to talk and as whom. An exported `JR2_URL` would point
   *   a whole suite at someone's deployed instance; `JR2_NAMESPACE` flips the orchestrator's
   *   data plane on. Each tier adds back exactly what it means to set, through `extraEnv` and the
   *   server's own pair — and the ones a scenario's config reads (`JR2_KIT_REGISTRY`) come from the
   *   instance's `.env`, which is a file the step wrote, not an inheritance.
   * - `KUBECONFIG`, but only where there is no cluster in the story. `@kind` and `@dist` own a
   *   namespace on a real cluster and need the real one; everywhere else a run-verb that falls
   *   through to the kube path must find nothing, rather than whatever cluster the developer last
   *   used. This is the leak that made `cli-contract.feature`'s exit-code scenario hang for 120s
   *   against an unreachable home cluster instead of failing in milliseconds.
   */
  private sealedEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith("JR2_")) delete env[key];
    if (!this.namespace) env.KUBECONFIG = "/dev/null";
    return env;
  }

  /** Where the fixture writes the named Callers' digests: outside the Assembly's files. */
  private callerDigestsFile(): string {
    return join(this.dir, ".jr2-caller-digests.json");
  }

  /**
   * Declare a named Caller token in the instance's `jr2.config.ts` and make its value (ADR-0078),
   * as `jr2 up` does: the value stays here, and the server gets its sha-256 alone, in the file it
   * reads. Before serving: the config rides the Assembly the fixture publishes. A scenario can
   * declare more than one: the one `callers` line names each token declared so far.
   */
  async declareCallerToken(name: string, may: Record<string, unknown>): Promise<void> {
    const config = join(this.dir, "jr2.config.ts");
    this.callerScopes.set(name, may);
    const tokens = Object.fromEntries([...this.callerScopes].map(([n, m]) => [n, { may: m }]));
    const line = `  callers: { tokens: ${JSON.stringify(tokens)} },`;
    const text = (await readFile(config, "utf8")).replace(/\n {2}callers: \{ tokens: .*\},$/m, "");
    const declared = text.replace("export default defineConfig({", `export default defineConfig({\n${line}`);
    assert.notEqual(declared, text, "the scaffolded config has a defineConfig call to declare the token in");
    await writeFile(config, declared);
    const value = mintCallerToken();
    this.callerTokens.set(name, value);
    const digests = Object.fromEntries([...this.callerTokens].map(([n, v]) => [n, callerTokenDigest(v)]));
    await writeFile(this.callerDigestsFile(), JSON.stringify(digests));
  }

  /** Scaffold the instance with the real `jr2 init` (gives it `ping` + config). */
  async init(): Promise<void> {
    const r = await this.runCli(["init"]);
    if (r.code !== 0) throw new Error(`jr2 init failed (${r.code}): ${r.stderr}`);
  }

  /** Copy the `loop` fixture into `workflows/` BEFORE serving, so boot discovery finds it. */
  async addLoopWorkflow(): Promise<void> {
    await this.addFixtureWorkflow("loop");
  }

  /** Copy any `e2e/fixtures/<name>.ts` workflow into the instance BEFORE serving. */
  async addFixtureWorkflow(name: string): Promise<void> {
    await this.installFixtureWorkflow(name, name);
  }

  /** Install a fixture under a DIFFERENT workflow name — how a scenario replaces a workflow's code
   * while keeping its identity, which is what `jr2 up` does after an edit (ADR-0030). */
  async installFixtureWorkflow(fixture: string, name: string): Promise<void> {
    await mkdir(join(this.dir, "workflows"), { recursive: true });
    await copyFile(
      fileURLToPath(new URL(`../fixtures/${fixture}.ts`, import.meta.url)),
      join(this.dir, "workflows", `${name}.ts`),
    );
  }

  /** Boot the server entrypoint (the deployed process, ADR-0019), wait for its announce line, and
   * publish the instance's Assembly (ADR-0069). Host-only — @kind never calls this; its
   * orchestrator runs in-cluster, deployed by `jr2 up`. */
  async startServer(): Promise<void> {
    await this.bootServer();
    await this.publish();
  }

  /**
   * Publish the instance's Assembly through the door, as `jr2 up` does (ADR-0069): `workflows/`,
   * `jr2.config.ts` and `images/`, packed by the Assembly codec and named by the Assembly hash,
   * with the publish token. No `node_modules`: the published tree lands under `.jr2/assemblies/`
   * in this folder, so a bare name resolves from the suite's own `node_modules`, the way an
   * Assembly resolves from the Kit image. A step that edits a workflow after boot calls this again.
   * Returns the door's answer; a refusal throws unless `expectRefusal` is set.
   */
  async publish(opts: { expectRefusal?: boolean; token?: string; kitVersion?: string } = {}): Promise<PublishAnswer> {
    assert.ok(this.server, "the orchestrator is serving");
    const staging = await mkdtemp(join(tmpdir(), "jr2-e2e-assembly-"));
    try {
      for (const name of ["workflows", "jr2.config.ts", "images"]) {
        if (existsSync(join(this.dir, name))) await cp(join(this.dir, name), join(staging, name), { recursive: true });
      }
      const hash = await assemblyHash(staging);
      const res = await fetch(`${this.server.url}/assembly`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${opts.token ?? this.publishToken}`,
          "content-type": "application/x-tar",
          "jr2-kit-version": opts.kitVersion ?? KIT_VERSION,
          "jr2-assembly-hash": hash,
        },
        body: new Uint8Array(await packAssembly(staging)),
      });
      const answer: PublishAnswer = { status: res.status, hash, body: (await res.json()) as PublishAnswer["body"] };
      if (!opts.expectRefusal) {
        assert.equal(res.status, 200, `the fixture's publish was refused: ${JSON.stringify(answer.body)}`);
      }
      this.published = answer;
      if (res.status === 200) {
        this.currentHash = hash;
        if (!this.publishedHashes.includes(hash)) this.publishedHashes.push(hash);
      }
      return answer;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  /** Where Assembly `hash` lives on this instance's state volume (ADR-0069): its tree and its
   * record. The host-booted fixture's volume is the instance folder's `.jr2/`. */
  assemblyPaths(hash: string): { tree: string; record: string } {
    const dir = join(this.dir, ".jr2", "assemblies");
    return { tree: join(dir, hash), record: join(dir, `${hash}.json`) };
  }

  /** Which halves of Assembly `hash` are on the volume: a collection removes both. */
  assemblyOnVolume(hash: string): { tree: boolean; record: boolean } {
    const paths = this.assemblyPaths(hash);
    return { tree: existsSync(paths.tree), record: existsSync(paths.record) };
  }

  /** Remove Assembly `hash` from the volume by hand, as a volume that lost it would (ADR-0069).
   * Only while the orchestrator is down: a live process keeps what it imported. */
  async removeAssembly(hash: string): Promise<void> {
    assert.equal(this.serverProc, undefined, "the volume is edited while the orchestrator is down");
    const paths = this.assemblyPaths(hash);
    await rm(paths.tree, { recursive: true, force: true });
    await rm(paths.record, { force: true });
  }

  /** Boot the server entrypoint and wait for its announce line, publishing nothing: a restart
   * boots from `current` (ADR-0069). */
  async bootServer(): Promise<void> {
    const proc = spawn(process.execPath, [SERVER_BIN], {
      cwd: this.dir,
      env: {
        // Sealed like the CLI's, and for a sharper reason: the entrypoint's data-plane switch is
        // `JR2_NAMESPACE !== undefined` (`server.ts`, ADR-0069), so one exported variable would
        // turn `e2e/features/workspace.feature`'s "faults pointedly, having no cluster" into a real
        // Sandbox provisioned on whatever cluster the developer was pointed at.
        ...this.sealedEnv(),
        PORT: "0",
        HOST: "127.0.0.1",
        // The metrics port (ADR-0087) on an ephemeral port too: the announce line gives its URL.
        JR2_METRICS_PORT: "0",
        JR2_INSTANCE_TOKEN: this.token,
        JR2_PUBLISH_TOKEN: this.publishToken,
        // The named Callers' digests (ADR-0078), as `jr2 up` mounts them.
        ...(this.callerTokens.size ? { JR2_CALLER_DIGESTS: this.callerDigestsFile() } : {}),
        ...this.serverEnv,
      },
    });
    this.serverProc = proc;
    proc.stderr?.on("data", (d: Buffer) => (this.serverStderr += d.toString()));
    // The entrypoint announces one JSON object per line; the `{ url }` line is the address. Its
    // other stdout lines are log lines (`jr2.orchestrator …`, ADR-0087): only a line that starts
    // with `{` is an announcement.
    const announced = await new Promise<Announcement>((resolve, reject) => {
      let buf = "";
      proc.stdout!.on("data", (d: Buffer) => {
        buf += d.toString();
        for (const line of buf.split("\n").slice(0, -1)) {
          if (!line.startsWith("{")) continue;
          try {
            const parsed = JSON.parse(line) as Announcement;
            if (parsed.url) return resolve(parsed);
          } catch {
            // non-JSON noise on stdout is not the announcement
          }
        }
      });
      proc.on("close", (code) => reject(new Error(`server entrypoint exited (${code}) before announcing`)));
    });
    // Kept whole, not just the url: the boot also reports the runs it did NOT resume (ADR-0030),
    // and that line is the only place a drifted run announces itself.
    this.announced = announced;
    this.server = { url: announced.url!, token: this.token };
  }

  /** SIGINT the orchestrator and wait for it to exit (idempotent — safe to call again in cleanup). */
  async stopServer(): Promise<void> {
    const proc = this.serverProc;
    if (!proc) return;
    this.serverProc = undefined;
    this.server = undefined;
    const exited = new Promise<void>((resolve) => proc.on("close", () => resolve()));
    proc.kill("SIGINT");
    await exited;
  }

  /**
   * One request to this scenario's orchestrator with the Instance token, the answer read as JSON
   * (an empty body reads as `null`). What the Chart steps put, delete and read with (ADR-0070): no
   * verb puts or deletes a runtime Chart, so an MCP or curl is the client, and this plays it. A
   * string body goes as it is, as `application/toml` (a Chart's text); any other body goes as JSON.
   */
  async api<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
    assert.ok(this.server, "the orchestrator is serving");
    const type = body === undefined ? undefined : typeof body === "string" ? "application/toml" : "application/json";
    const res = await fetch(`${this.server.url.replace(/\/+$/, "")}${path}`, {
      method,
      headers: { ...this.authHeaders(), ...(type ? { "content-type": type } : {}) },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
  }

  /**
   * A pick's answer (ADR-0024), as the Harness reads it inside the pick's one tool call: the
   * delivery's receipt, long-polled at `GET /agents/<iid>/deliveries/<id>` until the workflow is
   * back at Rest in the Agent's state or has left it. A 503 (the orchestrator is not ready to
   * answer) is asked again.
   */
  async deliveryAnswer<T = Record<string, unknown>>(iid: string, deliveryId: string): Promise<T> {
    const path = `/agents/${encodeURIComponent(iid)}/deliveries/${encodeURIComponent(deliveryId)}`;
    for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
      const res = await this.api<T>("GET", path);
      if (res.status === 200) return res.body;
      assert.equal(res.status, 503, `GET ${path} answered ${res.status}: ${JSON.stringify(res.body)}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`GET ${path} never answered`);
  }

  /** A fixture Chart's text (`e2e/fixtures/charts/<name>.chart.toml`, ADR-0070): its TOML, as
   * the file holds it. Each door takes this string. */
  async chartText(name: string): Promise<string> {
    return readFile(fileURLToPath(new URL(`../fixtures/charts/${name}.chart.toml`, import.meta.url)), "utf8");
  }

  /** Put a fixture Chart in the instance as the Chart file `workflows/<wrapper>/<name>.chart.toml`
   * (ADR-0070). It reaches the orchestrator with the next `publish()`, as `jr2 up` would take it. */
  async addChartFile(chart: string, wrapper: string, name: string): Promise<void> {
    await mkdir(join(this.dir, "workflows", wrapper), { recursive: true });
    await copyFile(
      fileURLToPath(new URL(`../fixtures/charts/${chart}.chart.toml`, import.meta.url)),
      join(this.dir, "workflows", wrapper, `${name}.chart.toml`),
    );
  }

  /** Remove the Chart file `workflows/<wrapper>/<name>.chart.toml` from the instance. */
  async removeChartFile(wrapper: string, name: string): Promise<void> {
    await rm(join(this.dir, "workflows", wrapper, `${name}.chart.toml`));
  }

  /** The terminal stdout line parsed as JSON (the one machine-readable result a verb prints). */
  resultJson<T = Record<string, unknown>>(): T {
    const lines = (this.last?.stdout ?? "").trim().split("\n");
    return JSON.parse(lines[lines.length - 1] ?? "{}") as T;
  }
}

/**
 * The address a POD reaches this host on (@kind). `localhost` never works from a pod (ADR-0019 says
 * so where `HarnessProvider.baseUrl` is declared), and the scripted provider runs host-side — so the
 * tier has to find the one address that routes back, and the answer is not the same on every
 * machine.
 *
 * On Linux the docker daemon IS this host, so the kind bridge's gateway is this host's address on
 * the network every node is attached to. Under a VM-backed daemon (colima, Docker Desktop) that
 * gateway is the VM, and a pod dialing it reaches nothing — the host is behind a NAME the VM
 * publishes instead. Measured on colima: `host.docker.internal`, `host.lima.internal` and
 * `192.168.5.2` all answer; the bridge gateway `172.18.0.1` does not. On Linux the names are
 * meaningless and the gateway is the only answer. So the order is platform-derived, and the winner
 * is VERIFIED rather than assumed.
 *
 * Verified against the REAL listener, not by resolving a name: the provider is already up when this
 * runs, so a `curl` from inside a kind node tests the exact thing that has to work, for one
 * `docker exec`. The node is the right vantage point — a pod's egress routes through it.
 *
 * Memoized per process (and released on failure, so a bad attempt is not inherited). `--parallel`
 * gives the tier four processes, so this costs four `docker exec`s per suite run, not one per
 * scenario.
 *
 * The remaining fallback, if a daemon ever publishes the host under no reachable address at all:
 * run the provider in-cluster as a Deployment + Service and point the config at its Service DNS.
 * Host-side is preferred while ANY address answers — zero images, zero manifests, and an ephemeral
 * port per scenario, which is what keeps `--parallel` safe.
 */
let hostAddress: Promise<string> | undefined;

/** Resolved against a plain-HTTP listener of its own: the model provider serves HTTPS under a leaf
 * that must NAME the address, so the address is known before the provider starts. */
export function kindHostAddress(): Promise<string> {
  hostAddress ??= (async () => {
    const probe = createHttpServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => probe.listen(0, "0.0.0.0", resolve));
    try {
      return await resolveHostAddress((probe.address() as AddressInfo).port);
    } finally {
      probe.closeAllConnections();
      await new Promise((resolve) => probe.close(resolve));
    }
  })().catch((err: unknown) => {
    hostAddress = undefined;
    throw err;
  });
  return hostAddress;
}

/** Where the tier's provider CA lives: gitignored, beside the scenario temp folders. The instance
 * names the `.crt` as its `caBundle` by a path relative to itself (`kind-instance/jr2.config.ts`). */
const FAKE_CA_JSON = fileURLToPath(new URL("../.tmp/fake-provider-ca.json", import.meta.url));
const FAKE_CA_CRT = fileURLToPath(new URL("../.tmp/fake-provider-ca.crt", import.meta.url));

/**
 * The tier's provider CA, issued with the kit's own held-secret PKI (ADR-0059) on first need and kept:
 * four parallel workers share it, so the first to LINK its file into place wins, and every other
 * worker reads that one. Only its certificate reaches the cluster (as `caBundle`); its key signs
 * each worker's provider leaf and never leaves this host.
 *
 * Cucumber's workers are THREADS of one process, so a temp name carries random bytes, not the pid:
 * with the pid, two workers wrote one file and the second link found it already removed. The
 * `.crt` another worker's `jr2 up` may be reading is replaced by a rename, never rewritten in place.
 */
export async function fakeProviderCa(): Promise<Pem> {
  await mkdir(dirname(FAKE_CA_JSON), { recursive: true });
  const read = async (): Promise<Pem | undefined> =>
    JSON.parse(await readFile(FAKE_CA_JSON, "utf8").catch(() => "null")) as Pem | undefined;
  const mine = (path: string) => `${path}.${randomBytes(6).toString("hex")}`;
  let ca = await read();
  if (!ca) {
    const json = mine(FAKE_CA_JSON);
    await writeFile(json, JSON.stringify(issueCa("jr2-e2e-fake-provider")));
    await link(json, FAKE_CA_JSON).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    });
    await rm(json, { force: true });
    ca = (await read())!;
  }
  const crt = mine(FAKE_CA_CRT);
  await writeFile(crt, ca.cert);
  await rename(crt, FAKE_CA_CRT);
  return ca;
}

async function resolveHostAddress(port: number): Promise<string> {
  // A kind NODE, by kind's own role label: other containers can sit on the same network (the
  // registries of `just dist-up` do), and they have no curl, so the first name was not always a node.
  const node = (
    await dockerOut([
      "ps",
      "--filter",
      "network=kind",
      "--filter",
      "label=io.x-k8s.kind.role",
      "--format",
      "{{.Names}}",
    ])
  )
    .split("\n")
    .map((n) => n.trim())
    .find(Boolean);
  assert.ok(node, "the kind docker network has a node attached — is the cluster up (`just e2e-kind-up`)?");

  // Every IPAM entry that actually CARRIES a gateway, IPv4 first. Indexing entry 0 is what broke
  // here: docker lists the IPv6 subnet first on this machine, and it has no Gateway at all.
  const ipam = JSON.parse(await dockerOut(["network", "inspect", "kind", "-f", "{{json .IPAM.Config}}"])) as Array<{
    Gateway?: string;
  }>;
  const gateways = ipam
    .map((c) => c.Gateway)
    .filter((g): g is string => Boolean(g))
    .sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
  const published = ["host.docker.internal", "host.lima.internal"];
  const candidates = process.platform === "linux" ? [...gateways, ...published] : [...published, ...gateways];

  for (const candidate of candidates) {
    if (await answers(node, candidate, port)) return candidate;
  }
  throw new Error(
    `no address reaches this host from inside the kind cluster (tried ${candidates.join(", ")})\n` +
      `  the @kind tier serves its scripted model from the HOST, so pods must be able to dial back;\n` +
      `  is the cluster up (\`just e2e-kind-up\`), and does this docker daemon publish the host at all?`,
  );
}

/** Does the host's provider answer on this address, asked from inside a kind node? Any HTTP reply
 * proves the route; curl only fails the exit code when it could not connect. */
async function answers(node: string, address: string, port: number): Promise<boolean> {
  try {
    await dockerOut(["exec", node, "curl", "-s", "--max-time", "3", "-o", "/dev/null", `http://${address}:${port}/`]);
    return true;
  } catch {
    return false;
  }
}

function dockerOut(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("docker", args, (err, stdout, stderr) =>
      err ? reject(new Error(`docker ${args.slice(0, 2).join(" ")}: ${stderr || err.message}`)) : resolve(stdout),
    );
  });
}

/** kubectl, for the World's own teardown (steps have their own namespace-aware helper). */
function execKubectl(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("kubectl", args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

setWorldConstructor(E2EWorld);
