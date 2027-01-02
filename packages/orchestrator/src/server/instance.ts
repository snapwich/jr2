// The instance bootstrap (ADR-0008/0009): turn an instance folder into a *running* orchestrator.
// This is the core of the deployed app's entrypoint (`serverMain`) — the seam that assembles the
// slice-1/2/3 pieces into one process:
//
//   1. open the durable snapshot store (sqlite at `<dir>/.jr2/state.db` by default — ADR-0009);
//   2. filename-discover `workflows/*.ts` in the CURRENT ASSEMBLY's root (ADR-0069: the published
//      tree under `<dir>/.jr2/assemblies/<hash>`; none before the first publish), each def stamped
//      with that Assembly's hash (workflow name = filename, mirroring flue's
//      `agents/<name>.ts`; module contract, ADR-0011 revised by ADR-0015: `export const machine`
//      — the vocabulary rides the machine object via jr2Setup); register on the RunHost. Then the
//      named Charts (ADR-0070): the Assembly's Chart files `workflows/<wrapper>/<name>.chart.toml`
//      and the runtime Charts on the volume (`<dir>/.jr2/charts`), each admitted against its
//      wrapper and registered as the Workflow `<wrapper>/<name>`, or kept unrunnable with why;
//   3. `restore()` in-flight runs from the store (reconcile against the live world — ADR-0007),
//      each inside the Assembly its snapshot names (ADR-0069). With no current Assembly the live
//      rows wait, untouched, and the first publish restores them. Then sweep finished runs older
//      than `runs.retain` and collect every Assembly no live row holds, and again every hour (ADR-0065,
//      ADR-0069);
//   4. serve the hono HTTP surface (`createApp`) so the CLI / humans can push + control + observe.
//
// The one design point worth stating (ADR-0011 static-import doctrine): a workflow module is
// self-contained — it declares its Agents and imports `gate` itself, in its own `setup` actors;
// everything live is constructed per-invocation from serializable input (the flue client from
// `input.endpoint`). The host injects NOTHING into workflow machines; `WorkflowDef.provide`
// remains a seam for tests, not a wiring obligation.

import { errorOf, orchestratorLine } from "../lib/log.ts";
import { logParts } from "@jr2/agent-protocol/log-line";
import { harnessListener, type HarnessKeys } from "../cluster/harness-listener.ts";
import { INSTANCE_HARNESS_SERVICE } from "../config/names.ts";
import { isPlacement, placementKey } from "../cluster/placement-key.ts";
import { mkdir, readdir, stat } from "node:fs/promises";
import { KIT_VERSION, loadConfig, retainMs, STATE_VOLUME_DEFAULT, type JR2Config } from "../config/config.ts";
import { createMetrics, type LevelSample } from "../telemetry/metrics.ts";
import { countTap } from "../telemetry/metrics-tap.ts";
import { createTraceExporter } from "../telemetry/trace-export.ts";
import { createTraceBuilder, type TraceBuilder } from "../telemetry/trace-tap.ts";
import { listenMetrics, METRICS_PATH } from "../telemetry/metrics-listener.ts";
import { createTap, httpClass } from "../turns/tap.ts";
import { kubeRelists } from "../cluster/kube-watch.ts";
import { attachDialRetries } from "../cluster/workspace-kube.ts";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { statSync } from "node:fs";
import {
  bytesUnder,
  ConversationStore,
  deleteOrphanConversations,
  fileSystemBytes,
  guardSpace,
  quantityBytes,
} from "../runs/conversations.ts";
import {
  assemblyDoor,
  heldAssemblies,
  heldAssembly,
  removeStaging,
  resolveAssembly,
  type AssemblyDoor,
  type CurrentAssembly,
  type ResolvedAssembly,
} from "../assembly/assembly.ts";
import { assemblyRefusals, type LoadedWorkflow } from "../assembly/assembly-checks.ts";
import {
  chartName,
  NamedCharts,
  readChartFiles,
  readRuntimeCharts,
  splitChartName,
  type ChartCounts,
  type ChartFile,
} from "../chart/charts.ts";
import type { ImageRefs } from "../config/images.ts";
import { partsOf } from "../authoring/parts.ts";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import { boundConnections } from "../lib/connection-bound.ts";
import { serve } from "@hono/node-server";
import type { AnyStateMachine } from "xstate";
import { createEchoPush, createLiveSetPush, createTitleAsk, harnessDialRetries } from "../turns/harness-client.ts";
import { harnessWireOf, type HarnessPinned } from "../turns/harness-transport.ts";
import { createApp } from "./http.ts";
import { RunHost, type RunRecord, type WorkflowDef, type RestoreOutcome } from "../runs/run-host.ts";
import { SqliteSnapshotStore, type SnapshotStore } from "../runs/snapshot-store.ts";
import { createAuthenticator, loadSigningKey, mintInstanceToken, namedTokens } from "../config/tokens.ts";
import type { SandboxPort } from "../authoring/workspace.ts";
import { jwtAuthenticator } from "../config/callers.ts";
import {
  WORKFLOW_NAME,
  createMacClient,
  EFFECTOR_TLS_PORT,
  instanceEffectorTransport,
  pinnedEffectorTransport,
  type EffectorPlacement,
  type EffectorTarget,
  type EffectorTransport,
  type HookMac,
} from "../effects/effector-wire.ts";
import type { Duplex } from "node:stream";
import { createHookPost, hookDoor, type HookPost } from "./hooks.ts";
import type { CommandPods } from "../effects/command-pods.ts";
import { functionService, type FunctionServiceOptions } from "../effects/function-service.ts";
import { functionBounds } from "../config/config.ts";
import { findFunctionCode } from "../assembly/function-code.ts";
import { functionTrees } from "../assembly/function-tree.ts";
import { scriptNodeClasses } from "../assembly/functions.ts";
import { INSTANCE_PLACEMENT } from "@jr2/agent-protocol/wire";

export type InstanceOptions = {
  /** The instance folder: the state volume `.jr2/` (its `state.db` unless `store` is supplied, and
   * its published Assemblies). Nothing else in it is read: the Workflows are the current
   * Assembly's (ADR-0069). */
  dir: string;
  /** The size of the state volume claim, as `jr2 up` applied it (`JR2_STATE_VOLUME`, ADR-0065): the
   * space guard measures against it. Absent (host-booted), the config's `runs.volume` or `5Gi`. */
  stateVolume?: string;
  /** Which Assembly to load (ADR-0069). Default: `resolveAssembly(dir)`. The entrypoint resolves
   * it first, because it reads the config from the same root before it builds the ports. */
  assembly?: ResolvedAssembly;
  /** The publish token (ADR-0069): the one credential `PUT /assembly` accepts. Deployed, from the
   * instance Secret (`JR2_PUBLISH_TOKEN`). Default: minted per boot. */
  publishToken?: string;
  /** The image map, read when the door checks a publish (ADR-0069). Present only when deployed;
   * absent, the door does not check `file:` image contexts. */
  imageMap?: () => Promise<ImageRefs>;
  /** The digests of the mounted ConfigMaps and of the loaded digests Secrets, which
   * `GET /assembly` reports (ADR-0069, ADR-0078). Present only when deployed. */
  mounts?: () => Promise<Record<string, string>>;
  /** Called after a publish has landed and the Workflows swapped: the new current Assembly, its
   * config and its Machines, which the entrypoint swaps into the ports (ADR-0069). Synchronous, so
   * the swap cannot half-apply. */
  onPublish?: (published: {
    current: CurrentAssembly;
    config: JR2Config | undefined;
    workflows: LoadedWorkflow[];
  }) => void;
  /** Called after the restore a boot with no current Assembly deferred, which the first publish
   * that lands runs (ADR-0069): the hash it landed, and what the restore did. The entrypoint
   * announces the runs it did not resume. A boot with a current Assembly never calls it: its
   * outcome is `RunningInstance.restored`. */
  onRestore?: (outcome: { assembly: string } & RestoreOutcome) => void;
  /** Called with the hashes the hourly sweep collected, when it collected any (ADR-0069): the
   * entrypoint announces them as one line. The boot's collection is `RunningInstance.collected`;
   * a publish's rides its answer. Default: one log line. */
  onCollect?: (collected: string[]) => void;
  /** How one Assembly's Workflows are imported from its root. Default: `loadWorkflows`. A test
   * seam, so a test can count the imports per Assembly that the ESM cache would hide. */
  importWorkflows?: (root: string) => Promise<LoadedWorkflow[]>;
  /** Listen port. Default 0 → an ephemeral port (read back from the running instance's `url`). */
  port?: number;
  /** Listen hostname. Default `127.0.0.1`. */
  hostname?: string;
  /** Override the durable store. Default: sqlite at `<dir>/.jr2/state.db`. */
  store?: SnapshotStore;
  /** Override the kept conversations (ADR-0023). Default: sqlite at `<dir>/.jr2/conversations.db`,
   * or in memory when `store` is supplied. The space guard watches only the default file. */
  conversations?: ConversationStore;
  /** Probe the live world before re-attaching on restore (ADR-0007). Default: always present. */
  reconcile?: (run: RunRecord) => boolean | Promise<boolean>;
  /** The Sandbox backend for `workspace()` workflows (ADR-0012). Composed by the caller — wired
   * whenever the process is deployed (ADR-0069); absent = an instance without a data plane, whose
   * `workspace()` runs fault pointedly. */
  sandbox?: SandboxPort;
  /** The Instance Harness base URL (ADR-0031) — where a `workspace: "none"` Turn is admitted.
   * The entrypoint derives it from the pod's namespace (deterministic Service DNS); absent,
   * such a Turn without an explicit `endpoint` faults pointedly. */
  instanceHarness?: string;
  /** The name this Orchestrator gives itself at another Orchestrator's door (ADR-0071): a foreign
   * dispatch's `dispatchedBy.instance`. The entrypoint passes the pod's namespace; absent, a foreign
   * dispatch names an unnamed caller. */
  orchestratorName?: string;
  /** The Instance Effector's address, `host:port` (ADR-0068): the Instance Custodian's Service on
   * 8444, where an Effect placed at the Instance and a Hook's `mac` check are sent. The entrypoint
   * derives it from the pod's namespace; absent, such an Effect faults pointedly. */
  instanceEffector?: string;
  /** The Instance Effector's public key, raw 32 bytes in base64, which `jr2 up` gives (ADR-0058):
   * the one key that its mutual TLS accepts. The Orchestrator proves `placementKey(signingKey,
   * "instance")`. Absent with `instanceEffector`: an Effect placed there faults, naming the key. */
  instanceEffectorKey?: string;
  /**
   * The public key of each placement's Harness in a Custodian (ADR-0058): a seam, read for each
   * connection. Later it reads the status of the Workspace object, and the Instance's config for
   * `instance`. Given, the Agent's wire to such a Harness is mutual TLS (`harness-client.ts`), and
   * the listener for Harnesses serves (`harnessListenerPort`). Absent, each Harness is dialed on the
   * plain path, with no credential (the stub Harness, a unit test's Harness).
   */
  harnessKeys?: HarnessKeys;
  /** The port of the listener for Harnesses (ADR-0058): `HARNESS_LISTENER_PORT`, 9443, in a pod.
   * Only with `harnessKeys`. Default 0, a port the kernel gives. */
  harnessListenerPort?: number;
  /** Where the Effector of a Sandbox's Custodian is (ADR-0068): the Custodian's address and the
   * Effector's public key, from the status of the Workspace object, read for each request. A push,
   * a file-body http and a credentialed command go there on the mutual TLS of the placement
   * (ADR-0058), port 8444. Absent, those Effects fault pointedly. */
  sandboxCustodians?: SandboxCustodians;
  /** Makes each TCP connection of the mutual TLS to an Effector. Injectable for socket-free tests. */
  effectorConnect?: (host: string, port: number) => Duplex;
  /** The Command pods (ADR-0068): a credentialed command writes a Command object, and the
   * Orchestrator deletes it when it has read the outcome. The sweep deletes each one whose run is
   * not live. Absent, a credentialed command faults pointedly. */
  commandPods?: CommandPods;
  /** The pods of functions, and the Workspace objects whose Scripts they serve (ADR-0001, ADR-0090). The Orchestrator holds
   * the ready script pods that the current Assembly asks for, and the sweep deletes each Function object whose run is not
   * live or whose function ended. Absent, a Script and a Query fault. */
  functions?: Pick<FunctionServiceOptions, "pods" | "workspaceObject" | "runner">;
  /** The key that each placement key and each Harness's control credential derive from (ADR-0013,
   * ADR-0058). Default: `<dir>/.jr2/secret`, minted on first boot. Supply it when the instance
   * folder must stay untouched (tests). */
  signingKey?: Buffer;
  /** The Instance token to authenticate with (ADR-0013/0019). Deployed, `jr2 up` materializes it in
   * the instance's Secret and the entrypoint passes it here, so a pod restart keeps the credential
   * the CLI reads from that Secret. Default: minted per boot. */
  instanceToken?: string;
  /** The digests of the named Caller tokens, by name (ADR-0078), read on each request. Deployed, the
   * entrypoint reads them from the `jr2-caller-digests` mount. The current Assembly's config gives
   * each name its scopes. Default: none, so only the Instance token is a Caller. */
  callerDigests?: () => Readonly<Record<string, string>>;
  /** The digests of the `token` Hooks' secrets, by secret name (ADR-0078), read on each delivery.
   * Deployed, the entrypoint reads them from the `jr2-hook-digests` mount. Default: none, so a
   * `token` Hook refuses each delivery. */
  hookDigests?: () => Readonly<Record<string, string>>;
  /** The `mac` check of a Hook's delivery (ADR-0068, ADR-0078). Default: over the Instance
   * Effector's mutual TLS when `instanceEffector` and `instanceEffectorKey` are set, else none, so a
   * `mac` Hook answers 503. A test injects its own. */
  hookMac?: HookMac;
  /** The follow-up post of a Hook kind's answer, such as the reply to a Slack click (ADR-0011,
   * ADR-0068). Default: one `http` call over the Instance Effector's mutual TLS when
   * `instanceEffector` and `instanceEffectorKey` are set, else none, so a follow-up fails and the hook
   * log says so. A test injects its own. */
  hookPost?: HookPost;
  /** The port of the metrics listener (ADR-0087). Default 0: a port that the kernel gives. */
  metricsPort?: number;
  /** How long one text of the metrics answers each scrape (`METRICS_CACHE_MS`). Tests that scrape
   * at once after a change give 0. */
  metricsCacheMs?: number;
  /** The `fetch` with which the trace exporter posts to the config's `traces.endpoint` (ADR-0087).
   * Default: the global `fetch`. A test injects its own. */
  traceFetch?: typeof fetch;
};

export type RunningInstance = {
  host: RunHost;
  /** The base URL the HTTP surface is reachable at (with the resolved port). */
  url: string;
  /**
   * The Instance token this boot serves under (ADR-0013): the credential for gates and run
   * control. Deployed it is supplied from the instance's Secret (ADR-0019) so it survives pod
   * restarts; when minted per boot instead, only this handle knows it. The SIGNING KEY behind the
   * placement keys and the control credentials must never rotate per boot either way (see
   * `loadSigningKey`).
   */
  instanceToken: string;
  /** The publish token this boot accepts on `PUT /assembly` (ADR-0069). Fixtures read it here. */
  publishToken: string;
  /** The Assembly this process serves now (ADR-0069); `null` while it holds none. A publish
   * replaces it. */
  readonly assembly: CurrentAssembly | null;
  /** Why the boot found no current Assembly where the volume named one. */
  assemblyError?: string;
  /** Names of the workflows discovered + registered from the Assembly's `workflows/` at boot,
   * the runnable named Charts (`<wrapper>/<name>`, ADR-0070) among them. */
  workflows: string[];
  /** The named Charts (ADR-0070): the Assembly's Chart files and the runtime Charts on the volume,
   * and the ones that cannot run now, with why. Read when asked: a `PUT` or a publish changes it. */
  readonly charts: ChartCounts;
  /** The Machines of every Assembly held now (ADR-0069): the current one's, then those of each
   * Assembly a live run holds that this process can import. What the Repo pass binds: a held run's
   * Workspace mounts the Repos its own Machine binds, whatever the current Assembly binds. An
   * Assembly that cannot be imported lends nothing: its runs are drifted or failed. */
  heldMachines: () => Promise<AnyStateMachine[]>;
  /** What this boot did with the runs it found persisted (ADR-0007, ADR-0030, ADR-0069) — resumed
   * inside the Assembly each names, given up on, refused because their Assembly or their Machine
   * can no longer be read, or errored (left for the next boot to retry). The entrypoint announces
   * everything but the resumed ones. Empty when the boot had no current Assembly: those runs are
   * `waiting`. */
  restored: RestoreOutcome;
  /**
   * The live runs a boot with no current Assembly left untouched (ADR-0069). No config is bound
   * in that window, and at a Kit bump every held Assembly is still at the old Kit version, so a
   * restore now would drift runs that an image rollback could resume. The first publish that lands
   * restores them, under the config it binds (`onRestore`). Empty when the boot had a current
   * Assembly.
   */
  waiting: string[];
  /** The Assemblies this boot collected after its restore (ADR-0069): on the volume, not current,
   * and held by no live run. Sorted. */
  collected: string[];
  /**
   * The door's checks 4 to 6 over a staging directory that holds an unpacked `tree/` (ADR-0069):
   * the hash, the import and the walk, the landing, the swap. What a publish calls after the
   * unpack; a test calls it on a copied tree. In-flight runs keep the definition they started on;
   * only the next `start` sees the new code (ADR-0009).
   */
  admit: AssemblyDoor["admit"];
  /** The address of the listener for Harnesses (ADR-0058), when `harnessKeys` was given. */
  harnessListener?: AddressInfo;
  /** The URL of the metrics (ADR-0087): `GET` answers the OpenMetrics text. */
  metricsUrl: string;
  /** The address of the metrics listener. */
  metricsListener: AddressInfo;
  /** Stop the HTTP server and close the store. */
  close: () => Promise<void>;
};

/** How often the sweep looks (ADR-0065). How long an ended run's row lives is `runs.retain` of the
 * current config (`retainMs`), read at each sweep, so a publish changes it. */
const SWEEP_EVERY_MS = 60 * 60 * 1000;
/** How often the space guard looks at the state volume between two sweeps (ADR-0065). */
const GUARD_EVERY_MS = 60 * 1000;

/** The window of the event-loop lag (ADR-0087). */
export const LAG_WINDOW_MS = 15_000;
/** How often the lag's histogram samples the loop. A sample is this interval plus the lag. */
const LAG_RESOLUTION_MS = 10;

/**
 * Measure the event loop's lag (ADR-0087): `read` gives the mean lag in seconds of the last full
 * window of `windowMs`, or `undefined` before the first window ends. The window is reset by a
 * timer of its own that holds no process alive, not by a scrape, so two scrapers read the same
 * figure. `stop` ends the measure.
 */
export function watchEventLoopLag(windowMs = LAG_WINDOW_MS): { read(): number | undefined; stop(): void } {
  const delays = monitorEventLoopDelay({ resolution: LAG_RESOLUTION_MS });
  delays.enable();
  let last: number | undefined;
  const timer = setInterval(() => {
    // A window with no sample (the loop was blocked all of it) keeps the last figure.
    if (delays.count > 0) last = Math.max(0, delays.mean / 1e9 - LAG_RESOLUTION_MS / 1e3);
    delays.reset();
  }, windowMs);
  timer.unref();
  return {
    read: () => last,
    stop: () => {
      clearInterval(timer);
      delays.disable();
    },
  };
}

/**
 * The most connections that the API listener holds at one time (M-6, B-3). Its open band needs no
 * token, and any pod that is not a Sandbox reaches the port, so with no bound a client could hold
 * sockets until the process ends. Past it the oldest connection with no answer in progress goes, and
 * the new one stays (`boundConnections`): the kubelet's probe of `/healthz` comes on this port, and
 * a bound that closed the new connection would let idle sockets make the probe fail. It is above
 * the event streams' bound (`EVENT_STREAMS_MAX`), so a connection that can go is always there, and
 * the requests of the CLI and the Console still get in beside the streams.
 */
export const API_MAX_CONNECTIONS = 4096;
/**
 * The timeouts of the API listener (M-6, B-3): a client has 10 s to send the headers of a request
 * and 300 s to send its whole body (`PUT /assembly` sends the largest), so a connection that
 * sends slowly holds no socket for ever. An event stream is the answer, not the request, so no
 * timeout cuts it.
 */
export const API_LISTENER_TIMEOUTS = { headersTimeout: 10_000, requestTimeout: 300_000 } as const;

/** Boot an instance folder into a running orchestrator (discover → restore → serve). */
export async function startInstance(opts: InstanceOptions): Promise<RunningInstance> {
  // What a step of the boot opened that a later step's throw must close.
  const closeOnThrow: Array<() => Promise<void>> = [];
  try {
    return await bootInstance(opts, closeOnThrow);
  } catch (err) {
    for (const close of closeOnThrow) await close().catch(() => undefined);
    throw err;
  }
}

/** The steps of `startInstance`. A step that opens what a later throw must close pushes its close
 * on `closeOnThrow`. */
async function bootInstance(opts: InstanceOptions, closeOnThrow: Array<() => Promise<void>>): Promise<RunningInstance> {
  const hostname = opts.hostname ?? "127.0.0.1";

  // 1. Durable store. Default sqlite needs its parent dir to exist before `DatabaseSync` opens it.
  let store = opts.store;
  if (!store) {
    await mkdir(join(opts.dir, ".jr2"), { recursive: true });
    store = new SqliteSnapshotStore(join(opts.dir, ".jr2", "state.db"));
  }
  await store.init();

  // The kept conversations (ADR-0023): a second SQLite file beside `state.db` on the state volume.
  // A test that supplies its store keeps them in memory, and no guard measures a volume for it.
  const stateDir = join(opts.dir, ".jr2");
  const onVolume = !opts.conversations && !opts.store;
  const conversations =
    opts.conversations ?? new ConversationStore(onVolume ? join(stateDir, "conversations.db") : ":memory:");
  conversations.init();

  // Resolved BEFORE the host, and the signing key with it: the host derives every placement key
  // from the key (ADR-0058) — admission, stream, abort, echo go on the mutual TLS with it. The key is
  // loaded from (or minted into) the instance folder, NOT generated per process: live Sandboxes
  // outlive a restart, and their Custodians still pin the placement keys that it derived.
  // The Instance token is per-boot; the key is not. Both are served under in step 4 below.
  const instanceToken = opts.instanceToken ?? mintInstanceToken();
  const publishToken = opts.publishToken ?? mintInstanceToken();
  const signingKey = opts.signingKey ?? (await loadSigningKey(opts.dir));

  // Which Assembly this boot serves (ADR-0069). A publish that crashed before its pointer flip
  // left a `.staging-*`: it is not an Assembly, so it is removed and never read.
  await removeStaging(opts.dir);
  const resolved = opts.assembly ?? (await resolveAssembly(opts.dir));
  let current = resolved.current;

  // The Machines of each Assembly this process has imported, by hash (ADR-0069): a held Assembly
  // is imported once, whether one run holds it or fifty, and the current one shares the entry. A
  // load that fails is not kept, so a fault on the volume is tried again by the next restore. An
  // Assembly the collection removes leaves the map; Node's module cache keeps its modules, which no
  // run reaches any more.
  const imported = new Map<string, Promise<LoadedWorkflow[]>>();
  const importWorkflows = async (root: string): Promise<LoadedWorkflow[]> => {
    const loaded = await (opts.importWorkflows ?? loadWorkflows)(root);
    await findFunctionCode(root, loaded);
    return loaded;
  };
  const importAssembly = (hash: string, root: string): Promise<LoadedWorkflow[]> => {
    let loading = imported.get(hash);
    if (!loading) {
      loading = importWorkflows(root);
      imported.set(hash, loading);
      loading.catch(() => imported.delete(hash));
    }
    return loading;
  };

  /**
   * A run's Workflow inside the Assembly its snapshot names (ADR-0069): the tree and the record on
   * the volume, at this Orchestrator's Kit version, and its `workflows/<name>.ts` imported. Every
   * other answer is drift naming the hash: the snapshot is intact, and this process can no longer
   * read it. The def is not registered: the registry is the current Assembly's alone.
   */
  const resolveDef = async (blob: {
    workflow: string;
    assembly: string;
  }): Promise<WorkflowDef | { drifted: string }> => {
    const held = await heldAssembly(opts.dir, blob.assembly);
    if ("error" in held) return { drifted: `workflow "${blob.workflow}": ${held.error}` };
    let loaded: LoadedWorkflow[];
    try {
      loaded = await importAssembly(blob.assembly, held.root);
    } catch (err) {
      return {
        drifted: `workflow "${blob.workflow}": the Assembly ${blob.assembly} does not load: ${err instanceof Error ? err.message : err}`,
      };
    }
    // A named Chart's run (ADR-0070, D-B) is read by its wrapper's Machine: the Chart text it ran
    // is in the body's own snapshot, so the run holds it even when the name is gone.
    const machineName = splitChartName(blob.workflow)?.wrapper ?? blob.workflow;
    const found = loaded.find((w) => w.name === machineName);
    if (!found) {
      return {
        drifted: `workflow "${blob.workflow}": the Assembly ${blob.assembly} does not load: it holds no workflows/${machineName}.ts`,
      };
    }
    // `provide` injects nothing, as at register (ADR-0011).
    return { name: blob.workflow, machine: found.machine, provide: () => ({}), assembly: blob.assembly };
  };

  // The tap and the metrics (ADR-0087): the host and the process tell the tap what they do, and
  // the metrics count it; the levels are read at each scrape.
  const tap = createTap();
  const metrics = createMetrics({ version: KIT_VERSION });
  // The traces (ADR-0087): the exporter is always made; the span builder listens to the tap only
  // while the config sets `traces.endpoint` (`useTraces`, at the boot and at each publish).
  const exporter = createTraceExporter({
    resource: {
      version: KIT_VERSION,
      ...(opts.orchestratorName !== undefined ? { namespace: opts.orchestratorName } : {}),
    },
    ...(opts.traceFetch ? { fetch: opts.traceFetch } : {}),
  });
  let tracing: { builder: TraceBuilder; unlisten: () => void } | undefined;
  /** Send the spans to `endpoint`, or send none. A new endpoint keeps the builder and the spans that
   * wait. With none, the builder stops listening and gives the spans that wait to the exporter,
   * which counts them as lost. */
  const useTraces = (endpoint: string | undefined): void => {
    if (endpoint === undefined) {
      if (tracing) {
        tracing.unlisten();
        tracing.builder.close();
        tracing = undefined;
      }
      exporter.setEndpoint(undefined);
      return;
    }
    exporter.setEndpoint(endpoint);
    if (!tracing) {
      const builder = createTraceBuilder({ send: (span) => exporter.add(span) });
      tracing = { builder, unlisten: tap.listen(builder.listen) };
    }
  };
  /** Stop the spans at the close: the builder first, so that the spans that wait reach the
   * exporter's last send. */
  const closeTraces = async (): Promise<void> => {
    tracing?.unlisten();
    tracing?.builder.close();
    tracing = undefined;
    await exporter.close();
  };
  closeOnThrow.push(closeTraces);
  // An exemplar names its run's trace only while spans are sent.
  tap.listen(countTap(metrics, { traces: () => tracing !== undefined }));
  // The kept entries of each conversation (no text) feed the spans of tool calls and picks.
  conversations.onAppended((appended) => tap.emit({ type: "kept-entries", ...appended }));

  // The functions of the Instance (ADR-0090): one service for each run. It reads the config that applies now.
  const functions = opts.functions
    ? functionService({
        ...opts.functions,
        bounds: () => functionBounds(currentConfig?.functions),
        tree: functionTrees(opts.dir),
      })
    : undefined;
  closeOnThrow.push(async () => functions?.stop());

  const host = new RunHost({
    store,
    tap,
    reconcile: opts.reconcile,
    resolveDef,
    sandbox: opts.sandbox,
    instanceHarness: opts.instanceHarness,
    ...(opts.orchestratorName !== undefined ? { orchestratorName: opts.orchestratorName } : {}),
    // A Harness in a Custodian is dialed with mutual TLS (ADR-0058).
    ...(opts.harnessKeys ? { harnessPinned: pinnedHarnesses(signingKey, opts.harnessKeys) } : {}),
    // The Effectors (ADR-0068), each on the mutual TLS with the placement's derived key (ADR-0058):
    // the Instance Effector in the Instance Custodian, with the key that `jr2 up` gives; the Effector of a
    // Sandbox's Custodian at the address and with the key that the status of its Workspace object
    // gives.
    ...(opts.instanceEffector || opts.sandboxCustodians
      ? { effector: (placement: EffectorPlacement) => effectorTarget(placement, opts, signingKey) }
      : {}),
    ...(opts.commandPods ? { commandPods: opts.commandPods } : {}),
    ...(functions ? { functions } : {}),
    // The run-narrative echo (ADR-0023): tee a run's feed to its enclosing Workspace's Harness, on
    // that Workspace's mutual TLS (ADR-0058) — never with the Instance token, which would otherwise
    // pass through a process the Agent executes code beside. The wire push is here and
    // the fire-and-forget is the host's, so a Harness that refuses (or is gone) costs a log line.
    echo: (endpoint, pinned) => createEchoPush({ baseUrl: endpoint, ...harnessWireOf(pinned) }),
    // The live-set statement (ADR-0031): the host tells the Instance Harness which conversations
    // its live runs hold, and the Harness frees the rest. Stated only when the host knows one.
    liveSet: (endpoint, pinned) => createLiveSetPush({ baseUrl: endpoint, ...harnessWireOf(pinned) }),
    // The title of a run that got none at its start, from the model that the config names (ADR-0031).
    titles: (endpoint, pinned) => createTitleAsk({ baseUrl: endpoint, ...harnessWireOf(pinned) }),
    // A run left `live` to be retried is otherwise unexplained — the announce line names it, this
    // says why (ADR-0030). stderr, because it is a fault, not the boot's structured result.
    onRestoreError: (runId, err) =>
      console.error(orchestratorLine("restore-failed", ["run", runId], ["error", errorOf(err)])),
    // An in-process dispatch of a named Chart the current Assembly left unrunnable answers 409, as
    // the HTTP door does (ADR-0071). The registry is built after the host; this runs only at a start.
    unrunnableChart: (name): string | undefined => charts.get(name)?.unrunnable,
  });

  // The metrics listener (ADR-0087) answers from here on: before discovery, the restore and a
  // publish.
  // The figures of the state volume, from the space guard's first measure on (below).
  let volume: { used: () => number; size: () => number } | undefined;
  // The event-loop lag, by a window of the Orchestrator's own timer.
  const lag = watchEventLoopLag();
  closeOnThrow.push(async () => lag.stop());
  const processLevels = (): LevelSample[] => {
    const samples: LevelSample[] = [
      { metric: "jr2_kube_relists", value: kubeRelists() },
      { metric: "jr2_dial_retries", value: harnessDialRetries() },
      { metric: "jr2_dial_retries", value: attachDialRetries() },
      { metric: "jr2_dropped_spans", value: exporter.dropped() },
    ];
    for (const { kind, state, count } of functions?.runner.pods.counts() ?? []) {
      samples.push({ metric: "jr2_function_pods", labels: { kind, state }, value: count });
    }
    if (volume !== undefined) {
      const used = volume.used();
      const size = volume.size();
      if (Number.isFinite(used)) samples.push({ metric: "jr2_state_volume_used_bytes", value: used });
      if (Number.isFinite(size)) samples.push({ metric: "jr2_state_volume_size_bytes", value: size });
    }
    const seconds = lag.read();
    if (seconds !== undefined) samples.push({ metric: "jr2_event_loop_lag_seconds", value: seconds });
    return samples;
  };
  metrics.levels(() => host.levels());
  metrics.workflows(() => host.workflowLabels());
  metrics.levels(() => processLevels());
  const forMetrics = await listenMetrics({
    text: () => metrics.text(),
    port: opts.metricsPort ?? 0,
    hostname,
    ...(opts.metricsCacheMs !== undefined ? { cacheMs: opts.metricsCacheMs } : {}),
  });
  closeOnThrow.push(() => forMetrics.close());

  // The named Charts (ADR-0070). The runtime ones are read from the volume now, and admitted when
  // the first Assembly binds; with none current, every one waits unrunnable ("not in the current
  // Assembly") and is never deleted.
  const charts: NamedCharts = new NamedCharts({ dir: opts.dir, host });
  await charts.load();
  // The current Assembly's own Workflow names (ADR-0069, ADR-0070): its Machines and its Chart
  // files, as its record lists them. `GET /assembly` answers these; the runtime Charts the host
  // also registers are not part of an Assembly.
  let currentWorkflows: string[] = [];
  // The config of the current Assembly (ADR-0069), for what the HTTP surface reads per request: the
  // named Callers' scopes and the `cors` origins (ADR-0078). A publish replaces it.
  let currentConfig: JR2Config | undefined;

  /** Swap the registry to `loaded` and make `next` current, in one synchronous step: nothing in it
   * awaits, so no request sees half of one Assembly and half of another (ADR-0069). The named
   * Charts are re-admitted against the new Machines in the same step (ADR-0070), so a Chart never
   * starts under a wrapper it was not admitted against. Answers the named Charts that cannot run. */
  const swap = (
    loaded: LoadedWorkflow[],
    files: readonly ChartFile[],
    next: CurrentAssembly,
  ): ChartCounts["unrunnable"] => {
    const names = new Set(loaded.map((w) => w.name));
    for (const { name, machine } of loaded) {
      host.register({
        name,
        machine,
        // Nothing to inject (ADR-0011): the module imports its own actors; live clients are built
        // per-invocation from input. `provide` stays a test seam on WorkflowDef, unused here.
        provide: () => ({}),
        // The Assembly the file came from (ADR-0069): every save of a run started from it names it.
        assembly: next.hash,
      });
    }
    // A Machine's name holds no slash (ADR-0070): the named Charts are the registry's to drop.
    for (const name of host.workflows()) if (!splitChartName(name) && !names.has(name)) host.unregister(name);
    const unrunnable = charts.bind({ workflows: loaded, files, assembly: next.hash });
    current = next;
    currentWorkflows = [...loaded.map((w) => w.name), ...files.map((f) => chartName(f.wrapper, f.name))];
    return unrunnable;
  };

  // 2. Filename discovery: every `workflows/<name>.ts` of the current Assembly exports its Machine
  // by name. No current Assembly → no Workflows, and the process still serves (ADR-0048).
  if (current) {
    const booted = current;
    currentConfig = await loadConfig(booted.root);
    // The models that the Usage metrics name, and the trace endpoint (ADR-0087).
    host.useConfig(currentConfig);
    useTraces(currentConfig?.traces?.endpoint);
    const loaded = await importAssembly(booted.hash, booted.root);
    swap(loaded, await readChartFiles(booted.root, undefined, contextDirsOf(loaded)), booted);
    functions?.keepReady(booted.hash, scriptNodeClasses(loaded));
  } else {
    charts.bind({ workflows: [], files: [] });
  }

  // What holds an Assembly (ADR-0069): the live ROWS, not this process's runs, so a run this boot
  // failed to restore still holds its own; and the runs this process hosts, for a run started a
  // moment ago that has no row yet. A terminal row holds nothing.
  const holdsByHash = async (): Promise<Map<string, string[]>> => {
    const holds = await store.liveAssemblies();
    for (const [hash, runs] of host.assemblyHolds()) {
      const known = holds.get(hash) ?? [];
      holds.set(hash, [...known, ...runs.filter((r) => !known.includes(r))]);
    }
    return holds;
  };

  // Whether the boot deferred its restore to the first publish (step 3 below says why). The host
  // keeps the flag, so `/agents/*` answers 503 for a waiting run, not 404 (ADR-0026).
  if (current === null) host.deferRestore();

  // The publish door (ADR-0069). Its walk imports the tree at `assemblies/<hash>`, where it stays:
  // the config, every Workflow, then the refusals this process can see. The swap reuses what the
  // walk imported, so nothing is imported after the pointer flips.
  const assemblies = assemblyDoor({
    dir: opts.dir,
    current: () => current,
    workflows: () => currentWorkflows,
    holds: async () => heldAssemblies(opts.dir, current, await holdsByHash()),
    roots: async () => new Set((await holdsByHash()).keys()),
    onCollect: (collected) => {
      for (const hash of collected) imported.delete(hash);
    },
    load: async (root) => {
      const config = await loadConfig(root);
      const workflows = await importWorkflows(root);
      // The Assembly's Chart files (ADR-0070): the door admits each against its wrapper, and one
      // that fails refuses the publish naming the file.
      const files = await readChartFiles(root, undefined, contextDirsOf(workflows));
      // The runtime Charts on the volume: a dispatch of a named Chart may resolve to one (ADR-0071).
      const runtimeCharts = (await readRuntimeCharts(opts.dir)).map((c) => ({ name: chartName(c.wrapper, c.name) }));
      const refusals = await assemblyRefusals({
        config,
        workflows,
        charts: files,
        runtimeCharts,
        ...(opts.imageMap ? { images: opts.imageMap } : {}),
        root,
      });
      // What THIS publish left unrunnable, for its own answer: a slot per `load`, so no other
      // publish can change it (ADR-0070).
      let unrunnable: ChartCounts["unrunnable"] = [];
      return {
        refusals,
        workflows: [...workflows.map((w) => w.name), ...files.map((f) => chartName(f.wrapper, f.name))],
        answer: () => (unrunnable.length ? { charts: { unrunnable } } : {}),
        activate: async (next) => {
          // Every named Chart is re-admitted against the new Assembly (ADR-0070): a runtime Chart
          // that fails is marked unrunnable, kept on the volume, and named in the publish's answer.
          unrunnable = swap(workflows, files, next);
          currentConfig = config;
          host.useConfig(config);
          useTraces(config?.traces?.endpoint);
          functions?.keepReady(next.hash, scriptNodeClasses(workflows));
          // The Machines the walk imported are this hash's, so a run restored inside it later
          // (the next boot is a new process; this is for the same one) needs no second import.
          imported.set(next.hash, Promise.resolve(workflows));
          opts.onPublish?.({ current: next, config, workflows });
          // The restore a boot with no current Assembly deferred (ADR-0069). After the swap and
          // `onPublish`, so the config that applies is bound: a re-attached run provisions under
          // it. Each run restores inside the Assembly its blob names, as at boot; one whose
          // Assembly was published for the old Kit version drifts now, and that is final. The
          // door's collection follows in the same publish, so it removes the Assemblies only those
          // drifted rows named.
          if (host.restorePending) {
            try {
              const outcome = await host.restore();
              opts.onRestore?.({ assembly: next.hash, ...outcome });
            } catch (err) {
              // Left pending: the next publish, or the next boot, tries again. The publish itself
              // landed, so it is not refused for this.
              console.error(orchestratorLine("restore-failed", ["after", "publish"], ["error", errorOf(err)]));
            }
          }
          // The standing Workflows (ADR-0017), after the restore: a live run of the Assembly before
          // is handed over, and a Workflow that this publish adds gets its first run. Not while a
          // deferred restore is still pending: its rows may hold the live standing runs.
          if (!host.restorePending) await host.keepStanding("publish");
        },
      };
    },
  });

  // The publish's answer names the named Charts the new Assembly left unrunnable (ADR-0070): each
  // `load` above adds them to its own answer, under the door's lock.
  const door: AssemblyDoor = assemblies;

  // 3. Resume in-flight runs persisted by a prior process (ADR-0007), each inside the Assembly its
  // snapshot names (ADR-0069). A run whose Assembly this Orchestrator cannot load (a volume that
  // lost it, another Kit version) is `drifted` with its hash named, and its snapshot is kept. The
  // outcome is reported, not swallowed (ADR-0030): a boot that declined to resume runs must say
  // so, or "drifted" is only discoverable by asking after a specific run id nobody knows to ask
  // about.
  //
  // Only when there is a current Assembly. With none (no pointer, a pointer this process cannot
  // load, a pointer at another Kit version), no config is bound, so a re-attached run that reaches
  // a provision would fault, which is terminal. And in the Kit bump window ("rolls the image first,
  // publishes second") every held Assembly is at the old Kit version: a restore now would drift
  // every live run before the publish, and an image rollback could not resume them. So the rows
  // wait, untouched, and the first publish restores them (`activate` above).
  const restored: RestoreOutcome = current
    ? await host.restore()
    : { reattached: [], lost: [], drifted: [], failed: [], faulted: [] };
  // The standing Workflows (ADR-0017), after the restore, so a restored standing run is kept and not
  // started a second time. With no current Assembly there is none: the first publish starts them.
  if (current) await host.keepStanding("boot");
  const waiting = current ? [] : (await store.live()).map((row) => row.runId);

  // Right after restore, not before: restore reads live rows only, and a row it marks `lost` or
  // `drifted` here is written now, so its `runs.retain` starts now (ADR-0065). After the rows, the
  // Assemblies: restore decided which rows stay live, and so which Assemblies stay held (ADR-0069).
  // A sweep deletes finished rows only, so it never takes a waiting run; and with the restore
  // deferred, every live row is a root, and so is the pointer's target, so the boot collection
  // removes only the Assemblies nothing names.
  // A sweep is housekeeping, never a reason to stay up — nor to fail a boot that has already
  // resumed runs: a failed sweep or collection, at boot or on the hour, is logged, and the next
  // hour tries again. The timer holds no process alive.
  // With no current Assembly, no `runs.retain` is bound, so the rows are not swept: in the Kit bump
  // window every boot has no current Assembly, and a sweep at the default would delete the history
  // that a longer `runs.retain` keeps. The first sweep after the publish uses the published value.
  // The collection still runs. The cutoff is never before the epoch, so a very long `runs.retain`
  // keeps every row and does not fail the sweep.
  // The space guard (ADR-0065). It measures the files on the volume against the smaller of the
  // claim and what `statfs` says, because a hostPath class such as kind's reports the node's disk.
  // The claim is `runs.volume`, or the default when the config sets none. The files other than the
  // two databases (the Assemblies, the Charts) are measured at each sweep, and the databases at each
  // look, so the guard can look every minute and walk the volume only every hour.
  const dbFiles = ["state.db", "state.db-wal", "conversations.db", "conversations.db-wal"].map((f) =>
    join(stateDir, f),
  );
  const dbBytes = (): number =>
    dbFiles.reduce((sum, path) => {
      try {
        return sum + statSync(path).size;
      } catch {
        return sum;
      }
    }, 0);
  let otherBytes = 0;
  // What the guard measures: the bytes of the files on the volume, and the space that it has.
  const spaceUsed = (): number => otherBytes + dbBytes();
  const spaceSize = (): number =>
    Math.min(
      fileSystemBytes(stateDir),
      quantityBytes(opts.stateVolume ?? currentConfig?.runs?.volume ?? STATE_VOLUME_DEFAULT) ??
        Number.POSITIVE_INFINITY,
    );
  const measureOthers = () => {
    otherBytes = Math.max(0, bytesUnder(stateDir) - dbBytes());
    // The metrics read the volume from its first measure on (ADR-0087).
    volume ??= { used: spaceUsed, size: spaceSize };
  };
  let guarding = false;
  const guard = async (): Promise<void> => {
    if (guarding) return;
    guarding = true;
    try {
      await guardSpace({
        conversations,
        used: spaceUsed,
        capacity: spaceSize,
        isLive: (runId) => host.runIsLive(runId),
        onSwept: (runId) =>
          console.log(
            orchestratorLine(
              "space-guard",
              ["run", runId],
              [
                "msg",
                "the state volume is more than 80% full: the kept conversations of the run are deleted (ADR-0065)",
              ],
            ),
          ),
      });
    } catch (err) {
      console.error(orchestratorLine("space-guard-failed", ["error", errorOf(err)]));
    } finally {
      guarding = false;
    }
  };
  // A run's kept conversations go with its row (ADR-0065), and then the space guard looks.
  const sweep = async (): Promise<string[]> => {
    if (current) {
      await store
        .sweep(new Date(Math.max(0, Date.now() - retainMs(currentConfig?.runs))))
        .then((swept) => conversations.deleteRuns(swept))
        .then(() => deleteOrphanConversations(conversations, store))
        .catch((err) => console.error(orchestratorLine("sweep-failed", ["error", errorOf(err)])));
    }
    // A Command object whose run is not live: its delete was lost to a crash (ADR-0068). The row is
    // the hold, as for an Assembly: a run that this boot did not restore is still live here.
    if (opts.commandPods) {
      await store
        .live()
        .then((rows) =>
          opts.commandPods!.sweep(
            (
              (live) => (run: string) =>
                live.has(run)
            )(new Set(rows.map((r) => r.runId))),
          ),
        )
        .then((swept) => {
          if (swept.length)
            console.log(
              orchestratorLine("command-sweep", ...logParts("commands", swept.join(",")), [
                "msg",
                "deleted the Command objects whose run is not live",
              ]),
            );
        })
        .catch((err) => console.error(orchestratorLine("command-sweep-failed", ["error", errorOf(err)])));
    }
    if (functions) {
      try {
        const rows = new Set((await store.live()).map((row) => row.runId));
        const swept = await functions.sweep((run, effect) => {
          // Of a Query and of a pinned Script, the object goes with its Effect: an ended Orchestrator can have left one.
          const runs = effect === undefined ? undefined : host.functionRuns(run, effect);
          // A run that started after this read has no row in it, and the host holds it.
          return runs ?? (rows.has(run) || host.status(run) !== undefined);
        });
        if (swept.length)
          console.log(
            orchestratorLine("function-sweep", ...logParts("functions", swept.join(",")), [
              "msg",
              "deleted the Function objects that no live run and no Effect that runs holds",
            ]),
          );
      } catch (err) {
        console.error(orchestratorLine("function-sweep-failed", ["error", errorOf(err)]));
      }
    }
    const collected = await door.collect();
    if (onVolume) {
      measureOthers();
      await guard();
    }
    return collected;
  };
  const collected = await sweep();
  const onCollect =
    opts.onCollect ??
    ((hashes: string[]) =>
      console.log(
        orchestratorLine(
          "collect",
          ["assemblies", hashes.join(",")],
          ["msg", "collected the Assemblies that no live run holds"],
        ),
      ));
  const sweeper = setInterval(() => {
    // `onCollect` is a callback the caller injects (the server's announce): a throw from it is
    // logged, never an unhandled rejection that ends the process.
    void sweep()
      .then((hashes) => {
        if (hashes.length) onCollect(hashes);
      })
      .catch((err) => console.error(orchestratorLine("collect-announce-failed", ["error", errorOf(err)])));
  }, SWEEP_EVERY_MS);
  sweeper.unref();
  // The guard looks every minute too: a conversation can grow fast between two sweeps.
  const guarder = onVolume ? setInterval(() => void guard(), GUARD_EVERY_MS) : undefined;
  guarder?.unref();

  // 4. Serve, authenticated (ADR-0013) — the tokens and key resolved above.
  // The named Callers (ADR-0078): the names and scopes of the current config, joined per request with
  // the digests `jr2 up` gave, so a publish or a rotation applies with no restart.
  const auth = createAuthenticator({
    instanceToken,
    signingKey,
    publishToken,
    namedTokens: () => namedTokens(currentConfig?.callers?.tokens, opts.callerDigests?.() ?? {}),
    // The JWT issuers of the current config, read per request, so a publish changes them.
    callers: [jwtAuthenticator(() => currentConfig?.callers?.issuers ?? [])],
  });
  // The Hook's door (ADR-0011, ADR-0078): the Hooks of the current config, read per delivery, so a
  // publish changes them; none while no Assembly is current. A `mac` Hook is checked by the
  // Instance Effector, which holds its secret (ADR-0068).
  const instanceWire = instanceEffectorOf(opts, signingKey);
  const hookMac = opts.hookMac ?? (instanceWire ? createMacClient({ transport: instanceWire }) : undefined);
  // The follow-up of an answer that a person reads goes out through the same Effector (ADR-0068).
  const hookPost = opts.hookPost ?? (instanceWire ? createHookPost({ transport: instanceWire }) : undefined);
  const hooks = hookDoor({
    host,
    store,
    hooks: () => (current ? (currentConfig?.hooks ?? {}) : undefined),
    digests: () => opts.hookDigests?.() ?? {},
    ...(hookMac ? { mac: hookMac } : {}),
    ...(hookPost ? { post: hookPost } : {}),
    tap,
  });
  const app = createApp(host, auth, {
    charts,
    conversations,
    assembly: door,
    ...(opts.mounts ? { mounts: opts.mounts } : {}),
    cors: () => currentConfig?.cors ?? [],
    hooks,
    consoleLogin: () =>
      (currentConfig?.callers?.issuers ?? [])
        .filter((i) => i.login === true)
        .map((i) => ({ issuer: i.issuer, clientId: i.audience })),
  });
  // Each answer of the API listener is counted by its class (ADR-0087); a throw is a 5xx. The
  // listener for Harnesses calls `app.fetch` itself, so its answers are not counted.
  const answered = (status: number) => tap.emit({ type: "http-response", labels: { class: httpClass(status) } });
  const server = serve({
    fetch: countedFetch(app.fetch, answered),
    port: opts.port ?? 0,
    hostname,
    serverOptions: API_LISTENER_TIMEOUTS,
  });
  boundConnections(server as HttpServer, API_MAX_CONNECTIONS);
  const port = await new Promise<number>((resolve) => {
    server.once("listening", () => resolve((server.address() as AddressInfo).port));
  });
  // The listener for Harnesses (ADR-0058): mutual TLS, the agent routes alone, each as the
  // placement's Harness.
  const forHarnesses = opts.harnessKeys
    ? harnessListener({ signingKey, harnessKeys: opts.harnessKeys, fetch: (request) => app.fetch(request) })
    : undefined;
  const harnessAddress = forHarnesses ? await forHarnesses.listen(opts.harnessListenerPort ?? 0, hostname) : undefined;

  return {
    host,
    url: `http://${hostname}:${port}`,
    instanceToken,
    publishToken,
    get assembly() {
      return current;
    },
    ...(resolved.error !== undefined ? { assemblyError: resolved.error } : {}),
    workflows: host.workflows(),
    get charts() {
      return charts.counts();
    },
    heldMachines: async () => {
      const machines: AnyStateMachine[] = [];
      const now = current;
      const hashes = [...(now ? [now.hash] : []), ...(await holdsByHash()).keys()];
      for (const hash of new Set(hashes)) {
        try {
          const held = now && hash === now.hash ? { root: now.root } : await heldAssembly(opts.dir, hash);
          if ("error" in held) continue;
          machines.push(...(await importAssembly(hash, held.root)).map((w) => w.machine));
        } catch {
          // A fault on the volume or in the import: the restore reported it for the run.
        }
      }
      return machines;
    },
    restored,
    waiting,
    collected,
    admit: door.admit,
    ...(harnessAddress ? { harnessListener: harnessAddress } : {}),
    metricsUrl: `http://${hostname}:${forMetrics.address.port}${METRICS_PATH}`,
    metricsListener: forMetrics.address,
    close: async () => {
      // Before `server.close()`, not after: it waits for in-flight requests, and an observation
      // feed is in-flight until its watcher goes away. `host.close()` is what makes them go away.
      // From that call on, `/agents/*` answers 503 until the listener closes: the Turns are parked
      // for the next boot's restore, not over, so no Harness may read a 404 here (ADR-0026).
      clearInterval(sweeper);
      if (guarder) clearInterval(guarder);
      functions?.stop();
      await host.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await forHarnesses?.close();
      await forMetrics.close();
      lag.stop();
      await closeTraces();
      await store.close();
      conversations.close();
    },
  };
}

/** List `<dir>/workflows/*.ts` (ignoring `_`-prefixed helpers + `.d.ts`); name = filename stem. */
async function discoverWorkflows(dir: string): Promise<Array<{ name: string; file: string }>> {
  // An absent workflows/ dir → an instance with no workflows yet (still boots + serves).
  return discoverModules(join(dir, "workflows"));
}

/** Import one workflow module and take its Machine — the module contract (ADR-0011/0015):
 * `export const machine`. A published Assembly is a new directory, so its files are new URLs:
 * the ESM module cache never serves an older Assembly's module, and needs no bust (ADR-0069). */
async function importMachine(name: string, file: string): Promise<AnyStateMachine> {
  const mod: { machine?: unknown } = await import(pathToFileURL(file).href);
  const machine = mod.machine as AnyStateMachine | undefined;
  if (!machine) {
    throw new Error(
      `workflow "${name}" (${file}) has no \`machine\` named export ` +
        `(module contract, ADR-0011/0015: \`export const machine\`)`,
    );
  }
  return machine;
}

/** What the host reads of a Sandbox's Custodian for its Effector (ADR-0068): the address and the
 * Effector's key that the status of its Workspace object gives, once the pair was Ready and while
 * its identity holds (`workspace-kube.ts`). */
export type SandboxCustodians = {
  custodianAddress(name: string): string | undefined;
  effectorKey(name: string): string | undefined;
  /** Whether the host has read the statuses yet. False: no address and no key is known, and none is
   * missing (ADR-0021: unknown is never loss). Absent: always known. */
  known?(): boolean;
};

/** The mutual TLS to the Instance Effector (ADR-0058, ADR-0068), at the Instance Custodian's
 * Service, with the Instance's placement key and the Effector's key that `jr2 up` gives; undefined
 * without both. */
function instanceEffectorOf(
  opts: Pick<InstanceOptions, "instanceEffector" | "instanceEffectorKey" | "effectorConnect">,
  signingKey: Buffer,
): EffectorTransport | undefined {
  if (opts.instanceEffector === undefined || opts.instanceEffectorKey === undefined) return undefined;
  return instanceEffectorTransport({
    own: placementKey(signingKey, INSTANCE_PLACEMENT),
    effectorKey: opts.instanceEffectorKey,
    address: opts.instanceEffector,
    ...(opts.effectorConnect ? { connect: opts.effectorConnect } : {}),
  });
}

/**
 * The seam that dials a Harness in a Custodian with mutual TLS (ADR-0058): for the name that a
 * registration records, the placement's derived key and the Harness's key that `harnessKeys`
 * gives. The registration records the Instance Harness's Service name for `instance`. A name that
 * is no placement throws: a host with Harness keys dials no Harness on the plain path, which has
 * no credential.
 */
export function pinnedHarnesses(signingKey: Buffer, harnessKeys: HarnessKeys): (recorded: string) => HarnessPinned {
  return (recorded) => {
    const placement = recorded === INSTANCE_HARNESS_SERVICE ? INSTANCE_PLACEMENT : recorded;
    if (!isPlacement(placement)) {
      throw new Error(
        `the Harness of ${JSON.stringify(recorded)} has no mutual TLS: it is not a placement's name, ` +
          "and this Instance dials no Harness on the plain path (ADR-0058)",
      );
    }
    return {
      own: placementKey(signingKey, placement),
      harnessKey: async () => (await harnessKeys(placement)) ?? "",
    };
  };
}

/**
 * Where an Effector placement is, and how it is reached (ADR-0068), each on the mutual TLS of
 * ADR-0058: the Instance Effector at the Instance Custodian's Service, with
 * `placementKey(signingKey, "instance")` and the Effector's key that `jr2 up` gives; the Effector of a Sandbox's Custodian at the Custodian's
 * address, port 8444, with `placementKey(signingKey, <Workspace object>)` and the Effector's key of
 * the status. A placement with no key, or a Sandbox placement whose status gives no address now, is
 * `missing`: nothing can be sent. Undefined where the entrypoint named no such placement.
 */
export function effectorTarget(
  placement: EffectorPlacement,
  opts: Pick<InstanceOptions, "instanceEffector" | "instanceEffectorKey" | "sandboxCustodians" | "effectorConnect">,
  signingKey: Buffer,
): EffectorTarget | undefined {
  if (placement === "instance") {
    if (opts.instanceEffector === undefined) return undefined;
    const transport = instanceEffectorOf(opts, signingKey);
    return transport
      ? { placement, service: opts.instanceEffector, transport }
      : {
          placement,
          service: opts.instanceEffector,
          missing: "the Orchestrator has no key of the Instance Effector (JR2_INSTANCE_EFFECTOR_KEY, ADR-0058)",
        };
  }
  const custodians = opts.sandboxCustodians;
  if (custodians === undefined) return undefined;
  const name = placement.sandbox;
  const service = `${name}:${EFFECTOR_TLS_PORT}`;
  if (!isPlacement(name) || name === INSTANCE_PLACEMENT) {
    return { placement: "sandbox", service, missing: `${JSON.stringify(name)} is not a Workspace object's name` };
  }
  if (custodians.known?.() === false) {
    return {
      placement: "sandbox",
      service,
      unknown: `the Orchestrator has not read the status of the Workspace object "${name}" yet (ADR-0021)`,
    };
  }
  if (custodians.custodianAddress(name) === undefined) {
    return {
      placement: "sandbox",
      service,
      missing: `the status of the Workspace object "${name}" gives no Custodian address that the Orchestrator trusts`,
    };
  }
  if (custodians.effectorKey(name) === undefined) {
    return {
      placement: "sandbox",
      service,
      missing: `the status of the Workspace object "${name}" gives no Effector key (ADR-0058)`,
    };
  }
  return {
    placement: "sandbox",
    service,
    transport: pinnedEffectorTransport({
      own: placementKey(signingKey, name),
      address: () => custodians.custodianAddress(name),
      effectorKey: () => custodians.effectorKey(name),
      ...(opts.effectorConnect ? { connect: opts.effectorConnect } : {}),
    }),
  };
}

/**
 * Discover + load every Workflow an instance folder registers — the same discovery and the same
 * module contract `startInstance` boots with, without booting.
 *
 * `jr2 up` is the caller (ADR-0049/0050): a Machine carries its Agents and its Sandbox Image, so
 * the only way to know what a deployment must preflight and converge is to load the Machines and
 * WALK them (`partsOf`, parts.ts). It lives here, beside the discovery it shares, so the
 * convention has one implementation rather than a second copy in the CLI that can drift.
 */
export async function loadWorkflows(dir: string): Promise<Array<{ name: string; machine: AnyStateMachine }>> {
  const loaded: Array<{ name: string; machine: AnyStateMachine }> = [];
  for (const { name, file } of await discoverWorkflows(dir)) {
    loaded.push({ name, machine: await importMachine(name, file) });
  }
  return loaded;
}

/**
 * Discover + read every Chart file an Assembly root holds (ADR-0070):
 * `workflows/<wrapper>/<name>.chart.toml`, one level below the flat `workflows/*.ts`. The sibling
 * of {@link loadWorkflows}, for `jr2 up`'s host-side walk, which admits each file against its
 * wrapper with `chartFileRefusals`, the check the door's `assemblyRefusals({ charts })` runs. Any other file in a
 * wrapper's directory is ignored and named to `warn`, except in a docker context that one of
 * `workflows` names (ADR-0037): jr2 reads that folder too.
 */
export function loadCharts(
  root: string,
  workflows: LoadedWorkflow[],
  warn?: (line: string) => void,
): Promise<ChartFile[]> {
  return readChartFiles(root, warn, contextDirsOf(workflows));
}

/** Every docker context folder the registered Machines name (ADR-0037, ADR-0049): a Sandbox
 * Image, a User Container image or an Effector image that jr2 builds. The Chart discovery does not
 * name a file in one (ADR-0070). */
function contextDirsOf(workflows: LoadedWorkflow[]): string[] {
  return partsOf(workflows.map((w) => w.machine)).images.map((i) => i.dir);
}

/**
 * The instance module-discovery convention: every `<moduleDir>/<name>.ts` except `_`-prefixed
 * helpers and `.d.ts`, sorted, name = filename stem. `workflows/` is the one directory that uses
 * it, and the ONLY thing an Instance still discovers by filename (ADR-0050: what only the CLI and
 * the HTTP API name is discovered; everything code names rides the Machine). The `agents/` folder
 * and the `images/<name>` dirname scan it was also written for both retired with ADR-0049. An
 * ABSENT dir is empty; any other readdir failure (EACCES, ENOTDIR, …) throws — a directory that
 * exists but cannot be read must be loud, never "no modules".
 *
 * A stem is a Workflow name, and a Workflow name has one rule wherever it is written: lowercase
 * letters, digits and "-", the rule a Chart name keeps too (`WORKFLOW_NAME`). So `jr2 run`, the
 * door's path and a `dispatch` slot name the same set of Workflows (ADR-0071), and a stem outside
 * the rule throws here, naming the rename, before anything registers it.
 */
export async function discoverModules(moduleDir: string): Promise<Array<{ name: string; file: string }>> {
  let entries: string[];
  try {
    entries = await readdir(moduleDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const modules = entries
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !f.startsWith("_"))
    .sort()
    .map((f) => ({ name: f.slice(0, -3), file: join(moduleDir, f) }));
  for (const { name } of modules) {
    if (!WORKFLOW_NAME.test(name)) {
      throw new Error(
        `${join(moduleDir, `${name}.ts`)}: a Workflow is named by its filename stem, in lowercase letters, digits ` +
          `and "-", so that \`jr2 run\` and a \`dispatch\` slot name it the same way — rename it to ` +
          `${kebabOf(name)}.ts (ADR-0071)`,
      );
    }
  }
  return modules;
}

/** A stem outside the rule, as the rule would spell it: `reviewLoop` and `review_loop` are
 * `review-loop`. */
function kebabOf(stem: string): string {
  const out = stem
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return out === "" ? "workflow" : out;
}

/**
 * The Instance's `images/default` build context, or undefined when it scaffolded none — ADR-0037's
 * middle resolution leg, so that a local Machine never has to spell
 * `import.meta.resolve("../images/default")` for the toolchain its own instance ships.
 *
 * A PATH CONVENTION, not discovery (ADR-0049/0050). There is exactly one path, it is checked, and
 * nothing is enumerated: `images/<name>` dirnames stopped being names the moment a Machine started
 * carrying its own image, and a folder scan would re-introduce the very thing that made a packaged
 * Machine depend on someone else's directory layout. A second image is a `file:` context beside the
 * Machine that names it.
 *
 * A folder with no `Dockerfile` THROWS, naming the missing path: unlike a stray `README.md`,
 * `images/default/` has no other reason to exist, so silence there would be a Sandbox Image the
 * author believes in and no converge ever builds.
 *
 * The Orchestrator process never calls this — refs reach it resolved, through the `jr2-images`
 * ConfigMap (images.ts). It lives here because it is an Instance-layout fact, beside the one
 * discovery convention that survives.
 */
export async function defaultImageContext(dir: string): Promise<string | undefined> {
  const imageDir = join(dir, "images", "default");
  try {
    await stat(join(imageDir, "Dockerfile"));
    return imageDir;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  try {
    await stat(imageDir);
  } catch {
    return undefined;
  }
  throw new Error(
    `the Instance's \`images/default\` has no Dockerfile (${join(imageDir, "Dockerfile")}) — that directory IS ` +
      "a build context (ADR-0037), and it is the Sandbox Image every `workspace()` that names none falls back to.",
  );
}

/**
 * `fetch`, with the status of each answer given to `answered` (ADR-0087). A throw counts as a 500,
 * as the server then answers 500, and goes on to the server.
 *
 * @internal
 */
export function countedFetch<A extends unknown[]>(
  fetch: (request: Request, ...rest: A) => Response | Promise<Response>,
  answered: (status: number) => void,
): (request: Request, ...rest: A) => Promise<Response> {
  return async (request, ...rest) => {
    try {
      const response = await fetch(request, ...rest);
      answered(response.status);
      return response;
    } catch (err) {
      answered(500);
      throw err;
    }
  };
}
