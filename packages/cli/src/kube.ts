// The CLI's kube transport (ADR-0019): run-verbs reach a deployed orchestrator by port-forwarding
// its Service via the kube API for the duration of the command, authenticating with the Instance
// token read from its in-cluster Secret — kube RBAC is the real gate. This module is the seam:
// `KubePort` is what target resolution consumes (tests inject a fake), `kubectlKube` is the real
// one, shelling out to the same `kubectl` a human debugging the cluster would use.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** How long a RUN-VERB waits to find out whether the cluster is there (ADR-0019). It bounds
 * resolution only: `jr2 up` waits on rollouts
 * for minutes, and says so with its own `--timeout`.
 *
 * Spent TWICE, because `--request-timeout` bounds one server request and kubectl retries API
 * discovery behind it — a 5s flag was measured buying a 25s command. The flag makes each attempt
 * give up promptly; `timeout` (execFile kills the child) is what bounds the command. */
export const REACH_BUDGET_MS = 10_000;

const reachArgs = [`--request-timeout=${REACH_BUDGET_MS}ms`];

/** Why a bounded kubectl did not answer, in a phrase a verb can put after a dash. */
function unreachable(e: unknown): string {
  const err = e as { killed?: boolean; stderr?: string; message?: string };
  if (err.killed) return `no answer after ${REACH_BUDGET_MS / 1000}s`;
  const said = (err.stderr ?? "").trim().split("\n").filter(Boolean).pop();
  return said ?? err.message ?? "kubectl failed";
}

// The fixed in-namespace object names live with the orchestrator (its entrypoint consumes them
// too); re-exported here for the CLI's own modules.
export { INSTANCE_SECRET, ORCHESTRATOR_PORT, ORCHESTRATOR_SERVICE } from "@jr2/orchestrator/internal";

export type KubePort = {
  /** The current kubectl context, or undefined when there is none configured. */
  currentContext(): Promise<string | undefined>;
  /** One decoded key of a Secret; undefined when the Secret (or key) is ABSENT. Rejects when the
   * cluster could not answer at all — the two are different faults (ADR-0019), and a caller that
   * merged them would send a user with a dead VPN off to check a context that is correct. */
  readSecret(opts: { namespace: string; name: string; key: string; context?: string }): Promise<string | undefined>;
  /** The user name that the API server gives the current credentials, from a `SelfSubjectReview`
   * (`kubectl auth whoami`): the party the CLI says it acts for (ADR-0078). Undefined when the
   * server does not answer it. Never rejects: the name is a claim the CLI adds, and a verb does not
   * fail for want of it. */
  selfSubject(opts: { context?: string }): Promise<string | undefined>;
  /** Forward a port of a Service, or of one pod (`pod`), to an ephemeral local port for the life of
   * the command. */
  portForward(opts: {
    namespace: string;
    service?: string;
    pod?: string;
    port: number;
    context?: string;
  }): Promise<{ url: string; close: () => void }>;
};

/**
 * A long-lived kubectl child (a port-forward) ends with this process. Node does not end a child
 * when it exits, so a verb that `process.exit`s, or that a signal handler ends, leaves the child
 * alive, and it holds an API-server stream. Here the child is killed on this process's `exit`.
 * Returns the kill, which is also what `close` calls; the hook goes when the child closes.
 */
export function endsWithProcess(child: ChildProcess): () => void {
  const kill = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  process.once("exit", kill);
  child.once("close", () => process.removeListener("exit", kill));
  return kill;
}

const ctxArgs = (context?: string): string[] => (context ? ["--context", context] : []);

/** The loosely-typed kube object shape the converge logic inspects: labels carry the instance's
 * identity; annotations carry the converged image map, which is too long for a label value
 * (ADR-0038). */
export type KubeObject = {
  metadata: {
    name: string;
    /** Only ever populated by a cluster-wide read. It is how the sweep's roots (ADR-0039) narrow a
     * `--all-namespaces` listing back to the namespaces that belong to a jr2 instance — the objects
     * are found cluster-wide precisely because no instance's images are only its own business. */
    namespace?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
} & Record<string, unknown>;

/** What `jr2 up`/`jr2 down` converge through — admin-shaped, next to the transport-shaped KubePort.
 * Injected via `io.kubeAdmin` in tests; `kubectlAdmin` is the real one. */
export type KubeAdmin = {
  /** The current kubectl context, or undefined when there is none configured. */
  context(): Promise<string | undefined>;
  /** One object as JSON; undefined when absent. Cluster-scoped kinds pass no namespace. */
  getJson<T = KubeObject>(opts: {
    kind: string;
    name: string;
    namespace?: string;
    context?: string;
  }): Promise<T | undefined>;
  /** Objects matching a label selector. Unlike `getJson`, a failed query THROWS rather than
   * reading as "absent" — this is what converge claims are checked against, and a check that
   * silently passes when it could not look is the defect it exists to catch. */
  listJson<T = KubeObject>(opts: {
    kind: string;
    /** `-l`. A bare key (no `=`) is an EXISTENCE selector, which is how the sweep asks for "every
     * namespace some instance owns" without knowing any of their names. */
    selector?: string;
    /** `--field-selector`. The one root addressed by NAME rather than by label — the `jr2-images`
     * ConfigMap (ADR-0039) — is read this way instead of with `getJson`, because `getJson` reads
     * every failure as "absent", and a root that reads as absent when the API could not be reached
     * is a keep set that deletes another instance's images. */
    fieldSelector?: string;
    namespace?: string;
    /** `--all-namespaces`. The sweep's roots are CLUSTER-WIDE (ADR-0039): a ref that any instance's
     * image map, Sandbox, or pod names is not garbage, so "my namespace" is the wrong scope for a
     * keep set. Ignored when `namespace` is set. */
    allNamespaces?: boolean;
    context?: string;
  }): Promise<T[]>;
  /** `kubectl apply -f -` of a multi-doc YAML or JSON manifest string. `serverSide` is for an
   * object too large for client-side apply's `last-applied-configuration` annotation (256 KiB) —
   * the trust bundles, which carry every root certificate (ADR-0059); jr2 is its only writer, so it
   * takes the fields it owns (`--force-conflicts`).
   *
   * A Secret is ALWAYS applied server-side, whatever `serverSide` says (`splitSecrets`): a
   * client-side apply copies the whole object, its values too, into that annotation, and a value
   * there is in plaintext for every reader of the object's metadata. On a Secret that an older
   * `jr2 up` applied client-side, the first server-side apply migrates: kubectl (1.26 and later)
   * moves the client-side manager's fields to `jr2`, so that apply removes the annotation and each
   * key that it does not name. A migration that fails is only a warning on kubectl's stderr. So a
   * fallback removes the annotation from each Secret after the apply; when the fallback fails, it is
   * one line to `warn` (default: stderr), and the apply goes on. The values go on stdin, never in
   * argv. */
  apply(opts: {
    manifest: string;
    context?: string;
    serverSide?: boolean;
    warn?: (line: string) => void;
  }): Promise<void>;
  /** Server-side apply of the user's own files in a namespace (ADR-0019), as `fieldManager` and with NO force: a field
   * that a different manager states otherwise is a conflict, and it THROWS with kubectl's words, as each refusal does.
   * kubectl reads the files, so an object is applied as the user wrote it; one with no namespace gets this one. */
  applyFiles(opts: {
    files: readonly string[];
    namespace: string;
    fieldManager: string;
    context?: string;
  }): Promise<void>;
  /** The field managers of one object, as its `managedFields` state them; none for an object that is absent. THROWS on
   * each other failure, because a delete follows from the answer. */
  fieldManagers(opts: { kind: string; name: string; namespace: string; context?: string }): Promise<string[]>;
  /** The resources that the API serves for one `apiVersion` (`v1`, `apps/v1`), with no subresource; undefined when it
   * serves no such version. THROWS when the server does not answer. */
  apiResources(opts: { groupVersion: string; context?: string }): Promise<ApiResource[] | undefined>;
  /** `kubectl create -f -` of one object: `created`, or `exists` when an object of that name is
   * there already (AlreadyExists). The atomic claim of a name (ADR-0084's range claim). THROWS on
   * any other failure. */
  create(opts: { manifest: string; context?: string }): Promise<"created" | "exists">;
  /** `kubectl create -o json -f -` of one object: the object as the API server stored it, with its uid. A later read by
   * name can compare that uid, so an object that another party put at the name is not taken for this one. THROWS on any
   * failure, also when an object of that name is there already. */
  createObject<T = KubeObject>(opts: { manifest: string; context?: string }): Promise<T>;
  /** `kubectl replace -f -` of one object that names the `metadata.resourceVersion` that was read:
   * `replaced`, or `changed` when the object changed or went since that version (Conflict,
   * NotFound). THROWS on any other failure. */
  replace(opts: { manifest: string; context?: string }): Promise<"replaced" | "changed">;
  /** A delete of one object on the condition that it is still the object that was read: the API's
   * preconditions on its `uid` and `resourceVersion` (`kubectl delete --raw` with a body).
   * `deleted`, or `changed` when the object changed or went since that read (Conflict, NotFound).
   * `apiPath` is the object's path on the API server. THROWS on any other failure. */
  deleteIf(opts: {
    apiPath: string;
    uid: string;
    resourceVersion: string;
    /** The API's `propagationPolicy`; unset, the kind's default (a batch/v1 Job's keeps its pods). */
    propagationPolicy?: "Background" | "Foreground";
    context?: string;
  }): Promise<"deleted" | "changed">;
  /** `kubectl label --overwrite`. A label whose value is null is taken off (`<key>-`). */
  label(opts: {
    kind: string;
    name: string;
    namespace?: string;
    labels: Record<string, string | null>;
    context?: string;
  }): Promise<void>;
  /** One merge patch of an object's labels and annotations, on the condition that the object still has the
   * `resourceVersion` that was read: both change or neither does, and no write of another is lost. Null takes a key
   * away. `patched`, or `changed` when the object changed or went since that version (Conflict, NotFound). THROWS on
   * any other failure. */
  patchMeta(opts: {
    kind: string;
    name: string;
    namespace?: string;
    resourceVersion: string;
    labels?: Record<string, string | null>;
    annotations?: Record<string, string | null>;
    context?: string;
  }): Promise<"patched" | "changed">;
  /** `kubectl delete --ignore-not-found` of one object. */
  deleteObject(opts: {
    kind: string;
    name: string;
    namespace?: string;
    context?: string;
    wait?: boolean;
  }): Promise<void>;
  /** `kubectl delete --ignore-not-found -f -` of a manifest string (the operator uninstall). */
  deleteManifest(opts: { manifest: string; context?: string }): Promise<void>;
  /** `kubectl rollout status <kind>/<name>` — converge isn't done until the pods are. A Deployment
   * by default; the cache agent's DaemonSet (ADR-0051) is the one other rollout `jr2 up` waits on. */
  waitRollout(opts: RolloutRequest): Promise<void>;
  /** The tail of one container's output (`kubectl logs --tail`) — evidence, not a claim: a read
   * that fails (no such pod, a container that never started, no RBAC) answers `""`, because this
   * is only ever called to explain a failure that already happened (ADR-0046) and a diagnosis
   * that can itself fail is a second failure on top of the first. `previous` asks for the
   * container instance BEFORE the current one, which is the only place a CrashLoopBackOff pod's
   * crash is still written down. */
  logs(opts: {
    namespace: string;
    pod: string;
    container?: string;
    tailLines?: number;
    previous?: boolean;
    context?: string;
  }): Promise<string>;
  /** The API server's `gitVersion` (`kubectl get --raw /version`), e.g. `v1.35.0-gke.1200` — what
   * ADR-0037's Kubernetes floor is judged against. THROWS when the server does not answer, like
   * `listJson`: a floor check that passed because it could not look is no check at all. */
  serverVersion(opts: { context?: string }): Promise<string>;
  /** `kubectl exec <pod> -c <container> -- <argv>`: its output and exit code. The argv is jr2's, never the user's
   * text; the output is the container's, so the caller reads it as hostile. THROWS when kubectl cannot run it. */
  execIn(opts: {
    namespace: string;
    pod: string;
    container: string;
    argv: readonly string[];
    timeoutSeconds: number;
    context?: string;
  }): Promise<{ code: number; stdout: string; stderr: string }>;
  /** `kubectl create --dry-run=server -o json -f -`: the object as admission would store it,
   * stored nowhere. `as` is the user that the request impersonates (`--as`). THROWS on a refusal, with kubectl's
   * reason. */
  dryRunCreate(opts: { manifest: string; as?: string; context?: string }): Promise<{ spec?: { resources?: unknown } }>;
  /** Wait until one pod has run to its end, and read its logs — the provider preflight's seam
   * (ADR-0019, ADR-0084). Its pod is on the Fence, which `kubectl run` cannot make, so `jr2 up`
   * applies it and waits here. Two bounds: `startSeconds` until the check container runs (the image
   * pulls), then `runSeconds` for the check. It stops early on a pod that cannot start
   * (`podProgress`). Never throws. */
  awaitPodEnd(opts: {
    namespace: string;
    name: string;
    container: string;
    startSeconds: number;
    runSeconds: number;
    context?: string;
    /** Called with each new reason the pod gives for not running yet (`Unschedulable: …`). */
    onPending?: (line: string) => void;
    /** Called with the check container's log on each poll while it runs. */
    onLog?: (log: string) => void;
  }): Promise<PodEnd>;
};

/** One resource of the API (`apiResources`): `name` is its plural name, as `kubectl get` takes it. */
export type ApiResource = { name: string; kind: string; namespaced: boolean };

/** How one pod ended (`awaitPodEnd`). `phase` is the pod's own, or `stuck` (it cannot start:
 * `stuck` says why) or `timeout` (`started` says whether the check ran). `output` is the check
 * container's whole log. `reasons` is each container's waiting or ended reason as the kubelet says it. */
export type PodEnd = {
  phase: "Succeeded" | "Failed" | "stuck" | "timeout";
  started: boolean;
  stuck?: string;
  output: string;
  reasons: string[];
  /** For a pod that is stuck because a container crashes at its start: that container's last log line before its
   * last exit, which says why (`proxy` names the config field that it refuses). */
  crashed?: { container: string; line: string };
};

/** A container's status as the kubelet reports it: the part `podProgress` reads. */
type CheckContainerStatus = {
  name?: string;
  restartCount?: number;
  state?: Record<string, { reason?: string; message?: string }>;
  /** Why the run before the current one ended: where an OOMKilled sidecar says so. */
  lastState?: { terminated?: { reason?: string; exitCode?: number } };
};

/** The pod as `podProgress` reads it. */
export type CheckPodObject = {
  status?: {
    phase?: string;
    conditions?: Array<{ type?: string; status?: string; reason?: string; message?: string }>;
    initContainerStatuses?: CheckContainerStatus[];
    containerStatuses?: CheckContainerStatus[];
  };
};

/** Why a pod that has not ended is not running yet, for a person who waits on it: the scheduler's
 * reason, else the first container's waiting reason, else its phase. Undefined when it gives none,
 * and for a pod that runs with no container waiting. */
export function podPending(pod: CheckPodObject | undefined): string | undefined {
  const unscheduled = pod?.status?.conditions?.find((c) => c.type === "PodScheduled" && c.status === "False");
  if (unscheduled)
    return `${unscheduled.reason ?? "not scheduled"}${unscheduled.message ? `: ${unscheduled.message}` : ""}`;
  const statuses = [...(pod?.status?.initContainerStatuses ?? []), ...(pod?.status?.containerStatuses ?? [])];
  for (const c of statuses) {
    const waiting = c.state?.waiting;
    if (waiting?.reason) return `${c.name ?? "?"}: ${waiting.reason}`;
  }
  // A pod that runs, with no container waiting, is not waiting to start: its check is on its way.
  return pod?.status?.phase === "Running" ? undefined : pod?.status?.phase;
}

/** A pod whose sandbox the container runtime did not make: the kubelet says why in a FailedCreatePodSandBox event
 * alone, keeps the pod waiting, and makes the sandbox again. One failure can be a guest of jr2's Kata that did not start
 * in time while the node was busy, or a race in the runtime, and the next try starts it (ADR-0085); a cause that holds
 * (a Multus that does not run, a node setting that Kata needs) fails each try. So it counts from the second failure: the
 * counts of the pod's FailedCreatePodSandBox events add to two or more. The result has the number of tries and the
 * last event's message. */
export function failedSandbox(
  events: ReadonlyArray<{ reason?: string; message?: string; count?: number; lastTimestamp?: string }>,
): { tries: number; message: string } | undefined {
  const failed = events.filter((e) => e.reason === "FailedCreatePodSandBox");
  const tries = failed.reduce((n, e) => n + (e.count ?? 1), 0);
  if (tries < 2) return undefined;
  const last = failed.reduce((a, b) => ((b.lastTimestamp ?? "") >= (a.lastTimestamp ?? "") ? b : a));
  return { tries, message: (last.message ?? "").trim() };
}

/** A volume a pod cannot mount because a Secret, a ConfigMap or a key it names is missing: the
 * kubelet keeps the pod in ContainerCreating and says so in a FailedMount event alone — `secret "x"
 * not found`, `references non-existent secret key: y`, `configmap references non-existent config
 * key`. The first such event can be a race with the objects that the same apply wrote, so it counts
 * only when the kubelet says it again: its `count` or `lastTimestamp` went up since an earlier
 * poll. `seen` keeps each message's last value from poll to poll. */
export function failedMount(
  events: ReadonlyArray<{ reason?: string; message?: string; count?: number; lastTimestamp?: string }>,
  seen: Map<string, string>,
): string | undefined {
  let found: string | undefined;
  for (const e of events) {
    if (e.reason !== "FailedMount" || !/not found|non-existent|couldn't find key|does not exist/i.test(e.message ?? ""))
      continue;
    const message = e.message ?? "";
    const mark = `${e.count ?? 1}|${e.lastTimestamp ?? ""}`;
    const before = seen.get(message);
    if (before !== undefined && before !== mark) found ??= `FailedMount: ${message}`;
    seen.set(message, mark);
  }
  return found;
}

/** The waiting reasons from which a pod does not come back by itself (ADR-0019): an image no node
 * can pull, a Secret or ConfigMap key it names that is missing, a container that crashes at start. */
export const TERMINAL_WAITING = new Set(["InvalidImageName", "CreateContainerConfigError", "CrashLoopBackOff"]);

/** A pull that ends with one of these comes back by itself (a slow registry, a timeout, a rate
 * limit); a pull whose message says that the image or the right to it is not there does not. */
const PULL_WAITING = new Set(["ErrImagePull", "ImagePullBackOff"]);
const PULL_FINAL = /not found|manifest unknown|unauthorized|denied/i;

/**
 * Where a check pod is (`awaitPodEnd`): ended (`phase`), unable to start (`stuck`, the reason), or
 * still on its way, with whether `container` runs yet. Pure, for its test.
 */
export function podProgress(
  pod: CheckPodObject | undefined,
  container: string,
): { phase?: "Succeeded" | "Failed"; stuck?: string; running: boolean; reasons: string[] } {
  const statuses = [...(pod?.status?.initContainerStatuses ?? []), ...(pod?.status?.containerStatuses ?? [])];
  const reasons = statuses.flatMap((c) => [
    ...Object.entries(c.state ?? {}).flatMap(([state, s]) =>
      s.reason || s.message ? [`${c.name ?? "?"}: ${state} ${s.reason ?? ""} ${s.message ?? ""}`.trim()] : [],
    ),
    ...(c.lastState?.terminated?.reason ? [`${c.name ?? "?"}: last ended ${c.lastState.terminated.reason}`] : []),
  ]);
  const running = statuses.some((c) => c.name === container && c.state?.running !== undefined);
  const phase = pod?.status?.phase;
  if (phase === "Succeeded" || phase === "Failed") return { phase, running, reasons };
  for (const c of statuses) {
    const waiting = c.state?.waiting?.reason;
    const pullFinal =
      waiting !== undefined && PULL_WAITING.has(waiting) && PULL_FINAL.test(c.state?.waiting?.message ?? "");
    if (waiting && (TERMINAL_WAITING.has(waiting) || pullFinal)) {
      const last = c.lastState?.terminated?.reason;
      return { stuck: `${c.name ?? "?"}: ${waiting}${last ? ` (last ended ${last})` : ""}`, running, reasons };
    }
  }
  return { running, reasons };
}

/** What `waitPodEnd` reads the pod and the clock through: kubectl and the wall clock in
 * `kubectlAdmin`, a script and a fake clock in its test. */
export type PodEndPorts = {
  pod(): Promise<CheckPodObject | undefined>;
  /** The pod's events: where a FailedMount is told. */
  events(): Promise<Array<{ reason?: string; message?: string; count?: number; lastTimestamp?: string }>>;
  /** Each new reason the pod gives for not running yet. */
  pending?(line: string): void;
  /** The container's log so far, on each poll while it runs: its results as they come. */
  log?(output: string): void;
  logs(container: string, opts: { tailLines: number; previous?: boolean }): Promise<string>;
  sleep(ms: number): Promise<unknown>;
  now(): number;
};

/**
 * The wait of `awaitPodEnd`: poll the pod every 2 s until it ends (`podProgress`), cannot start
 * (a terminal waiting reason, a `FailedMount` event), or runs out of time — `startSeconds` until
 * `container` runs, then `runSeconds` from then on. While it waits to start, each new reason it
 * gives goes to `pending`. Then it reads the check container's whole log, for every model's line,
 * read again when a pod that ended answers nothing.
 */
export async function waitPodEnd(
  ports: PodEndPorts,
  opts: { container: string; startSeconds: number; runSeconds: number },
): Promise<PodEnd> {
  const startBy = ports.now() + opts.startSeconds * 1000;
  let runBy: number | undefined;
  let seen: ReturnType<typeof podProgress>;
  let end: PodEnd["phase"];
  let said: string | undefined;
  const mounts = new Map<string, string>();
  for (;;) {
    const pod = await ports.pod();
    seen = podProgress(pod, opts.container);
    if (seen.running && runBy === undefined) runBy = ports.now() + opts.runSeconds * 1000;
    if (seen.phase) {
      end = seen.phase;
      break;
    }
    if (!seen.stuck && !seen.running) {
      const mount = failedMount(await ports.events(), mounts);
      if (mount) seen = { ...seen, stuck: mount };
    }
    if (seen.stuck) {
      end = "stuck";
      break;
    }
    if (ports.now() >= (runBy ?? startBy)) {
      end = "timeout";
      break;
    }
    if (seen.running && ports.log) ports.log(await ports.logs(opts.container, { tailLines: -1 }));
    const pending = seen.running ? undefined : podPending(pod);
    if (pending && pending !== said) ports.pending?.(pending);
    said = pending;
    await ports.sleep(2000);
  }
  // The whole log: one line per model. A check that ended always wrote one, so an empty read is a
  // read that failed (kubectl answers nothing then): read again before calling it empty.
  let output = await ports.logs(opts.container, { tailLines: -1 });
  for (let n = 0; n < 3 && !output.trim() && (end === "Succeeded" || end === "Failed"); n++) {
    await ports.sleep(1000);
    output = await ports.logs(opts.container, { tailLines: -1 });
  }
  // A container that crashes at its start says why in its last line before it exits: the log of its last run.
  const crashing = /^([^:\s]+): CrashLoopBackOff\b/.exec(seen.stuck ?? "")?.[1];
  let crashed: PodEnd["crashed"];
  if (crashing !== undefined) {
    const line = await ports.logs(crashing, { tailLines: 5, previous: true }).then(
      (log) =>
        log
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .pop() ?? "",
      () => "",
    );
    if (line) crashed = { container: crashing, line };
  }
  return {
    phase: end,
    started: runBy !== undefined,
    ...(seen.stuck ? { stuck: seen.stuck } : {}),
    output,
    reasons: seen.reasons,
    ...(crashed ? { crashed } : {}),
  };
}

const nsArgs = (namespace?: string): string[] => (namespace ? ["--namespace", namespace] : []);

/** The workload kinds `jr2 up` rolls out and waits on. */
export type RolloutKind = "deployment" | "daemonset" | "statefulset";

/** One rollout to wait for: the object, by kind and name, in its namespace. */
export type RolloutRequest = {
  /** Default `deployment`. */
  kind?: RolloutKind;
  name: string;
  namespace: string;
  context?: string;
  timeoutSeconds?: number;
};

/**
 * An apply, and once more when it failed with AlreadyExists. Two converges on one cluster at the same
 * moment can each read that a cluster-wide object (a CRD, a PriorityClass, the DaemonSet
 * jr2-fence-node, Multus) does not exist, and each create it: the second create fails, although the
 * object is now there. The second apply finds it and updates it. Any other failure is thrown as it is.
 */
export async function onceMoreIfCreated<T>(apply: () => Promise<T>): Promise<T> {
  try {
    return await apply();
  } catch (err) {
    if (!/\bAlreadyExists\b|already exists/.test((err as Error).message)) throw err;
    return await apply();
  }
}

/** The argv of one rollout wait — pure, so the kind → `kubectl rollout status <kind>/<name>` mapping
 * is checkable without a cluster. */
export function rolloutStatusArgs({
  kind = "deployment",
  name,
  namespace,
  context,
  timeoutSeconds = 180,
}: RolloutRequest): string[] {
  return [
    ...ctxArgs(context),
    ...nsArgs(namespace),
    "rollout",
    "status",
    `${kind}/${name}`,
    `--timeout=${timeoutSeconds}s`,
  ];
}

/** ADR-0037's Kubernetes floor: 1.30, where ValidatingAdmissionPolicy is stable, which jr2's admission policy of
 * Docker access is (ADR-0085). `jr2 up` refuses below it. */
export const KUBE_FLOOR = { major: 1, minor: 30 } as const;

/**
 * Why this server version cannot host an Instance, or undefined when it can. Pure, so the floor is
 * checkable without a cluster. Judged on the leading `v<major>.<minor>` alone: distributions append
 * their own suffixes (`-gke.1200`, `+k3s1`, `-eks-…`), and none of them moves the feature gate. A
 * version with no such prefix is refused BY NAME rather than passed — a floor that waves through
 * what it cannot read is the timeout ADR-0046 exists to replace.
 */
export function kubeFloorRefusal(gitVersion: string): string | undefined {
  const floor = `${KUBE_FLOOR.major}.${KUBE_FLOOR.minor}`;
  const why = `jr2 needs Kubernetes ${floor} or newer, where ValidatingAdmissionPolicy is stable (ADR-0037, ADR-0085)`;
  const m = /^v?(\d+)\.(\d+)/.exec(gitVersion);
  if (!m) return `reports version "${gitVersion}", which names no major.minor; ${why}`;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  if (major > KUBE_FLOOR.major || (major === KUBE_FLOOR.major && minor >= KUBE_FLOOR.minor)) return undefined;
  return `runs Kubernetes ${gitVersion}; ${why}`;
}

/**
 * The floor of a Workspace and of the Instance Custodian: 1.33, where the ServiceCIDR object (networking.k8s.io/v1)
 * states the cluster's Service range. `jr2 up` reads the ranges of the cluster from it and from each node's pod range
 * (ADR-0084): each dial guard refuses them: `proxy`'s, the Effector's and the Repo cache's. Before 1.33 no object of
 * the API states the Service range (the API server's flag holds it), so jr2 cannot keep a Sandbox from it.
 */
export const SERVICE_CIDR_FLOOR = { major: 1, minor: 33 } as const;

/**
 * Why this server version cannot host a Workspace or the Instance Custodian, or undefined when it can. Judged as
 * {@link kubeFloorRefusal} judges: on the leading `v<major>.<minor>`, and a version with none is refused by name.
 */
export function serviceCidrRefusal(gitVersion: string): string | undefined {
  const floor = `${SERVICE_CIDR_FLOOR.major}.${SERVICE_CIDR_FLOOR.minor}`;
  const why =
    `a Workspace or the Instance Custodian needs Kubernetes ${floor} or newer, where the ServiceCIDR object states ` +
    "the cluster's Service range, which the dial guards of each Custodian and of the Repo cache refuse (ADR-0084, " +
    "ADR-0037). Run this Instance on a newer cluster, or with no workspace() and no Effect or Agent that the " +
    "Instance Custodian serves";
  const m = /^v?(\d+)\.(\d+)/.exec(gitVersion);
  if (!m) return `reports version "${gitVersion}", which names no major.minor; ${why}`;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  if (major > SERVICE_CIDR_FLOOR.major || (major === SERVICE_CIDR_FLOOR.major && minor >= SERVICE_CIDR_FLOOR.minor)) {
    return undefined;
  }
  return `runs Kubernetes ${gitVersion}; ${why}`;
}

/**
 * Did this read fail because the cluster has no such RESOURCE TYPE (`kubectl get sandboxes… ` on a
 * cluster with no jr2 CRD)? kubectl exits 1 with `the server doesn't have a resource type "…"`, and
 * that single failure means something no other one does: the kind cannot exist, so neither can any
 * object of it. Narrow on purpose — Forbidden and "connection refused" DID hide objects, and a
 * caller that degraded on those would build a keep set that deletes another instance's images.
 */
export function isMissingResourceType(err: unknown): boolean {
  return /doesn't have a resource type/i.test(err instanceof Error ? err.message : String(err));
}

/** The real admin port, over `kubectl` subprocesses. */
export const kubectlAdmin: KubeAdmin = {
  context: () => kubectlKube.currentContext(),

  async getJson({ kind, name, namespace, context }) {
    try {
      const { stdout } = await exec("kubectl", [
        ...ctxArgs(context),
        ...nsArgs(namespace),
        "get",
        kind,
        name,
        "-o",
        "json",
      ]);
      return JSON.parse(stdout);
    } catch {
      return undefined;
    }
  },

  async listJson({ kind, selector, fieldSelector, namespace, allNamespaces, context }) {
    const { stdout } = await exec(
      "kubectl",
      [
        ...ctxArgs(context),
        ...nsArgs(namespace),
        "get",
        kind,
        // AFTER the kind, unlike `--namespace`: kubectl reads a `--all-namespaces` that precedes
        // `get` as a plugin invocation and fails with "flags cannot be placed before plugin name".
        ...(!namespace && allNamespaces ? ["--all-namespaces"] : []),
        ...(selector ? ["-l", selector] : []),
        ...(fieldSelector ? ["--field-selector", fieldSelector] : []),
        "-o",
        "json",
      ],
      // A cluster-wide pod list (the sweep's third root, ADR-0039) blows past execFile's 1 MB
      // default on any cluster with real workloads, and a truncated read is a SMALLER keep set.
      { maxBuffer: 64 * 1024 * 1024 },
    );
    return (JSON.parse(stdout) as { items?: never[] }).items ?? [];
  },

  async apply({ manifest, context, serverSide, warn = (line) => process.stderr.write(`${line}\n`) }) {
    const { secrets, identities, rest } = splitSecrets(manifest);
    if (secrets !== undefined) {
      await onceMoreIfCreated(() =>
        execStdin(["kubectl", ...ctxArgs(context), "apply", ...SERVER_SIDE, "-f", "-"], secrets),
      );
      // The fallback for a migration that failed. Removing an annotation that is not there is no
      // fault, so this changes nothing once it is gone.
      try {
        await execStdin(
          ["kubectl", ...ctxArgs(context), "annotate", "--overwrite", "-f", "-", `${LAST_APPLIED}-`],
          identities!,
        );
      } catch (err) {
        const names = (JSON.parse(identities!) as { items: Array<{ metadata: { name: string } }> }).items
          .map((o) => o.metadata.name)
          .join(", ");
        warn(
          `warning: the ${LAST_APPLIED} annotation was not removed from Secret ${names} ` +
            `(${(err as Error).message}) — the next \`jr2 up\` tries again`,
        );
      }
    }
    if (rest !== undefined) {
      await onceMoreIfCreated(() =>
        execStdin(["kubectl", ...ctxArgs(context), "apply", ...(serverSide ? SERVER_SIDE : []), "-f", "-"], rest),
      );
    }
  },

  async applyFiles({ files, namespace, fieldManager, context }) {
    const args = ["--server-side", `--field-manager=${fieldManager}`, ...files.flatMap((f) => ["-f", f])];
    try {
      await exec("kubectl", [...ctxArgs(context), ...nsArgs(namespace), "apply", ...args]);
    } catch (err) {
      const { stderr } = err as { stderr?: unknown };
      throw new Error(typeof stderr === "string" && stderr.trim() ? stderr.trim() : (err as Error).message);
    }
  },

  async fieldManagers({ kind, name, namespace, context }) {
    const args = ["get", kind, name, "-o", "json", "--show-managed-fields", "--ignore-not-found"];
    const { stdout } = await exec("kubectl", [...ctxArgs(context), ...nsArgs(namespace), ...args], {
      maxBuffer: 16 * 1024 * 1024,
    });
    if (stdout.trim() === "") return [];
    const { metadata } = JSON.parse(stdout) as { metadata: { managedFields?: Array<{ manager?: string }> } };
    return (metadata.managedFields ?? []).flatMap((m) => m.manager ?? []);
  },

  async apiResources({ groupVersion, context }) {
    const path = groupVersion.includes("/") ? `/apis/${groupVersion}` : `/api/${groupVersion}`;
    try {
      const { stdout } = await exec("kubectl", [...ctxArgs(context), "get", "--raw", path], {
        maxBuffer: 16 * 1024 * 1024,
      });
      const { resources } = JSON.parse(stdout) as { resources?: ApiResource[] };
      return (resources ?? []).filter((r) => !r.name.includes("/"));
    } catch (err) {
      if (/\(NotFound\)/.test((err as Error).message)) return undefined;
      throw err;
    }
  },

  async create({ manifest, context }) {
    try {
      await execStdin(["kubectl", ...ctxArgs(context), "create", "-f", "-"], manifest);
      return "created";
    } catch (err) {
      if (/\(AlreadyExists\)/.test((err as Error).message)) return "exists";
      throw err;
    }
  },

  async createObject({ manifest, context }) {
    return JSON.parse(
      await execStdinOut(["kubectl", ...ctxArgs(context), "create", "-o", "json", "-f", "-"], manifest),
    );
  },

  async replace({ manifest, context }) {
    try {
      await execStdin(["kubectl", ...ctxArgs(context), "replace", "-f", "-"], manifest);
      return "replaced";
    } catch (err) {
      if (/\((Conflict|NotFound)\)/.test((err as Error).message)) return "changed";
      throw err;
    }
  },

  async deleteIf({ apiPath, uid, resourceVersion, propagationPolicy, context }) {
    const body = {
      kind: "DeleteOptions",
      apiVersion: "v1",
      preconditions: { uid, resourceVersion },
      ...(propagationPolicy ? { propagationPolicy } : {}),
    };
    try {
      await execStdin(["kubectl", ...ctxArgs(context), "delete", "--raw", apiPath, "-f", "-"], JSON.stringify(body));
      return "deleted";
    } catch (err) {
      if (/\((Conflict|NotFound)\)/.test((err as Error).message)) return "changed";
      throw err;
    }
  },

  async label({ kind, name, namespace, labels, context }) {
    const pairs = Object.entries(labels).map(([k, v]) => (v === null ? `${k}-` : `${k}=${v}`));
    await exec("kubectl", [...ctxArgs(context), ...nsArgs(namespace), "label", "--overwrite", kind, name, ...pairs]);
  },

  async patchMeta({ kind, name, namespace, resourceVersion, labels = {}, annotations = {}, context }) {
    const patch = JSON.stringify({ metadata: { resourceVersion, labels, annotations } });
    try {
      await exec("kubectl", [
        ...ctxArgs(context),
        ...nsArgs(namespace),
        "patch",
        kind,
        name,
        "--type=merge",
        "-p",
        patch,
      ]);
      return "patched";
    } catch (err) {
      if (/\((Conflict|NotFound)\)/.test((err as Error).message)) return "changed";
      throw err;
    }
  },

  async deleteObject({ kind, name, namespace, context, wait }) {
    await exec("kubectl", [
      ...ctxArgs(context),
      ...nsArgs(namespace),
      "delete",
      kind,
      name,
      "--ignore-not-found",
      `--wait=${wait !== false}`,
    ]);
  },

  async deleteManifest({ manifest, context }) {
    await execStdin(["kubectl", ...ctxArgs(context), "delete", "--ignore-not-found", "-f", "-"], manifest);
  },

  async waitRollout(req) {
    await exec("kubectl", rolloutStatusArgs(req));
  },

  async logs({ namespace, pod, container, tailLines = 20, previous, context }) {
    try {
      const { stdout } = await exec("kubectl", [
        ...ctxArgs(context),
        ...nsArgs(namespace),
        "logs",
        pod,
        ...(container ? ["-c", container] : []),
        `--tail=${tailLines}`,
        ...(previous ? ["--previous"] : []),
      ]);
      return stdout;
    } catch {
      return ""; // "the container wrote nothing readable" IS the answer here — see the port's doc
    }
  },

  async execIn({ namespace, pod, container, argv, timeoutSeconds, context }) {
    try {
      const { stdout, stderr } = await exec(
        "kubectl",
        [...ctxArgs(context), "exec", "-n", namespace, pod, "-c", container, "--", ...argv],
        { timeout: timeoutSeconds * 1000, maxBuffer: 4 * 1024 * 1024 },
      );
      return { code: 0, stdout, stderr };
    } catch (e) {
      const err = e as { code?: unknown; stdout?: string; stderr?: string; killed?: boolean };
      if (typeof err.code === "number" && !err.killed) {
        return { code: err.code, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
      }
      throw new Error(`kubectl exec in ${namespace}/${pod} (${container}) did not run: ${(e as Error).message}`);
    }
  },

  async serverVersion({ context }) {
    // `get --raw /version`, not `kubectl version`: that one reports the CLIENT too; this asks the
    // server alone, and answers in the server's own JSON. Bounded like every first contact: it is
    // the first thing `jr2 up` asks, so a dead context fails here, fast, with kubectl's own reason.
    try {
      const { stdout } = await exec("kubectl", [...ctxArgs(context), "get", "--raw", "/version", ...reachArgs], {
        timeout: REACH_BUDGET_MS,
      });
      return (JSON.parse(stdout) as { gitVersion?: string }).gitVersion ?? "";
    } catch (e) {
      throw new Error(unreachable(e));
    }
  },

  async dryRunCreate({ manifest, as, context }) {
    const asUser = as !== undefined ? [`--as=${as}`] : [];
    const out = await execStdinOut(
      ["kubectl", ...ctxArgs(context), ...asUser, "create", "--dry-run=server", "-o", "json", "-f", "-"],
      manifest,
    );
    return JSON.parse(out) as { spec?: { resources?: unknown } };
  },

  async awaitPodEnd({ namespace, name, container, startSeconds, runSeconds, context, onPending, onLog }) {
    const ctx = context ? { context } : {};
    return waitPodEnd(
      {
        pod: () => kubectlAdmin.getJson<CheckPodObject>({ kind: "pod", name, namespace, ...ctx }),
        // A read that fails is no event: the wait goes on, and its bounds still hold.
        events: () =>
          kubectlAdmin
            .listJson<{ reason?: string; message?: string; count?: number; lastTimestamp?: string }>({
              kind: "event",
              fieldSelector: `involvedObject.name=${name}`,
              namespace,
              ...ctx,
            })
            .catch(() => []),
        ...(onPending ? { pending: onPending } : {}),
        ...(onLog ? { log: onLog } : {}),
        logs: (c, opts) => kubectlAdmin.logs({ namespace, pod: name, container: c, ...opts, ...ctx }),
        sleep,
        now: Date.now,
      },
      { container, startSeconds, runSeconds },
    );
  },
};

/** What a rollout wait needs to know to go looking: the workload that did not come up (a Deployment
 * unless `kind` says otherwise), and the label selector its pods carry (each converge layer already
 * knows its own — it verifies the running image through the same selector). */
export type RolloutTarget = {
  kind?: RolloutKind;
  name: string;
  namespace: string;
  selector: string;
  context?: string;
  /** Default 180s (see `rolloutStatusArgs`). */
  timeoutSeconds?: number;
};

/** One container's state, as the kubelet tells it. `reason`/`message` are its words verbatim — the
 * diagnosis table below may annotate them, never restate them (ADR-0046).
 *
 * `lastExit` is carried BESIDE them and never instead: a container in CrashLoopBackOff is WAITING,
 * and its waiting message is the uninformative "back-off 40s restarting failed container" while the
 * sentence that says why ("exec format error") sits in the exit it is backing off from. Keeping
 * only the current state is exactly how the ADR-0045 failure stayed invisible. */
type ContainerEvidence = {
  name: string;
  image?: string;
  ready?: boolean;
  restarts?: number;
  reason?: string;
  message?: string;
  lastExit?: string;
};

/** One pod's whole story: what it is, where it landed, what its containers say, what the cluster
 * said about it, and the tail of the container that is not running. */
type PodEvidence = {
  name: string;
  phase?: string;
  node?: string;
  nodeArch?: string;
  containers: ContainerEvidence[];
  events: string[];
  logs?: { container: string; text: string };
};

/** Everything the failed rollout could be seen to say. `notes` carries the reads that could NOT be
 * made, said out loud: a silent gap here reads as "the cluster had nothing to say", which is the
 * exact lie this diagnosis exists to stop telling. */
type RolloutEvidence = { pods: PodEvidence[]; notes: string[] };

/** How many pods are worth printing. A failed rollout is usually one pod saying one thing; past a
 * handful the message stops being read at all. */
const EVIDENCE_PODS = 3;

type PodStatusObject = {
  metadata: { name: string; deletionTimestamp?: string };
  spec?: { nodeName?: string; containers?: Array<{ name?: string; image?: string }> };
  status?: {
    phase?: string;
    containerStatuses?: ContainerStatusObject[];
    initContainerStatuses?: ContainerStatusObject[];
  };
};

type TerminatedState = { reason?: string; exitCode?: number; message?: string };

type ContainerStatusObject = {
  name?: string;
  image?: string;
  ready?: boolean;
  restartCount?: number;
  state?: { waiting?: { reason?: string; message?: string }; terminated?: TerminatedState };
  lastState?: { terminated?: TerminatedState };
};

type EventObject = {
  metadata: { name: string; creationTimestamp?: string };
  type?: string;
  reason?: string;
  message?: string;
  lastTimestamp?: string;
  eventTime?: string;
  involvedObject?: { kind?: string; name?: string };
};

/**
 * A rollout's failure, made readable (ADR-0046). `kubectl rollout status` reports its verdict and
 * nothing else — `error: timed out waiting for the condition` — so the fact that says WHY (an
 * `exec format error`, a pull the kubelet gave up on, a Secret that is not there) lives in the
 * pods, which the caller then goes and reads by hand. So the evidence leads, kubectl's verdict follows, and `jr2 up`'s three rollout waits share the one pair
 * of eyes.
 *
 * Every read here is best-effort by construction. It runs only after a failure has already
 * happened, so a diagnosis that can itself throw would replace a bad error with a worse one.
 */
export async function rolloutFailure(kube: KubeAdmin, err: unknown, target: RolloutTarget): Promise<Error> {
  const verdict = (err instanceof Error ? err.message : String(err)).trim();
  let evidence: RolloutEvidence;
  try {
    evidence = await gatherRolloutEvidence(kube, target);
  } catch (gatherErr) {
    evidence = { pods: [], notes: [`the pods could not be read (${errText(gatherErr)})`] };
  }
  const lines = [
    `${target.name}: rollout did not complete in namespace ${target.namespace} — the pods say:`,
    "",
    ...renderEvidence(evidence, target),
  ];
  // The named diagnoses sit BETWEEN the evidence and the verdict, and only ever point at what is
  // printed above them: a table that swallowed the evidence would turn a wrong match into a lie,
  // while one that annotates it costs nothing when wrong (ADR-0046).
  const diagnosis = diagnoseRollout(evidence, target);
  if (diagnosis.length > 0) lines.push("", ...diagnosis);
  if (verdict) lines.push("", verdict);
  return new Error(lines.join("\n"));
}

/** One error's words, whatever was thrown — every gathering read reports its own failure this way. */
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Read once, degrade per read: a listing that fails becomes a note, never an exception. */
async function gatherRolloutEvidence(kube: KubeAdmin, target: RolloutTarget): Promise<RolloutEvidence> {
  const { namespace, selector } = target;
  const ctx = target.context ? { context: target.context } : {};
  const notes: string[] = [];

  let pods: PodStatusObject[] = [];
  try {
    pods = await kube.listJson<PodStatusObject>({ kind: "pod", selector, namespace, ...ctx });
  } catch (err) {
    notes.push(`pods matching ${selector} could not be listed (${errText(err)})`);
  }
  // Pods on the way out belong to the OUTGOING ReplicaSet: they are what the cluster is done
  // running, not what refused to come up.
  const live = pods.filter((p) => !p.metadata.deletionTimestamp);
  if (pods.length > 0 && live.length === 0) notes.push(`every pod matching ${selector} is terminating`);
  if (pods.length === 0 && notes.length === 0) {
    const maker =
      target.kind === "daemonset"
        ? "the DaemonSet"
        : target.kind === "statefulset"
          ? "the StatefulSet"
          : "the ReplicaSet";
    notes.push(`no pod matches ${selector} — ${maker} made none (check quota, node taints, and the selector)`);
  }

  let events: EventObject[] = [];
  try {
    events = await kube.listJson<EventObject>({ kind: "event", namespace, ...ctx });
  } catch (err) {
    notes.push(`events could not be listed (${errText(err)})`);
  }

  const chosen = [...live].sort(byTrouble).slice(0, EVIDENCE_PODS);
  const out: PodEvidence[] = [];
  for (const pod of chosen) {
    const statuses = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])];
    // A pod that never got as far as a container status (unschedulable, still Pending) still has a
    // spec, and the refs it names are evidence — the empty case must not print an empty pod.
    const containers: ContainerEvidence[] =
      statuses.length > 0
        ? statuses.map((s) => containerEvidence(s, pod))
        : (pod.spec?.containers ?? []).map((c) => ({
            name: c.name ?? "(unnamed)",
            ...(c.image ? { image: c.image } : {}),
          }));
    // The container to quote is the one that is NOT running: an init container that failed blocks
    // everything behind it, so it is read first.
    const troubled = statuses.find((s) => s.ready !== true) ?? statuses[0];
    const evidence: PodEvidence = {
      name: pod.metadata.name,
      phase: pod.status?.phase,
      node: pod.spec?.nodeName,
      containers,
      events: podEvents(events, pod.metadata.name),
    };
    // The node's architecture is what an `exec format error` is measured against (ADR-0045), and
    // it is one cheap read of an object the pod already names.
    if (pod.spec?.nodeName) {
      const node = await kube.getJson<{ status?: { nodeInfo?: { architecture?: string } } }>({
        kind: "node",
        name: pod.spec.nodeName,
        ...ctx,
      });
      const arch = node?.status?.nodeInfo?.architecture;
      if (arch) evidence.nodeArch = arch;
    }
    if (troubled?.name) {
      // The current instance first, then the one before it: a container in CrashLoopBackOff has
      // already been torn down, so its own words survive only under `--previous`.
      const text =
        (await kube.logs({ namespace, pod: pod.metadata.name, container: troubled.name, tailLines: 20, ...ctx })) ||
        (await kube.logs({
          namespace,
          pod: pod.metadata.name,
          container: troubled.name,
          tailLines: 20,
          previous: true,
          ...ctx,
        }));
      if (text.trim()) evidence.logs = { container: troubled.name, text: text.trim() };
    }
    out.push(evidence);
  }
  if (live.length > out.length) notes.push(`${live.length - out.length} further pod(s) not shown`);
  return { pods: out, notes };
}

/** Not-ready pods first — the ones that failed are the ones worth the space. A pod with NO container
 * statuses at all is trouble too, not the absence of it: that is a pod the kubelet never got as far
 * as starting (unschedulable, still Pending), which is exactly the one a failed rollout is about —
 * and `every` on an empty list would otherwise sort it last, behind the pods that came up. */
function byTrouble(a: PodStatusObject, b: PodStatusObject): number {
  const ready = (p: PodStatusObject): number => {
    const statuses = p.status?.containerStatuses ?? [];
    return statuses.length > 0 && statuses.every((c) => c.ready === true) ? 1 : 0;
  };
  return ready(a) - ready(b);
}

function containerEvidence(status: ContainerStatusObject, pod: PodStatusObject): ContainerEvidence {
  const waiting = status.state?.waiting;
  const ended = status.state?.terminated;
  const before = status.lastState?.terminated;
  const out: ContainerEvidence = { name: status.name ?? "(unnamed)" };
  // The SPEC's ref, not the status's: the spec carries the ref this converge asked for, while the
  // status may carry whatever the kubelet resolved it to (or nothing, on a pull that never landed).
  const image = pod.spec?.containers?.find((c) => c.name === status.name)?.image ?? status.image;
  if (image) out.image = image;
  if (status.ready !== undefined) out.ready = status.ready;
  if (status.restartCount) out.restarts = status.restartCount;
  if (waiting?.reason) out.reason = waiting.reason;
  else if (ended) out.reason = `${ended.reason ?? "Terminated"} (exit ${ended.exitCode ?? "?"})`;
  const msg = waiting?.message ?? ended?.message;
  if (msg) out.message = msg.trim();
  // A WAITING container is backing off from an exit that already happened, and that exit is where
  // the cause is written (see {@link ContainerEvidence}) — so it is carried beside the waiting
  // words, never in place of them.
  if (waiting && before) {
    out.lastExit = [
      `last exit ${before.exitCode ?? "?"}`,
      ...(before.reason ? [`(${before.reason})`] : []),
      ...(before.message ? [`— ${before.message.trim()}`] : []),
    ].join(" ");
  }
  return out;
}

/** The events about one pod, oldest first, last few only — the kubelet's own narration. */
function podEvents(events: EventObject[], pod: string): string[] {
  const when = (e: EventObject): string => e.lastTimestamp ?? e.eventTime ?? e.metadata.creationTimestamp ?? "";
  return events
    .filter((e) => e.involvedObject?.name === pod)
    .sort((a, b) => when(a).localeCompare(when(b)))
    .slice(-4)
    .map((e) => `${e.type ?? "Normal"} ${e.reason ?? "?"}: ${(e.message ?? "").trim()}`);
}

/** The evidence, printed raw — the thing every named diagnosis is only allowed to annotate. */
function renderEvidence(evidence: RolloutEvidence, target: RolloutTarget): string[] {
  const lines: string[] = [];
  for (const pod of evidence.pods) {
    const where = pod.node ? ` on node ${pod.node}${pod.nodeArch ? ` (${pod.nodeArch})` : ""}` : "";
    lines.push(`  pod ${pod.name} (${pod.phase ?? "phase unknown"})${where}`);
    for (const c of pod.containers) {
      const restarts = c.restarts ? `, ${c.restarts} restart(s)` : "";
      lines.push(`    container ${c.name}: ${c.reason ?? (c.ready ? "ready" : "not ready")}${restarts}`);
      if (c.image) lines.push(`      image ${c.image}`);
      if (c.message) for (const l of c.message.split("\n")) lines.push(`      ${l}`);
      if (c.lastExit) for (const l of c.lastExit.split("\n")) lines.push(`      ${l}`);
    }
    for (const e of pod.events) lines.push(`    event ${e}`);
    if (pod.logs) {
      lines.push(`    logs (${pod.logs.container}, last lines):`);
      for (const l of pod.logs.text.split("\n")) lines.push(`      | ${l}`);
    }
  }
  for (const note of evidence.notes) lines.push(`  ${note}`);
  if (lines.length === 0) lines.push(`  (nothing readable matched ${target.selector})`);
  return lines;
}

/**
 * The named diagnoses (ADR-0046): four causes someone actually hit, each naming the way back. They
 * ANNOTATE the evidence above them and never replace it — every claim here is about text the
 * message already printed raw, so a wrong match costs a wrong sentence and no facts.
 */
function diagnoseRollout(evidence: RolloutEvidence, target: RolloutTarget): string[] {
  const lines: string[] = [];
  for (const pod of evidence.pods) {
    const said = [
      ...pod.containers.map((c) => `${c.reason ?? ""} ${c.message ?? ""} ${c.lastExit ?? ""}`),
      ...pod.events,
      pod.logs?.text ?? "",
    ].join("\n");
    const ref = pod.containers.find((c) => c.ready !== true)?.image ?? pod.containers[0]?.image;

    // 1. The failure that produced ADR-0045, still named here: belt-and-braces, and the only trace
    // left for a pre-0045 image or a registry-ref Sandbox Image jr2 never built.
    const wrongPlatform = /exec format error/i.test(said);
    if (wrongPlatform) {
      const built = taggedPlatforms(ref);
      lines.push(
        `diagnosis: ${pod.name} carries an image built for another platform — the node cannot run its binaries.`,
        `  image ${ref ?? "(unknown)"}${built ? ` — its tag names ${built}` : " — its tag names no platform"}`,
        `  node  ${pod.node ?? "(unknown)"}${pod.nodeArch ? ` runs ${pod.nodeArch}` : ""}`,
        `  \`jr2 up\` builds for the platforms the cluster's nodes report (ADR-0045); re-run it with --force to` +
          ` rebuild this image, or name the set with \`platforms\` in jr2.config.ts.`,
      );
    }

    // 2. A ref the kubelet could not fetch. The trap is the bare ref: no registry host means Docker
    // Hub, which is never where a jr2-built image is.
    if (/ImagePullBackOff|ErrImagePull/i.test(said)) {
      lines.push(
        `diagnosis: the kubelet could not pull ${ref ?? "the image"}.`,
        `  it resolves to ${resolveRef(ref)}`,
        ...(isBareRef(ref)
          ? [
              `  a ref with no registry host resolves to Docker Hub, so an image jr2 built locally must have been` +
                ` delivered to this cluster (kind load, or a push to the configured \`registry\`) — \`jr2 up --force\`` +
                ` rebuilds and re-delivers it.`,
            ]
          : [`  check the push landed there and that this cluster may pull from it (credentials, network, mirror).`]),
      );
    }

    // 3. The container ran, so its own last words are the diagnosis; this entry exists to say
    // "read the tail above", not to interpret it. Yielded to the entry above when the crash it
    // backs off from is a platform mismatch: that is the same crash with a cause attached, and two
    // names for one failure is how a table starts lying.
    if (!wrongPlatform && /CrashLoopBackOff/i.test(said)) {
      lines.push(
        pod.logs
          ? `diagnosis: ${pod.name} starts and exits — the log tail above is what it said on its way out.`
          : `diagnosis: ${pod.name} starts and exits, and wrote nothing readable — ` +
              `\`kubectl -n ${target.namespace} logs ${pod.name} --previous\` once it restarts again.`,
      );
    }

    // 4. What slipped past the converge's own `envFrom` preflight (ADR-0019): the kubelet names the
    // object it could not find, so the diagnosis is to repeat that name where it can be seen.
    if (/CreateContainerConfigError/i.test(said)) {
      const missing = /(secret|configmap)\s+"([^"]+)"\s+not found/i.exec(said);
      lines.push(
        missing
          ? `diagnosis: the pod's env references ${missing[1]!.toLowerCase()} "${missing[2]}", which this namespace` +
              ` does not hold — create it, then re-run \`jr2 up\`.`
          : `diagnosis: the container's configuration cannot be built from what the namespace holds — the object it` +
              ` names is in the message above.`,
      );
    }
  }
  return lines;
}

/** The platforms a content-addressed tag names (ADR-0045: `<hash>-<arch>[-<arch>]`), or undefined
 * for a tag that names none — a pre-0045 image, or a ref jr2 never built. */
function taggedPlatforms(ref?: string): string | undefined {
  if (!ref) return undefined;
  const tag = ref.slice(ref.lastIndexOf(":") + 1);
  const suffix = /(?:-(?:amd64|arm64|arm|386|s390x|ppc64le|riscv64))+$/.exec(tag);
  return suffix ? suffix[0].slice(1).split("-").join(" + ") : undefined;
}

/** Does this ref name a registry at all? Docker's own rule: only a FIRST PATH SEGMENT — there must
 * be a `/` — that carries a dot, a port, or is `localhost` is a registry host. Everything else is a
 * Docker Hub path, and `jr2-instance-demo:4a77b1-amd64` is the trap this exists to name: the colon
 * belongs to the tag, so the ref has no host and the kubelet asks Docker Hub for it. */
function isBareRef(ref?: string): boolean {
  if (!ref) return false;
  const slash = ref.indexOf("/");
  if (slash === -1) return true;
  const first = ref.slice(0, slash);
  return !(first.includes(".") || first.includes(":") || first === "localhost");
}

/** What the kubelet will actually ask for — the same normalization docker applies, spelled out. */
function resolveRef(ref?: string): string {
  if (!ref) return "(unknown)";
  if (!isBareRef(ref)) return ref;
  return `docker.io/${ref.includes("/") ? ref : `library/${ref}`}`;
}

/** A server-side apply as jr2's own field manager. jr2 is the only writer of what it applies, so it
 * takes the fields it names (`--force-conflicts`) from an older client-side apply. */
const SERVER_SIDE = ["--server-side", "--force-conflicts", "--field-manager=jr2"];

/** The annotation in which a client-side apply keeps a copy of the whole object it applied. */
export const LAST_APPLIED = "kubectl.kubernetes.io/last-applied-configuration";

/**
 * A manifest, split for `apply`: its Secrets as one List to apply server-side, the names of those
 * Secrets alone (for the annotation's removal), and the other objects as they were given. A
 * Secret's `stringData` goes into `data` (base64): a server-side apply owns the fields it names,
 * and `stringData` is write-only, so a key that a later apply leaves out would stay in `data`. A
 * manifest that is not JSON (the operator's YAML, which holds no Secret) is all `rest`. Pure, for
 * its test.
 */
export function splitSecrets(manifest: string): { secrets?: string; identities?: string; rest?: string } {
  let parsed: { kind?: string; items?: Array<Record<string, unknown>> } & Record<string, unknown>;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    return { rest: manifest };
  }
  const items = parsed.kind === "List" ? (parsed.items ?? []) : [parsed];
  const secrets = items.filter((o) => o.kind === "Secret");
  if (!secrets.length) return { rest: manifest };
  const others = items.filter((o) => o.kind !== "Secret");
  const list = (objects: unknown[]) => JSON.stringify({ apiVersion: "v1", kind: "List", items: objects });
  return {
    secrets: list(secrets.map(serverSideSecret)),
    identities: list(
      secrets.map((o) => {
        const m = o.metadata as { name: string; namespace?: string };
        return {
          apiVersion: "v1",
          kind: "Secret",
          metadata: { name: m.name, ...(m.namespace ? { namespace: m.namespace } : {}) },
        };
      }),
    ),
    ...(others.length ? { rest: list(others) } : {}),
  };
}

/** A Secret with its `stringData` in `data`, as Kubernetes stores it: a key in both takes the
 * `stringData` value, as the API server merges them. */
function serverSideSecret(o: Record<string, unknown>): Record<string, unknown> {
  const { stringData, ...secret } = o as { stringData?: Record<string, string> } & Record<string, unknown>;
  if (stringData === undefined) return secret;
  const encoded = Object.fromEntries(
    Object.entries(stringData).map(([k, v]) => [k, Buffer.from(v, "utf8").toString("base64")]),
  );
  return { ...secret, data: { ...((secret.data as Record<string, string> | undefined) ?? {}), ...encoded } };
}

/** Run a command feeding `stdin`, surfacing stderr in the thrown error (kubectl's messages are the
 * useful part of an apply failure). */
function execStdin(cmd: string[], stdin: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd[0]!, cmd.slice(1));
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd.join(" ")} exited (${code}): ${err.trim()}`)),
    );
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

/** `execStdin`, keeping stdout. */
function execStdinOut(cmd: string[], stdin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd[0]!, cmd.slice(1));
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(`${cmd.join(" ")} exited (${code}): ${err.trim()}`)),
    );
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

/**
 * The pod ADR-0060's check dry-runs: one that states pod-level resources (KEP-2837). A server
 * whose PodLevelResources gate is off drops `spec.resources` at admission without a word, and a
 * Sandbox pod whose User Container or Docker daemon has no split then runs Burstable — that
 * container unbounded, against "jr2 reserves the whole Size". On by default from 1.34, above
 * KUBE_FLOOR, so a server from 1.30 to 1.33, or one whose owner turned it off, trips this. Shaped for the `restricted` Pod Security level, so a namespace that enforces
 * it does not refuse the probe for another reason. Never scheduled, never pulled.
 */
export function podResourcesProbe(namespace: string): object {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: "jr2-pod-resources-probe", namespace },
    spec: {
      resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { cpu: "10m", memory: "16Mi" } },
      securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: "RuntimeDefault" } },
      containers: [
        {
          name: "probe",
          image: "registry.k8s.io/pause:3.10",
          securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
        },
      ],
    },
  };
}

/** The real kube port, over `kubectl` subprocesses. */
export const kubectlKube: KubePort = {
  async currentContext() {
    try {
      const { stdout } = await exec("kubectl", ["config", "current-context"]);
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  },

  // `--ignore-not-found` is what separates the two faults BY EXIT CODE rather than by matching on
  // kubectl's English: an absent Secret exits 0 with empty stdout, and everything else — no route,
  // no credentials, RBAC refusing the read — exits non-zero and is reported rather than swallowed.
  async readSecret({ namespace, name, key, context }) {
    try {
      const { stdout } = await exec(
        "kubectl",
        [
          ...ctxArgs(context),
          "--namespace",
          namespace,
          "get",
          "secret",
          name,
          "--ignore-not-found",
          "-o",
          `jsonpath={.data.${key}}`,
          ...reachArgs,
        ],
        { timeout: REACH_BUDGET_MS },
      );
      return stdout ? Buffer.from(stdout, "base64").toString("utf8") : undefined;
    } catch (e) {
      throw new Error(unreachable(e));
    }
  },

  async selfSubject({ context }) {
    try {
      const { stdout } = await exec(
        "kubectl",
        [...ctxArgs(context), "auth", "whoami", "-o", "jsonpath={.status.userInfo.username}", ...reachArgs],
        { timeout: REACH_BUDGET_MS },
      );
      return stdout.trim() || undefined;
    } catch {
      return undefined; // a server without the API, or RBAC that refuses it: no claim, and no failure
    }
  },

  // `:port` asks kubectl for an ephemeral local port, announced on its stdout as
  // "Forwarding from 127.0.0.1:<local> -> <remote>" — parsed rather than raced.
  portForward({ namespace, service, pod, port, context }) {
    return new Promise((resolve, reject) => {
      const child = spawn("kubectl", [
        ...ctxArgs(context),
        "--namespace",
        namespace,
        "port-forward",
        pod !== undefined ? `pod/${pod}` : `service/${service}`,
        `:${port}`,
      ]);
      const kill = endsWithProcess(child);
      let out = "";
      let err = "";
      // The forward is long-lived by design, so the bound is on its FIRST BYTE, not on the child:
      // silence here is the same unreachable cluster the Secret read just survived, and a verb that
      // waits forever for the announcement has only moved the hang one line down.
      const gaveUp = setTimeout(() => {
        kill();
        reject(new Error(`kubectl port-forward: no answer after ${REACH_BUDGET_MS / 1000}s`));
      }, REACH_BUDGET_MS);
      gaveUp.unref?.();
      const settle =
        <T>(f: (v: T) => void) =>
        (v: T) => {
          clearTimeout(gaveUp);
          f(v);
        };
      const done = settle(resolve);
      const failed = settle(reject);
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        const m = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(out);
        if (m) done({ url: `http://127.0.0.1:${m[1]}`, close: kill });
      });
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.on("error", (e) => failed(new Error(`kubectl port-forward failed: ${e.message}`)));
      child.on("close", (code) => failed(new Error(`kubectl port-forward exited (${code}): ${err.trim()}`)));
    });
  },
};

/** How long a new namespace may take to get its ServiceAccount `default`. */
export const NAMESPACE_SA_WAIT_MS = 60_000;

/**
 * Wait until the namespace `name` has its ServiceAccount `default`. The cluster's controller makes it some time after
 * the namespace, and the API refuses each pod of the namespace until it is there (`error looking up service account
 * <ns>/default`). Directly after `kind create cluster` that time is seconds. Throws a refusal after the bound.
 */
export async function awaitDefaultServiceAccount(
  kube: Pick<KubeAdmin, "getJson">,
  name: string,
  opts: { context?: string; timeoutMs?: number; pollMs?: number; now?: () => number },
): Promise<void> {
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? NAMESPACE_SA_WAIT_MS;
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  const end = now() + timeoutMs;
  for (;;) {
    if ((await kube.getJson({ kind: "serviceaccount", name: "default", namespace: name, ...ctx })) !== undefined)
      return;
    if (now() >= end) {
      throw new Error(
        `the namespace ${name} has no ServiceAccount default after ${Math.round(timeoutMs / 1000)}s, and the API ` +
          "refuses each pod there until it has one. The cluster's controller manager makes it: see " +
          "`kubectl -n kube-system get pods` and the controller manager's log.",
      );
    }
    await sleep(opts.pollMs ?? 1_000);
  }
}

/** Create the namespace `name` when the cluster has none of that name, and wait for its ServiceAccount `default`
 * ({@link awaitDefaultServiceAccount}). It sets no label: a namespace of the cluster's (such as `jr2-system`) is not an
 * Instance's. */
export async function ensureNamespace(
  kube: Pick<KubeAdmin, "getJson" | "create">,
  name: string,
  opts: { context?: string; timeoutMs?: number; pollMs?: number; now?: () => number },
): Promise<void> {
  const ctx = opts.context !== undefined ? { context: opts.context } : {};
  if ((await kube.getJson({ kind: "namespace", name, ...ctx })) === undefined) {
    await kube.create({
      manifest: JSON.stringify({ apiVersion: "v1", kind: "Namespace", metadata: { name } }),
      ...ctx,
    });
  }
  await awaitDefaultServiceAccount(kube, name, opts);
}

/** A ConfigMap as a read gives it. */
export type ConfigMapObject = { metadata?: { name?: string }; data?: Record<string, string> };

/**
 * Read one ConfigMap by name: the object, `"missing"` when the namespace has none of that name, `{ forbidden }` when
 * the API refused the read. Any other failure throws. (`getJson` reads each failure as absent.)
 */
export async function readConfigMap(
  kube: Pick<KubeAdmin, "listJson">,
  opts: { namespace: string; name: string; context?: string },
): Promise<ConfigMapObject | "missing" | { forbidden: string }> {
  try {
    const items = await kube.listJson<ConfigMapObject>({
      kind: "configmap",
      fieldSelector: `metadata.name=${opts.name}`,
      namespace: opts.namespace,
      ...(opts.context !== undefined ? { context: opts.context } : {}),
    });
    return items[0] ?? "missing";
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    if (/\bforbidden\b/i.test(text)) return { forbidden: text.split("\n")[0]!.trim() };
    throw err;
  }
}
