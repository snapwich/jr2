// The Sandbox port on Kubernetes (ADR-0001): the Orchestrator asks for a Sandbox and its Custodian
// with ONE Workspace object, and it reads only that object's status. It composes nothing: the
// operator makes the pair's NetworkPolicy, the Custodian's Service, the Custodian pod and the Sandbox
// CR from the object and from the converged ConfigMap of the Assembly. So this file writes no pod,
// no Secret, no ConfigMap and no Sandbox CR, and reads none (ADR-0063).
//
//   place      create the Workspace object, then wait with no deadline until each pod of the pair
//              has a node (ADR-0064), hearing why it waits.
//   provision  wait, under a budget, until the status says `Ready` with both UIDs, the Custodian's
//              address and the Harness's key (ADR-0021, ADR-0058). It then pins that identity.
//   attach     `POST /attach` to the Harness, on the mutual TLS of the placement (ADR-0058, ADR-0063).
//   renew      a merge patch of `shutdownTime` and the hold mark (ADR-0021).
//   destroy    delete the object; its delete waits for its pods (ADR-0021).
//
// A key of a pair does not change while the pair lives (ADR-0058): the operator reads the keys one
// time, before the first `Ready`, and a Custodian pod that is gone is never made again. So the first
// whole identity that the status shows, in any phase but Lost or Refused, is pinned for the name. A
// status that later shows another key, address or pod UID is not trusted: the seam gives no key for
// it, and Continuity says the Workspace is Lost. The pin is in memory: a restarted Orchestrator pins
// again from the status, also while the operator writes `Pending` for a pod that is not Ready.
//
// No key and a key that is not known YET are not the same (ADR-0021: unknown is never loss). Before
// the watch's first list, the seam knows nothing: a key read then rejects with `KeyUnknown`, an error
// before any connection, which each wire sends again; it is never a key refusal.

import { matchCredential, type GitCredential } from "../config/config.ts";
import { neverDelivered, routabilityLine, transportCode, transportDetail } from "../lib/dial.ts";
import { createHarnessClient } from "../turns/harness-client.ts";
import { HARNESS_TLS_PORT, harnessTransport, type HarnessPinned } from "../turns/harness-transport.ts";
import type { HarnessKeys } from "./harness-listener.ts";
import { isAlreadyExists, isNotFound, WORKSPACES, type KubeClient } from "./kube-client.ts";
import { ANNOTATION_HOLD, HOLD_HELD, HOLD_RELEASED, LABEL_SANDBOX_RUN } from "../config/names.ts";
import { isKeyRefusal } from "@jr2/agent-protocol/pinned-tls";
import { placementKey } from "./placement-key.ts";
import { repoIdentity } from "../config/repo-identity.ts";
import {
  INSTANCE_PLACEMENT,
  type AttachError,
  type AttachRequest,
  type AttachResponse,
} from "@jr2/agent-protocol/wire";
import type { Continuity, SandboxLoss, SandboxPort } from "../authoring/workspace.ts";
import type { ContainerEnd, HarnessRestarts, MemoryKill } from "../turns/actor.ts";
import type { PlacingWait } from "../turns/registration.ts";
import {
  assemblyWorkspaceId,
  containerOf,
  statusText,
  workspaceObject,
  workspaceValue,
  workspaceView,
  type ContainerView,
  type PodView,
  type WorkspaceView,
} from "./workspace-object.ts";
import { watchWorkspaces, type WorkspaceWatch } from "./workspace-watch.ts";

/** The Custodian's container that runs the Harness, and the Sandbox's container of the Sandbox Image
 * (ADR-0005). The status names each container by its name. */
export const HARNESS_CONTAINER = "harness";
export const SANDBOX_CONTAINER = "sandbox";

/** A container that restarted this many times before the pair was ever Ready crash-loops (ADR-0063). */
const CRASH_LOOP_RESTARTS = 2;
/** The kubelet's reasons for a container that it will never start: no retry mends them. */
const TERMINAL_WAITING: ReadonlySet<string> = new Set(["InvalidImageName", "ErrImageNeverPull"]);
/** The kubelet's words when a container's image would run as root, or names a user that it cannot
 * prove non-root, under `runAsNonRoot`: no retry mends them, as the image decides (ADR-0005, ADR-0037). */
const RUNS_AS_ROOT = /runAsNonRoot and image will run as root/;
const USER_IS_A_NAME = /runAsNonRoot and image has non-numeric user/;
const OOM_KILLED = "OOMKilled";
/** How long a memory fault waits for the status's word, which can trail the restart (ADR-0061). */
const MEMORY_FAULT_GRACE_MS = 5_000;
/** How far a node's clock may be from this one (ADR-0001). */
const MEMORY_FAULT_SKEW_MS = 10_000;
const ATTACH_WINDOW_MS = 90_000;
/** The longest answer of an attach that is read. */
const MAX_ATTACH_ANSWER = 1 << 20;
/** How long a key read waits for the watch's first list. */
const KEY_SYNC_MS = 4_000;
/** How long `destroy` waits for the object to go (its delete waits for its pods). */
const DESTROY_WAIT_MS = 60_000;

/** A key read before the watch's first list: the seam does not know the key yet (ADR-0021). It is
 * an error before any connection (`syscall: "connect"`), so a wire sends again and never takes it for
 * a refused key (ADR-0058). */
export class KeyUnknown extends Error {
  readonly code = "JR2_KEY_UNKNOWN";
  readonly syscall = "connect";
  constructor(placement: string) {
    super(
      `the Harness's key of the placement "${placement}" is not known yet: the watch of the Workspace objects ` +
        "has not listed them (ADR-0021)",
    );
    this.name = "KeyUnknown";
  }
}

/** The identity of a pair that the Orchestrator trusts once the status showed it whole (ADR-0021, ADR-0058). */
type Identity = {
  /** The UID of the Workspace object: a new object of the same name is a new pair. */
  objectUid: string | undefined;
  address: string;
  harnessKey: string;
  effectorKey?: string;
  custodianUid: string;
  sandboxUid: string;
};

export type KubeWorkspacesOptions = {
  /** The Instance's namespace. */
  namespace: string;
  client: KubeClient;
  /** The Orchestrator's signing key: each placement's key pair is derived from it (ADR-0058). */
  signingKey: Buffer;
  /** The watch. Default: one started on first use. */
  watch?: WorkspaceWatch;
  /** A Workspace closes: hears the UID of its object before the delete of it, to delete its script pods (ADR-0001). The
   * garbage collector deletes those that nobody hears of. */
  onDestroy?: (uid: string) => void;
  /** The `git.credentials` of the config that applies now (ADR-0051, ADR-0069): a per-run url must
   * match an entry. Read at each place. Default: none, so each per-run url is refused. */
  credentials?: () => readonly GitCredential[];
  /** The current Assembly's hash, for a run that names none. */
  currentAssembly?: () => string | undefined;
  /** How long after a write and after each renewal the Sandbox ends without a renewal (ADR-0001).
   * Default 30m. */
  shutdownAfterMs?: number;
  /** How often the Lease renews (ADR-0021). Default 5m. */
  leaseIntervalMs?: number;
  /** The budget of `provision`, from its call: the pair's start after both pods have a node.
   * Default 120s. */
  readyTimeoutMs?: number;
  /** How long a key read waits for the watch's first list before it rejects with `KeyUnknown`.
   * Default 4s. */
  keySyncMs?: number;
  /** How long an attach sends again a request that never reached the Harness. Default 90s. */
  attachWindowMs?: number;
  /** The Instance Harness's public key (ADR-0058), for the placement `instance`; absent, the seam
   * gives no key for it. */
  instanceHarnessKey?: string;
  /** Makes each TCP connection of the mutual TLS. Injectable for socket-free tests. */
  connect?: HarnessPinned["connect"];
  /** The `fetch` of the attach. Injectable for tests. Default: the mutual TLS of the placement. */
  harnessFetch?: typeof fetch;
  log?: (line: string) => void;
};

/** The port, with what the Orchestrator's other wires read from the status. */
export type KubeWorkspacesPort = SandboxPort & {
  /** The public key of a placement's Harness, from the status of its Workspace object (ADR-0058):
   * the seam of the listener for Harnesses and of each client of the Harness's wire. */
  harnessKeys: HarnessKeys;
  /** The Harness's wire of a placement: the placement's key pair and the Harness's key that the
   * status gives, read for each connection. */
  harnessPinned(name: string): HarnessPinned;
  /** The public key of a placement's Effector, from the status, once the pair was Ready. */
  effectorKey(name: string): string | undefined;
  /** The Custodian's address, from the status, once the pair was Ready. */
  custodianAddress(name: string): string | undefined;
  /** Whether the watch has listed the Workspace objects: before that, no address and no key is
   * known, and none is missing (ADR-0021). */
  known(): boolean;
  /** The Workspace object of a Sandbox: its UID and the Assembly that it names, or undefined when there is none. It waits
   * for the first list of the watch. A script pod names the object by its UID (ADR-0001). */
  workspaceObject(name: string): Promise<{ uid: string; assembly: string } | undefined>;
  /** Start the watch now: its first list is the restore reconcile (ADR-0012). */
  start(): void;
  /** Stop the watch, if it started. */
  stop(): void;
};

/** The URL of a Harness in a Custodian at an address (ADR-0058). */
export function harnessUrlOf(address: string): string {
  return `https://${address.includes(":") ? `[${address}]` : address}:${HARNESS_TLS_PORT}`;
}

/** The identity that a view shows, when it shows a whole one: both UIDs, the address, the key. The UID
 * of a Sandbox's pod that never started is not one: the operator can still replace that pod (ADR-0021). */
function identityIn(view: WorkspaceView): Identity | undefined {
  const c = view.custodian;
  const custodianUid = c.pod?.uid;
  const sandboxUid = view.sandbox.pod?.uid;
  if (c.address === undefined || c.harnessKey === undefined || custodianUid === undefined) return undefined;
  if (sandboxUid === undefined || !view.sandbox.started) return undefined;
  return {
    objectUid: view.uid,
    address: c.address,
    harnessKey: c.harnessKey,
    ...(c.effectorKey !== undefined ? { effectorKey: c.effectorKey } : {}),
    custodianUid,
    sandboxUid,
  };
}

/** What a status lacks of a whole identity (`identityIn`), for the words of a pair that is not trusted. */
function missingIn(view: WorkspaceView): string {
  const c = view.custodian;
  const pod = view.sandbox.pod;
  return [
    c.pod?.uid === undefined ? "the Custodian pod's UID" : [],
    c.address === undefined ? "the Custodian's address" : [],
    c.harnessKey === undefined ? "the Harness's key" : [],
    pod?.uid === undefined ? "the Sandbox pod's UID" : [],
    pod?.uid !== undefined && !view.sandbox.started
      ? `the operator's record that the Sandbox pod ${pod.name ?? view.name} started (sandbox.started, which an operator ` +
        "older than the Orchestrator does not write)"
      : [],
  ]
    .flat()
    .join(", ");
}

/** Why a view does not show the pinned identity, or undefined when it shows it. An Effector key that
 * the status did not hold at `Ready` may come later; one that it held may not change. */
function identityBreak(pinned: Identity, view: WorkspaceView): string | undefined {
  const c = view.custodian;
  if (c.pod?.uid !== pinned.custodianUid) return "the Custodian pod's UID";
  if (view.sandbox.pod?.uid !== pinned.sandboxUid) return "the Sandbox pod's UID";
  if (c.address !== pinned.address) return "the Custodian's address";
  if (c.harnessKey !== pinned.harnessKey) return "the Harness's key";
  if (pinned.effectorKey !== undefined && c.effectorKey !== pinned.effectorKey) return "the Effector's key";
  return undefined;
}

/** The loss that a status states (ADR-0021), or undefined. */
function lossIn(view: WorkspaceView): SandboxLoss | undefined {
  if (view.phase === "Lost") {
    const l = view.lost;
    const which = l?.pod ? `the ${l.pod} pod${l.name ? ` ${l.name}` : ""}: ` : "";
    return {
      reason: l?.reason ?? "Lost",
      message: `${which}${l?.message ?? view.message ?? "a pod of the pair is gone or ended"}`,
    };
  }
  return undefined;
}

/** The first fault of a pair whose Sandbox the operator replaced, for the words of a later fault of its
 * start (ADR-0021); empty for a pair with none. */
const firstFault = (view: WorkspaceView): string =>
  view.replaced === undefined ? "" : `; before it, ${view.replaced.message}`;

/** Why a pair that is not Ready will not become Ready (ADR-0063), or undefined. */
function faultIn(name: string, view: WorkspaceView): string | undefined {
  const pods: Array<[string, PodView | undefined]> = [
    ["Custodian", view.custodian.pod],
    ["Sandbox", view.sandbox.pod],
  ];
  for (const [which, pod] of pods) {
    for (const c of pod?.containers ?? []) {
      const root = rootRefusal(c);
      if (root !== undefined) {
        return `Workspace "${name}": the ${which} pod's container "${c.name}" cannot start: ${root} (ADR-0005, ADR-0037)`;
      }
      if (c.waiting?.reason !== undefined && TERMINAL_WAITING.has(c.waiting.reason)) {
        return `Workspace "${name}": the ${which} pod's container "${c.name}" cannot start: ${c.waiting.reason}${
          c.waiting.message ? `: ${c.waiting.message}` : ""
        } (ADR-0063)`;
      }
      if (!c.ready && c.restarts >= CRASH_LOOP_RESTARTS) return crashLoop(name, which, c);
    }
  }
  return undefined;
}

/** Why the kubelet will never start a container whose image would run as root, or undefined: the
 * Sandbox pod's containers carry `runAsNonRoot`, and a ref was never inspected, so the provision
 * learns it here, from the kubelet's words (ADR-0005, ADR-0037). */
function rootRefusal(c: ContainerView): string | undefined {
  if (c.waiting?.reason !== "CreateContainerConfigError") return undefined;
  const said = c.waiting.message ?? "";
  if (RUNS_AS_ROOT.test(said)) {
    return "its image runs as root: it states no USER, or USER root or 0; give it a numeric USER above 0, such as `USER 1000`";
  }
  if (USER_IS_A_NAME.test(said)) {
    return "its image's USER is a name, which the kubelet cannot prove non-root; give its number, such as `USER 1000`";
  }
  return undefined;
}

function crashLoop(name: string, which: string, c: ContainerView): string {
  const end = c.lastEnd;
  const how = end
    ? `${end.reason ?? "ended"}${end.exitCode !== undefined ? `, exit ${end.exitCode}` : ""}${end.message ? `: ${end.message}` : ""}`
    : "no end recorded";
  return `Workspace "${name}": the ${which} pod's container "${c.name}" restarted ${c.restarts} times before the pair was Ready (${how}) (ADR-0063)`;
}

/** Why the pair waits for a node (ADR-0064), or undefined. The operator's words while no node has the
 * Proofs, before it makes the Sandbox (ADR-0089), a quota's refusal of a pod create, or the scheduler's
 * words for a pod with no node. */
export function placingWaitIn(view: WorkspaceView): PlacingWait | undefined {
  if (view.unproven !== undefined) return { on: "node", message: view.unproven };
  if (view.custodian.refusal !== undefined) return { on: "quota", message: view.custodian.refusal };
  const ready = view.sandbox.ready;
  if (ready?.status === "False" && ready.reason === "ReconcilerError" && /exceeded quota/i.test(ready.message ?? "")) {
    return { on: "quota", message: ready.message! };
  }
  for (const pod of [view.custodian.pod, view.sandbox.pod]) {
    const s = pod?.scheduled;
    if (s?.status === "False") return { on: "node", message: s.message ?? s.reason ?? "no reason given" };
  }
  return undefined;
}

/** The rungs of this process's attach ladders that waited to dial again (ADR-0087). */
let attachRetries = 0;

/** How many times an attach of this process waited to dial its Sandbox's Harness again
 * (ADR-0087). A count of the process, which the metrics read at each scrape. */
export function attachDialRetries(): number {
  return attachRetries;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** A run id that can be a label selector's value: no selector can be written into it. */
const RUN_LABEL = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;

export function kubeWorkspaces(opts: KubeWorkspacesOptions): KubeWorkspacesPort {
  const ns = opts.namespace;
  const kube = opts.client;
  const log = opts.log ?? ((line: string) => console.warn(line));
  const shutdownAfterMs = opts.shutdownAfterMs ?? 30 * 60_000;
  const leaseIntervalMs = opts.leaseIntervalMs ?? 5 * 60_000;
  const readyTimeoutMs = opts.readyTimeoutMs ?? 120_000;
  const attachWindowMs = opts.attachWindowMs ?? ATTACH_WINDOW_MS;
  const keySyncMs = opts.keySyncMs ?? KEY_SYNC_MS;
  const shutdownTime = (): string => new Date(Date.now() + shutdownAfterMs).toISOString();
  let watch: WorkspaceWatch | undefined = opts.watch;
  const workspaces = () => (watch ??= watchWorkspaces(kube, { namespace: ns, log }));

  /** The identity pinned for each name: the first whole one that its status showed (ADR-0058). */
  const pinned = new Map<string, Identity>();
  /** The memory limit of each Workspace whose Machine states one, from its place (ADR-0060): the
   * notice of a kernel kill names it (ADR-0061, layer 5). The status holds no Size, and the Size
   * from the Instance's default is in the converged ConfigMap, which the Orchestrator does not read.
   * So a Workspace with the default Size, or one that this process did not place, has none here. */
  const memoryLimits = new Map<string, string>();
  /** The pinned identity of the object that the view is of: a pin of an object of the same name that
   * is gone is dropped, because a new object is a new pair. */
  const pinOf = (name: string, view: WorkspaceView | undefined): Identity | undefined => {
    const known = pinned.get(name);
    if (known === undefined) return undefined;
    if (view === undefined || known.objectUid !== view.uid) {
      pinned.delete(name);
      return undefined;
    }
    return known;
  };

  /** The identity of a name that the Orchestrator may trust now, or undefined. It pins the first
   * whole identity of a status that is not Lost or Refused, in any other phase: the operator writes
   * the keys and the UIDs of pods that started one time, so a `Pending` after `Ready` (a pod of the
   * pair that is not Ready now) shows the same identity, also to a restarted Orchestrator. After the
   * pin, a view that differs gives none. Only `Ready` means serving: `provision` waits for it. */
  const trusted = (name: string, view: WorkspaceView | undefined): Identity | undefined => {
    const known = pinOf(name, view);
    if (view === undefined || view.phase === "Lost" || view.phase === "Refused") return undefined;
    if (known !== undefined) {
      if (identityBreak(known, view) !== undefined) return undefined;
      // An Effector key that the first Ready did not hold is pinned when it comes.
      if (known.effectorKey === undefined && view.custodian.effectorKey !== undefined) {
        known.effectorKey = view.custodian.effectorKey;
      }
      return known;
    }
    const seen = identityIn(view);
    if (seen !== undefined) pinned.set(name, { ...seen });
    return seen;
  };

  /** A view whose identity broke from the pinned one, as a loss (ADR-0021, ADR-0058). */
  const breakIn = (name: string, view: WorkspaceView): SandboxLoss | undefined => {
    const known = pinOf(name, view);
    const what = known === undefined ? undefined : identityBreak(known, view);
    return what === undefined
      ? undefined
      : {
          reason: "IdentityChanged",
          message:
            `the status of the Workspace object "${name}" changed ${what} after the pair was Ready. A pod of a pair ` +
            "that started is not made again and a key of a pair does not change, so the Orchestrator trusts the pair no more (ADR-0021, ADR-0058)",
        };
  };

  /** The last UID that each name's status showed: its Sandbox pod's, or its object's when it showed
   * no pod. A loss's Incident is keyed by it (ADR-0087), also when the object is gone. */
  const lastUids = new Map<string, string>();
  const continuityOf = (name: string, view: WorkspaceView | undefined): Continuity => {
    if (view === undefined) {
      pinned.delete(name);
      const uid = lastUids.get(name);
      return { present: false, ...(uid !== undefined ? { uid } : {}) };
    }
    const seenUid = view.sandbox.pod?.uid ?? view.uid;
    if (seenUid !== undefined) lastUids.set(name, seenUid);
    const uid = seenUid !== undefined ? { uid: seenUid } : {};
    const lost = lossIn(view) ?? breakIn(name, view);
    if (lost) return { present: true, lost, ...uid };
    if (view.phase === "Refused") {
      return {
        present: true,
        lost: { reason: "Refused", message: view.message ?? "the operator refused the object" },
        ...uid,
      };
    }
    return { present: true, ...uid };
  };

  /** A wait on the watch: `judge` answers a result, throws a named failure, or answers undefined to
   * keep waiting. `deadline`, when given, ends it with `expire`. `signal` ends it early. */
  const waitFor = <T>(
    name: string,
    judge: (view: WorkspaceView | undefined) => T | undefined,
    bound?: { at: number; expire: (last: WorkspaceView | undefined) => Error },
    signal?: AbortSignal,
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let settled = false;
      let last: WorkspaceView | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(signal!.reason));
      const unsubscribe = workspaces().subscribe(name, (view) => {
        last = view;
        try {
          const out = judge(view);
          if (out !== undefined) finish(() => resolve(out));
        } catch (err) {
          finish(() => reject(err));
        }
      });
      if (bound) timer = setTimeout(() => finish(() => reject(bound.expire(last))), Math.max(0, bound.at - Date.now()));
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });

  /** A Workspace that is Lost, Refused or gone fails a wait at once and by name (ADR-0021). */
  const judgeEnd = (name: string, view: WorkspaceView | undefined, seen: boolean, doing: string): void => {
    if (view === undefined) {
      if (seen) throw new Error(`the Workspace object "${name}" was deleted while it ${doing} (ADR-0021)`);
      return;
    }
    if (view.phase === "Refused") {
      throw new Error(
        `the operator refused the Workspace object "${name}": ${view.message ?? "no reason given"} (ADR-0001)${firstFault(view)}`,
      );
    }
    const lost = lossIn(view) ?? breakIn(name, view);
    if (lost) {
      throw new Error(
        `the Workspace "${name}" is Lost while it ${doing}: ${lost.reason}: ${lost.message} — a pod of a pair that ` +
          `started is not made again (ADR-0021)${firstFault(view)}`,
      );
    }
  };

  /** The Harness's wire of a placement (ADR-0058): its derived key pair, and the key that the status
   * gives, read for each connection. No key is a key refusal: a fault, not a retry. A key that is not
   * known yet (`KeyUnknown`) is an error before the connection, which the wire sends again. */
  const harnessPinned = (name: string): HarnessPinned => ({
    own: placementKey(opts.signingKey, name),
    harnessKey: async () => (await harnessKeys(name)) ?? "",
    ...(opts.connect ? { connect: opts.connect } : {}),
  });

  const harnessKeys: HarnessKeys = async (placement) => {
    if (placement === INSTANCE_PLACEMENT) return opts.instanceHarnessKey;
    const w = workspaces();
    // Bounded: a key read waits for the first list at most KEY_SYNC_MS. With no list yet, the key is
    // not known: that is not "no key", which is a refusal (ADR-0021, ADR-0058).
    if (!w.isSynced) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([w.synced(), new Promise<void>((resolve) => (timer = setTimeout(resolve, keySyncMs)))]);
      clearTimeout(timer);
    }
    if (!w.isSynced) throw new KeyUnknown(placement);
    return trusted(placement, w.get(placement))?.harnessKey;
  };

  /** The per-run urls, checked against `git.credentials` (ADR-0051): one that matches no entry is
   * refused before anything is written. The operator and the cache refuse it again. */
  const perRunRepos = (name: string, repos: ReadonlyArray<{ slot: string; url: string; perRun: boolean }>) => {
    const credentials = opts.credentials?.() ?? [];
    const out: Array<{ slot: string; url: string }> = [];
    for (const repo of repos) {
      if (!repo.perRun) continue;
      const { identity } = repoIdentity(repo.url);
      if (!matchCredential(identity, credentials)) {
        const entries = credentials.map((c) => c.match).join(", ") || "none";
        throw new Error(
          `Sandbox "${name}" refuses the per-run repo ${repo.url} for slot "${repo.slot}": no git.credentials ` +
            `entry matches "${identity}" (entries: ${entries}). A per-run url can spend the cluster's credential ` +
            "against any host, so jr2.config.ts must admit it by prefix (ADR-0051).",
        );
      }
      out.push({ slot: repo.slot, url: repo.url });
    }
    return out;
  };

  /** The Harness's `POST /attach` (ADR-0063) on the mutual TLS of the placement, sent again while it
   * never reached the Harness. A 202 is the Harness's word that the attach still runs. */
  const postAttach = async (
    name: string,
    endpoint: string,
    body: AttachRequest,
    pinnedWire: HarnessPinned,
    signal?: AbortSignal,
  ): Promise<AttachResponse> => {
    const wire = harnessTransport(
      endpoint,
      { pinned: pinnedWire, ...(opts.harnessFetch ? { fetch: opts.harnessFetch } : {}) },
      globalThis.fetch,
    );
    const url = new URL("/attach", wire.baseUrl).toString();
    const startedMono = performance.now();
    let until = Date.now() + attachWindowMs;
    let reached = false;
    let backoff = 250;
    let attempts = 0;
    let lastCode = "?";
    for (;;) {
      attempts += 1;
      let res: Response;
      try {
        res = await wire.fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        if (isKeyRefusal(err)) {
          throw new Error(`Sandbox "${name}": the attach was refused on its key: ${transportDetail(err)} (ADR-0058)`, {
            cause: err,
          });
        }
        lastCode = transportCode(err);
        if (Date.now() >= until) {
          throw new Error(
            reached
              ? `Sandbox "${name}": the attach lost its Harness at ${endpoint}: ${transportDetail(err)}`
              : neverDelivered(err)
                ? `Sandbox "${name}": the attach never reached its Harness at ${endpoint}: ${transportDetail(err)}`
                : `Sandbox "${name}": the attach got no answer from its Harness at ${endpoint}: ${transportDetail(err)}`,
          );
        }
        attachRetries++;
        await sleep(backoff, signal);
        backoff = Math.min(backoff * 2, 5_000);
        continue;
      }
      if (!reached && attempts > 1) {
        log(routabilityLine("attach", url, attempts, Math.round(performance.now() - startedMono), lastCode));
      }
      reached = true;
      until = Date.now() + attachWindowMs;
      backoff = 250;
      let text: string;
      try {
        text = await res.text();
      } catch (err) {
        if (signal?.aborted) throw err;
        throw new Error(
          `Sandbox "${name}": the attach reached its Harness at ${endpoint} and its answer broke off: ${transportDetail(err)}`,
        );
      }
      if (text.length > MAX_ATTACH_ANSWER) throw new Error(`Sandbox "${name}": the attach's answer is too long`);
      if (res.status === 202) continue;
      if (res.ok) {
        const answer = attachAnswer(text);
        if (answer === undefined) throw new Error(`Sandbox "${name}": the attach's answer is not an AttachResponse`);
        return answer;
      }
      let error = statusText(text) ?? "";
      try {
        error = statusText((JSON.parse(text) as AttachError).error) ?? error;
      } catch {
        // not an AttachError: the raw body is the most there is
      }
      throw new Error(`Sandbox "${name}": the attach failed (${res.status}): ${error}`);
    }
  };

  /** A write, and only that (ADR-0021): the object's `shutdownTime`, which the operator copies to the
   * Sandbox CR, and the hold mark, written again so that a restored run's Lease marks it. */
  const renew = async (name: string): Promise<void> => {
    await kube.patch(WORKSPACES, ns, name, {
      metadata: { annotations: { [ANNOTATION_HOLD]: HOLD_HELD } },
      spec: { shutdownTime: shutdownTime() },
    });
  };

  return {
    start: () => void workspaces(),
    stop: () => watch?.stop(),
    harnessKeys,
    harnessPinned,
    effectorKey: (name) => trusted(name, workspaces().get(name))?.effectorKey,
    custodianAddress: (name) => trusted(name, workspaces().get(name))?.address,
    known: () => workspaces().isSynced,
    leaseIntervalMs,

    async place(req, { onWait, signal }) {
      // The fence first: a refused url costs no write (ADR-0051).
      const repos = perRunRepos(req.name, req.repos);
      const assembly = req.assembly ?? opts.currentAssembly?.();
      if (assembly === undefined) {
        throw new Error(
          `Sandbox "${req.name}" cannot be provisioned: its run names no Assembly, and the operator reads the ` +
            "facts of a Workspace from the converged ConfigMap of its Assembly (ADR-0001, ADR-0069)",
        );
      }
      const own = placementKey(opts.signingKey, req.name);
      const body = workspaceObject({
        name: req.name,
        namespace: ns,
        assembly,
        workspace: assemblyWorkspaceId({ workflow: req.workflow, route: req.route }),
        run: req.runId,
        path: req.path,
        repos,
        shutdownTime: shutdownTime(),
        publicKey: own.publicKey,
        value: workspaceValue(),
      });
      // The Size that the Machine states, for the notice of a kernel kill (ADR-0061). A restore
      // places again, so a restarted Orchestrator knows it too.
      const memory = req.resources?.limits?.memory;
      if (memory !== undefined) memoryLimits.set(req.name, String(memory));
      else memoryLimits.delete(req.name);
      // The watch first (on first use), so that no event falls between the write and the wait.
      workspaces();
      if (signal?.aborted) throw signal.reason;
      try {
        await kube.create(WORKSPACES, ns, body);
      } catch (err) {
        if (!isAlreadyExists(err)) throw noOperator(req.name, err);
        // A restore runs the place again: the object of this run and this path is this Workspace's.
        // The value and the key stay the object's; the Lease is renewed.
        const there = workspaceView(await kube.get(WORKSPACES, ns, req.name));
        if (there === undefined) throw new Error(`the Workspace object "${req.name}" went while it was placed again`);
        if (there.deleting) {
          throw new Error(
            `the Workspace object "${req.name}" is being deleted: a Workspace that takes its name waits for it (ADR-0021)`,
          );
        }
        if (there.spec.run !== req.runId || there.spec.path !== req.path) {
          throw new Error(`the Workspace object "${req.name}" is of another run or path, and is not this Workspace's`);
        }
        // The object states this Workspace's facts and no other's (ADR-0001): its Assembly, its id in
        // the Assembly (which picks the image, the Size, the Secrets, the Egress and Docker access
        // from the converged ConfigMap) and its per-run urls are each the ones this place writes. Any
        // writer with create on the kind can make an object of this name first; its public key is
        // no secret, so the key alone proves nothing.
        const differs = specDiffers(there.spec, body.spec, repos);
        if (differs !== undefined) {
          throw new Error(
            `the Workspace object "${req.name}" names another ${differs} than this Workspace's, and is not this ` +
              "Workspace's: the operator would make its pair from another Workspace's facts (ADR-0001)",
          );
        }
        if (there.spec.publicKey !== own.publicKey) {
          throw new Error(
            `the Workspace object "${req.name}" names another public key than this Orchestrator's for the placement: ` +
              "its Custodian would refuse this Orchestrator (ADR-0058)",
          );
        }
        await renew(req.name);
      }
      let seen = false;
      let said: PlacingWait | undefined;
      await waitFor<true>(
        req.name,
        (view) => {
          judgeEnd(req.name, view, seen, "waited for a node");
          if (view === undefined) return undefined;
          seen = true;
          if (view.phase === "Ready" || view.sandbox.pod?.scheduled?.status === "True") return true;
          const fault = faultIn(req.name, view);
          if (fault) throw new Error(fault);
          const wait = placingWaitIn(view);
          if (wait && (wait.on !== said?.on || wait.message !== said.message)) {
            said = wait;
            onWait(wait);
          }
          return undefined;
        },
        undefined,
        signal,
      );
    },

    async provision(name, listener) {
      // `null` before the first view: a restore can hold a wait that the operator took back meanwhile.
      let said: string | null | undefined = null;
      let told = false;
      // The budget starts now: each pod has a node (ADR-0064). It covers a replacement of the Sandbox
      // too: the operator waits half of it for the first pod (SandboxStartBound, ADR-0021).
      return waitFor(
        name,
        (view) => {
          // First, so that the run has the Incident also when this view ends the provision (ADR-0087).
          if (view?.replaced !== undefined && !told) {
            told = true;
            listener?.onReplaced(view.replaced);
          }
          judgeEnd(name, view, true, "provisioned");
          if (view === undefined) return undefined;
          if (view.replaced === undefined && said !== undefined) {
            said = undefined;
            listener?.onWait(undefined);
          }
          if (view.phase !== "Ready") {
            const fault = faultIn(name, view);
            if (fault) throw new Error(fault + firstFault(view));
            if (view.replaced !== undefined && view.message !== undefined && view.message !== said) {
              said = view.message;
              listener?.onWait({ on: "replacement", message: said });
            }
            return undefined;
          }
          // Only `Ready` with both UIDs, an address and a key means serving (ADR-0001, ADR-0021).
          const id = trusted(name, view);
          return id === undefined ? undefined : { endpoint: harnessUrlOf(id.address) };
        },
        {
          at: Date.now() + readyTimeoutMs,
          expire: (last) =>
            new Error(
              `the Workspace "${name}" was not Ready within ${Math.round(readyTimeoutMs / 1000)}s: ` +
                (last === undefined
                  ? "the watch holds no object of that name"
                  : last.phase === "Ready"
                    ? `its status says Ready, but holds no whole identity: it lacks ${missingIn(last)}${firstFault(last)}`
                    : `phase ${last.phase ?? "unset"}${last.message ? `: ${last.message}` : ""}`) +
                " (ADR-0063)",
            ),
        },
      );
    },

    async attach(req, attachOpts) {
      const view = workspaces().get(req.name) ?? workspaceView(await kube.get(WORKSPACES, ns, req.name));
      const id = trusted(req.name, view);
      if (id === undefined) {
        const lacks = view === undefined ? "" : missingIn(view);
        throw new Error(
          `Sandbox "${req.name}" has no Ready pair to attach through — ${lacks ? `its status lacks ${lacks} (ADR-0021)` : "is it gone?"}`,
        );
      }
      if (req.repos.length === 0) {
        throw new Error(
          "the attach names no Repo Slot — nothing to attach (a Workspace with no Repo Slot skips the attach, ADR-0051)",
        );
      }
      const body: AttachRequest = {
        slots: req.repos.map((r) => ({ slot: r.slot, url: r.url, ...(r.ref !== undefined ? { ref: r.ref } : {}) })),
      };
      const out = await postAttach(
        req.name,
        harnessUrlOf(id.address),
        body,
        attachOpts?.harness ?? harnessPinned(req.name),
        attachOpts?.signal,
      );
      return { repos: out.repos, bases: out.bases, ...(out.stale ? { stale: out.stale } : {}) };
    },

    renew,

    async releaseHold(name) {
      await kube.patch(WORKSPACES, ns, name, { metadata: { annotations: { [ANNOTATION_HOLD]: HOLD_RELEASED } } });
    },

    async releaseRun(runId) {
      // The run id goes into a label selector: one that is not a label value could write a selector.
      if (!RUN_LABEL.test(runId)) throw new Error(`the run id ${JSON.stringify(runId)} is not a label value`);
      const list = await kube.list(WORKSPACES, ns, { labelSelector: `${LABEL_SANDBOX_RUN}=${runId}` });
      await Promise.all(
        list.items.flatMap((item) => {
          const name = item.metadata?.name;
          return name
            ? [kube.patch(WORKSPACES, ns, name, { metadata: { annotations: { [ANNOTATION_HOLD]: HOLD_RELEASED } } })]
            : [];
        }),
      );
    },

    async runSandboxes(runId) {
      // The run id goes into a label selector: one that is not a label value could write a selector.
      if (!RUN_LABEL.test(runId)) throw new Error(`the run id ${JSON.stringify(runId)} is not a label value`);
      const list = await kube.list(WORKSPACES, ns, { labelSelector: `${LABEL_SANDBOX_RUN}=${runId}` });
      return list.items.flatMap((item) => (item.metadata?.name ? [item.metadata.name] : []));
    },

    continuity(name, listener) {
      return workspaces().subscribe(name, (view) => listener(continuityOf(name, view)));
    },

    harnessRestarts(name, listener) {
      // The `harness` container of the Custodian pod (ADR-0021): its restarts and its last end. And
      // the last end of the Sandbox's `sandbox` container: a kernel kill there leaves the Harness
      // alive, and only this end tells of it (ADR-0061, layer 5).
      return workspaces().subscribe(name, (view) => {
        if (view === undefined) return;
        const harness = containerOf(view.custodian.pod, HARNESS_CONTAINER);
        const seen: HarnessRestarts = { restartCount: harness?.restarts ?? 0 };
        if (view.custodian.pod?.uid !== undefined) seen.custodianUid = view.custodian.pod.uid;
        if (view.sandbox.pod?.uid !== undefined) seen.sandboxUid = view.sandbox.pod.uid;
        const end = endOf(harness?.lastEnd);
        if (end !== undefined) seen.lastTerminated = end;
        const sandboxEnd = endOf(containerOf(view.sandbox.pod, SANDBOX_CONTAINER)?.lastEnd);
        if (sandboxEnd !== undefined) seen.sandboxLastTerminated = sandboxEnd;
        listener(seen);
      });
    },

    async memoryFault(name, since) {
      // A kernel kill of the Sandbox's container (ADR-0061, layer 5): the last end `OOMKilled` of the
      // `sandbox` container. The Harness is not in the Sandbox, so no such kill ends a conversation.
      const judge = (view: WorkspaceView | undefined): MemoryKill | undefined => {
        const end = containerOf(view?.sandbox.pod, SANDBOX_CONTAINER)?.lastEnd;
        if (end?.reason !== OOM_KILLED || end.finishedAt === undefined) return undefined;
        if (Date.parse(end.finishedAt) < since.getTime() - MEMORY_FAULT_SKEW_MS) return undefined;
        const limit = memoryLimits.get(name);
        return {
          reason:
            `memory limit (${OOM_KILLED}${limit !== undefined ? `, limit ${limit}` : ""}): the Workspace's ` +
            "processes passed the memory limit of the Sandbox's container, and the kernel killed the container. " +
            "Use fewer workers, or give the Workspace a larger Size (ADR-0060, ADR-0061).",
          at: end.finishedAt,
          ...(limit !== undefined ? { limit } : {}),
        };
      };
      const w = workspaces();
      if (!w.isSynced || w.get(name) === undefined) return undefined;
      const now = judge(w.get(name));
      if (now !== undefined) return now;
      return waitFor<MemoryKill>(name, judge, {
        at: Date.now() + MEMORY_FAULT_GRACE_MS,
        expire: () => new Error("no memory kill"),
      }).catch(() => undefined);
    },

    async lossVerdict(name, withinMs) {
      const w = workspaces();
      if (!w.isSynced || w.get(name) === undefined) return undefined;
      const judge = (view: WorkspaceView | undefined): SandboxLoss | undefined => {
        const seen = continuityOf(name, view);
        // Gone is the lease's loss too: `workspace.lost` with the reason `Deleted`.
        return seen.present
          ? seen.lost
          : { reason: "Deleted", message: `the Workspace object "${name}" is gone (ADR-0021)` };
      };
      const now = judge(w.get(name));
      if (now !== undefined) return now;
      return waitFor<SandboxLoss>(name, judge, {
        at: Date.now() + withinMs,
        expire: () => new Error("no verdict"),
      }).catch(() => undefined);
    },

    async finalRead(name, { signal }) {
      // Only a pair whose identity is pinned, and not Lost: a Lost Sandbox has no last report.
      const w = workspaces();
      if (!w.isSynced) return {};
      const view = w.get(name);
      const id = trusted(name, view);
      if (id === undefined) return {};
      const client = createHarnessClient({
        baseUrl: harnessUrlOf(id.address),
        pinned: harnessPinned(name),
        ...(opts.harnessFetch ? { fetch: opts.harnessFetch } : {}),
        log,
      });
      // The two reads at once, each ended by the caller's signal.
      const [report, kills] = await Promise.all([
        client.report({ signal }).catch(() => undefined),
        client.memoryKills({ signal }).catch(() => undefined),
      ]);
      return { sandboxUid: id.sandboxUid, ...(report ? { report } : {}), ...(kills ? { kills } : {}) };
    },

    async workspaceObject(name) {
      await workspaces().synced();
      const view = workspaces().get(name);
      const { assembly } = view?.spec ?? {};
      return view?.uid === undefined || view.deleting || assembly === undefined
        ? undefined
        : { uid: view.uid, assembly };
    },

    async destroy(name) {
      const uid = watch?.get(name)?.uid;
      if (uid !== undefined) opts.onDestroy?.(uid);
      pinned.delete(name);
      memoryLimits.delete(name);
      lastUids.delete(name);
      // The operator's finalizer holds the object until its pods are gone, so that a Workspace that
      // takes the name again never finds the old pods on their way out (ADR-0021). Never a foreground
      // delete: with one, the garbage collector deletes the pair's NetworkPolicies before its pods, so
      // the Harness never hears that the guest agent's connection ended (ADR-0084).
      const gone = !(await kube.delete(WORKSPACES, ns, name));
      if (gone) return;
      const until = Date.now() + DESTROY_WAIT_MS;
      while (Date.now() < until) {
        try {
          if ((await kube.get(WORKSPACES, ns, name)) === undefined) return;
        } catch (err) {
          if (isNotFound(err)) return;
        }
        await sleep(500);
      }
    },
  };
}

/** A container's last end, as the port's listeners hear it, or undefined. */
function endOf(end: { reason?: string; exitCode?: number; finishedAt?: string } | undefined): ContainerEnd | undefined {
  if (end === undefined) return undefined;
  return {
    ...(end.reason !== undefined ? { reason: end.reason } : {}),
    ...(end.exitCode !== undefined ? { exitCode: end.exitCode } : {}),
    ...(end.finishedAt !== undefined ? { finishedAt: end.finishedAt } : {}),
  };
}

/** Which field of an object's spec is not the one that `place` writes, or undefined. The per-run
 * urls are compared by slot. */
function specDiffers(
  there: WorkspaceView["spec"],
  want: Record<string, unknown>,
  repos: ReadonlyArray<{ slot: string; url: string }>,
): string | undefined {
  if (there.assembly !== want["assembly"]) return "Assembly";
  if (there.workspace !== want["workspace"]) return "Workspace id";
  const theirs = there.repos;
  if (theirs === undefined || theirs.length !== repos.length) return "set of per-run repos";
  for (const r of repos) {
    if (theirs.find((t) => t.slot === r.slot)?.url !== r.url) return "set of per-run repos";
  }
  return undefined;
}

/** The answer of an attach, by its shape, or undefined. */
function attachAnswer(text: string): AttachResponse | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const { repos, bases, stale } = raw as { repos?: unknown; bases?: unknown; stale?: unknown };
  const strings = (v: unknown): Record<string, string> | undefined => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, s] of Object.entries(v)) {
      if (typeof s !== "string") return undefined;
      out[k] = s;
    }
    return out;
  };
  const r = strings(repos);
  const b = bases === undefined ? {} : strings(bases);
  if (r === undefined || b === undefined) return undefined;
  // The warnings are the Sandbox's word (git's error, through the Harness): a slot of the answer's
  // own, each cut to ADR-0053's 1 KiB with no control character, since the Orchestrator logs them.
  const s = stale === undefined ? {} : strings(stale);
  if (s === undefined) return undefined;
  const warned = Object.entries(s)
    .filter(([slot]) => Object.hasOwn(r, slot))
    // eslint-disable-next-line no-control-regex
    .map(([slot, text]) => [slot, text.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 1024)] as const);
  return { repos: r, bases: b, ...(warned.length > 0 ? { stale: Object.fromEntries(warned) } : {}) };
}

/** A refusal of the create that names the fix: a cluster with no Workspace kind has no operator. */
function noOperator(name: string, err: unknown): Error {
  const status = (err as { status?: number }).status;
  if (status === 404) {
    return new Error(
      `the Workspace object "${name}" cannot be written: this cluster serves no Workspace kind (jr2.dev/v1alpha1). ` +
        "`jr2 up` installs the operator: run it (ADR-0001)",
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}
