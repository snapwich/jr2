// The Workspace object (ADR-0001): what the Orchestrator writes to ask for one Sandbox and its
// Custodian, and what it reads back from the status that the operator writes.
//
// The spec states only what differs from run to run: the Assembly's hash and the Workspace's id in
// it, the run and the Workspace's path, the url of each Repo Slot that the run's input binds, the
// Lease's `shutdownTime`, the placement's public key and a random value. The facts of the Machine
// (images, Size, Secrets, Egress) are in the converged ConfigMap, which the operator reads by the
// two ids. So nothing here names an image, a Secret, a Size or a host.
//
// The status is data that the Orchestrator did not write. The operator writes it, but the
// Orchestrator runs the Assembly's code, and a writer of the status could be hostile. So each field
// is read by its shape: a field of the wrong type is absent, each text is cut to a bound and has no
// control character but a newline and a tab, a list is cut to its bound, and nothing here throws.
// `packages/operator/api/jr2/v1alpha1/workspace_types.go` is the contract.

import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { workspaceHeldPod, type PlacementRoute } from "../config/held-secrets.ts";
import { parseRawKey } from "@jr2/agent-protocol/key-cert";
import { JR2_API_VERSION, type KubeObject } from "./kube-client.ts";
import {
  ANNOTATION_HOLD,
  HOLD_HELD,
  LABEL_SANDBOX_RUN,
  LABEL_SANDBOX_WORKSPACE,
  workspaceLabel,
} from "../config/names.ts";

/** The kind's name. */
export const WORKSPACE_KIND = "Workspace";

/** The bound of each message that the status carries: the operator's own bound (ADR-0063). */
export const MAX_STATUS_TEXT = 4096;
/** The bound of a name, a UID or a node in the status: a Kubernetes name is at most 253. */
const MAX_NAME = 253;
/** The most containers that the status holds for one pod (the CRD's `MaxItems`). */
export const MAX_CONTAINERS = 16;

/** The phase that the operator writes (ADR-0001, ADR-0063). */
export type WorkspacePhase = "Pending" | "Ready" | "Lost" | "Refused";
const PHASES: ReadonlySet<string> = new Set(["Pending", "Ready", "Lost", "Refused"]);

/** One condition, as the status copies it. */
export type ConditionView = { status: "True" | "False" | "Unknown"; reason?: string; message?: string };

/** One container's state, as the status copies it (ADR-0063). */
export type ContainerView = {
  name: string;
  init: boolean;
  ready: boolean;
  restarts: number;
  waiting?: { reason?: string; message?: string };
  lastEnd?: { reason?: string; exitCode?: number; message?: string; finishedAt?: string };
};

/** One pod of the pair, as the status copies it. */
export type PodView = {
  name?: string;
  uid?: string;
  node?: string;
  ready: boolean;
  scheduled?: ConditionView;
  readyToStartContainers?: ConditionView;
  containers: ContainerView[];
};

/** A Workspace object, read by its shape. */
export type WorkspaceView = {
  name: string;
  uid?: string;
  /** The object has a `deletionTimestamp`: its delete waits for its pods. */
  deleting: boolean;
  /** The Lease's hold mark (ADR-0021). */
  hold?: string;
  spec: {
    run?: string;
    path?: string;
    assembly?: string;
    workspace?: string;
    publicKey?: string;
    value?: string;
    /** The per-run urls, by Repo Slot: `[]` when the object names none, absent when the field is not
     * a list of the shape that the Orchestrator writes (more than 32, a slot two times, or a field
     * of the wrong type or length). */
    repos?: ReadonlyArray<{ slot: string; url: string }>;
  };
  phase?: WorkspacePhase;
  message?: string;
  /** Why the operator makes no Sandbox yet: no node has the Proofs that it needs (ADR-0089). */
  unproven?: string;
  custodian: {
    pod?: PodView;
    /** The Service's cluster IP, when it is an IP address. */
    address?: string;
    /** The Harness's public key, when it is 32 raw bytes in base64 (ADR-0058). */
    harnessKey?: string;
    /** The Effector's public key, when it is 32 raw bytes in base64. */
    effectorKey?: string;
    /** The API server's refusal of the Custodian pod: a quota's words (ADR-0064). */
    refusal?: string;
  };
  sandbox: {
    name?: string;
    /** The container runtime made the pod's sandbox: the operator never replaces this pod, so its UID
     * is the pair's (ADR-0021). */
    started: boolean;
    ready?: ConditionView;
    pod?: PodView;
  };
  /** The operator makes the Sandbox again one time, because its first pod never started (ADR-0021):
   * that pod's UID, when the operator judged it, and its words for that fault. */
  replaced?: { uid?: string; at?: string; message: string };
  lost?: { pod?: string; name?: string; reason: string; message?: string };
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A text of the status, safe to print: a string, else absent; valid UTF-16; each control character
 * but a newline and a tab replaced by U+FFFD, so that no escape sequence reaches a terminal of
 * `jr2 status` or a feed; cut to `max`.
 */
export function statusText(v: unknown, max = MAX_STATUS_TEXT): string | undefined {
  if (typeof v !== "string") return undefined;
  // Cut first, with room: a huge string costs no more than its bound.
  const s = v.length > max ? v.slice(0, max) : v;
  return (
    s
      // A lone surrogate (the cut can split a pair, or the writer sent one) is no character.
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "�")
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "�")
  );
}

const nameText = (v: unknown): string | undefined => {
  const s = statusText(v, MAX_NAME);
  return s === undefined || s.length === 0 ? undefined : s;
};

const int = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined;

function conditionView(v: unknown): ConditionView | undefined {
  if (!isRecord(v)) return undefined;
  const status = v["status"];
  if (status !== "True" && status !== "False" && status !== "Unknown") return undefined;
  const reason = statusText(v["reason"], MAX_NAME);
  const message = statusText(v["message"]);
  return { status, ...(reason ? { reason } : {}), ...(message ? { message } : {}) };
}

function containerView(v: unknown): ContainerView | undefined {
  if (!isRecord(v)) return undefined;
  const name = nameText(v["name"]);
  if (name === undefined) return undefined;
  const out: ContainerView = {
    name,
    init: v["init"] === true,
    ready: v["ready"] === true,
    restarts: int(v["restarts"], 0, 2 ** 31 - 1) ?? 0,
  };
  const waiting = v["waiting"];
  if (isRecord(waiting)) {
    const reason = statusText(waiting["reason"], MAX_NAME);
    const message = statusText(waiting["message"]);
    out.waiting = { ...(reason ? { reason } : {}), ...(message ? { message } : {}) };
  }
  const end = v["lastEnd"];
  if (isRecord(end)) {
    const reason = statusText(end["reason"], MAX_NAME);
    const exitCode = int(end["exitCode"], -(2 ** 31), 2 ** 31 - 1);
    const message = statusText(end["message"]);
    const at = statusText(end["finishedAt"], 64);
    const finishedAt = at !== undefined && !Number.isNaN(Date.parse(at)) ? at : undefined;
    out.lastEnd = {
      ...(reason ? { reason } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(message ? { message } : {}),
      ...(finishedAt ? { finishedAt } : {}),
    };
  }
  return out;
}

/** One pod of the status, read by its shape (a Command object's status has the same pod, ADR-0068). */
export function podView(v: unknown): PodView | undefined {
  if (!isRecord(v)) return undefined;
  const name = nameText(v["name"]);
  const uid = nameText(v["uid"]);
  const node = nameText(v["node"]);
  const scheduled = conditionView(v["scheduled"]);
  const readyToStartContainers = conditionView(v["readyToStartContainers"]);
  const list = Array.isArray(v["containers"]) ? (v["containers"] as unknown[]).slice(0, MAX_CONTAINERS) : [];
  const containers: ContainerView[] = [];
  for (const item of list) {
    const c = containerView(item);
    // A name that is there two times is the first one's: no writer chooses which a reader takes.
    if (c !== undefined && !containers.some((k) => k.name === c.name && k.init === c.init)) containers.push(c);
  }
  return {
    ...(name ? { name } : {}),
    ...(uid ? { uid } : {}),
    ...(node ? { node } : {}),
    ready: v["ready"] === true,
    ...(scheduled ? { scheduled } : {}),
    ...(readyToStartContainers ? { readyToStartContainers } : {}),
    containers,
  };
}

/** A key of the status: 32 raw bytes, base64, else absent. A long string is not parsed. */
const keyOf = (v: unknown): string | undefined =>
  typeof v === "string" && v.length <= 64 ? parseRawKey(v) : undefined;

/** An address of the status: an IPv4 or IPv6 address, else absent. A name is not taken: the
 * Orchestrator dials an address that it does not resolve. */
const addressOf = (v: unknown): string | undefined =>
  typeof v === "string" && v.length <= 45 && isIP(v) !== 0 ? v : undefined;

/** The `spec.repos` of an object, when it has the shape that `workspaceObject` writes; `[]` for no
 * field; else undefined. Bounded before it is walked. */
function reposOf(v: unknown): Array<{ slot: string; url: string }> | undefined {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_REPOS) return undefined;
  const out: Array<{ slot: string; url: string }> = [];
  for (const r of v) {
    if (!isRecord(r)) return undefined;
    const { slot, url } = r;
    if (typeof slot !== "string" || slot.length > 63 || typeof url !== "string" || url.length > MAX_URL) {
      return undefined;
    }
    if (out.some((o) => o.slot === slot)) return undefined;
    out.push({ slot, url });
  }
  return out;
}

/** A Workspace object read by its shape, or undefined when it has no name. Never throws. */
export function workspaceView(obj: unknown): WorkspaceView | undefined {
  if (!isRecord(obj)) return undefined;
  const meta = isRecord(obj["metadata"]) ? obj["metadata"] : {};
  const name = typeof meta["name"] === "string" && meta["name"].length <= MAX_NAME ? meta["name"] : undefined;
  if (name === undefined || name.length === 0) return undefined;
  const uid = nameText(meta["uid"]);
  const annotations = isRecord(meta["annotations"]) ? meta["annotations"] : {};
  const hold = statusText(annotations[ANNOTATION_HOLD], 64);
  const specRaw = isRecord(obj["spec"]) ? obj["spec"] : {};
  const specText = (k: string, max: number) => {
    const s = specRaw[k];
    return typeof s === "string" && s.length <= max ? s : undefined;
  };
  const spec: WorkspaceView["spec"] = {};
  for (const [k, max] of [
    ["run", 63],
    ["path", 1024],
    ["assembly", 12],
    ["workspace", MAX_NAME],
    ["publicKey", 44],
    ["value", 200],
  ] as const) {
    const s = specText(k, max);
    if (s !== undefined) spec[k] = s;
  }
  const repos = reposOf(specRaw["repos"]);
  if (repos !== undefined) spec.repos = repos;
  const status = isRecord(obj["status"]) ? obj["status"] : {};
  const phase = typeof status["phase"] === "string" && PHASES.has(status["phase"]) ? status["phase"] : undefined;
  const message = statusText(status["message"]);
  const unproven = statusText(status["unproven"]);
  const c = isRecord(status["custodian"]) ? status["custodian"] : {};
  const keys = isRecord(c["keys"]) ? c["keys"] : {};
  const cpod = podView(c["pod"]);
  const address = addressOf(c["address"]);
  const harnessKey = keyOf(keys["harness"]);
  const effectorKey = keyOf(keys["effector"]);
  const refusal = statusText(c["refusal"]);
  const s = isRecord(status["sandbox"]) ? status["sandbox"] : {};
  const sname = nameText(s["name"]);
  const sready = conditionView(s["ready"]);
  const spod = podView(s["pod"]);
  const r = isRecord(status["replaced"]) ? status["replaced"] : undefined;
  const replacedUid = r && nameText(r["uid"]);
  const replacedAt = r && nameText(r["at"]);
  const replaced: WorkspaceView["replaced"] = r && {
    ...(replacedUid ? { uid: replacedUid } : {}),
    ...(replacedAt && Number.isFinite(Date.parse(replacedAt)) ? { at: replacedAt } : {}),
    message: statusText(r["message"]) || "the operator makes the Sandbox again, with no words why",
  };
  let lost: WorkspaceView["lost"];
  if (isRecord(status["lost"])) {
    const l = status["lost"];
    const pod = statusText(l["pod"], 16);
    const lname = nameText(l["name"]);
    const lmessage = statusText(l["message"]);
    lost = {
      reason: nameText(l["reason"]) ?? "Lost",
      ...(pod ? { pod } : {}),
      ...(lname ? { name: lname } : {}),
      ...(lmessage ? { message: lmessage } : {}),
    };
  }
  return {
    name,
    ...(uid ? { uid } : {}),
    deleting: typeof meta["deletionTimestamp"] === "string",
    ...(hold ? { hold } : {}),
    spec,
    ...(phase ? { phase: phase as WorkspacePhase } : {}),
    ...(message ? { message } : {}),
    ...(unproven ? { unproven } : {}),
    custodian: {
      ...(cpod ? { pod: cpod } : {}),
      ...(address ? { address } : {}),
      ...(harnessKey ? { harnessKey } : {}),
      ...(effectorKey ? { effectorKey } : {}),
      ...(refusal ? { refusal } : {}),
    },
    sandbox: {
      ...(sname ? { name: sname } : {}),
      started: s["started"] === true,
      ...(sready ? { ready: sready } : {}),
      ...(spod ? { pod: spod } : {}),
    },
    ...(replaced ? { replaced } : {}),
    ...(lost ? { lost } : {}),
  };
}

/** One container of a pod of the view, by its name (not an init container). */
export const containerOf = (pod: PodView | undefined, name: string): ContainerView | undefined =>
  pod?.containers.find((c) => c.name === name && !c.init);

// --- the spec ----------------------------------------------------------------------------------------

/** The id of a Workspace in its Assembly (ADR-0001): the key of its facts in the converged ConfigMap.
 * The digest of its registered Workflow and its placement route (`PlacementRoute`), which `jr2 up`
 * reads off its walk and the run host off the live actor, so both name one Workspace alike. */
export function assemblyWorkspaceId(at: { workflow: string; route: PlacementRoute }): string {
  // One definition: the pod key of the Held secrets is the same digest of the same two.
  return workspaceHeldPod(at);
}

/** A random value of a Workspace object (ADR-0084): 43 characters of base64url. The guest agent
 * gives it when it connects to its Custodian. It names the pod; it is no secret from its code. */
export function workspaceValue(): string {
  return randomBytes(32).toString("base64url");
}

/** The shapes the CRD checks (workspace_types.go), checked here too, so that a refusal names the
 * field before a write. */
const NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const ASSEMBLY = /^[0-9a-f]{12}$/;
const RUN = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;
const NO_CONTROL = /^[^\u0000-\u001f\u007f]+$/;
const SLOT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const URL_TEXT = /^[^\u0000- \u007f\\]+$/;
const PUBLIC_KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
const VALUE = /^[A-Za-z0-9._~+/=-]{16,200}$/;
/** The most per-run urls of one object, and the longest url (the CRD's bounds). */
const MAX_REPOS = 32;
const MAX_URL = 2048;

/** Is this a name that a Workspace object can have: a DNS label of at most 63, not `instance`, and
 * not of the prefix `jr2-` (the CRD's rules). */
export function isWorkspaceName(name: string): boolean {
  return name.length <= 63 && NAME.test(name) && name !== "instance" && name !== "jr2" && !name.startsWith("jr2-");
}

/** What the Orchestrator writes into one Workspace object. */
export type WorkspaceSpecInput = {
  name: string;
  namespace: string;
  assembly: string;
  workspace: string;
  run: string;
  path: string;
  /** The url of each Repo Slot that the run's input binds (ADR-0051), in the Machine's order. */
  repos: ReadonlyArray<{ slot: string; url: string }>;
  shutdownTime: string;
  publicKey: string;
  value: string;
};

/**
 * The Workspace object, whole (ADR-0001): the spec, the labels `jr2.dev/run` and `jr2.dev/workspace`
 * that the `jr2 workspace` verbs and the Lease's `releaseRun` select by (ADR-0009, ADR-0021), and
 * the Lease's hold mark (ADR-0021). Throws, naming the field, for a value that the CRD refuses.
 */
export function workspaceObject(input: WorkspaceSpecInput): KubeObject & { spec: Record<string, unknown> } {
  const refuse = (what: string) => {
    throw new Error(`the Workspace object "${input.name}" cannot be written: ${what} (ADR-0001)`);
  };
  if (!isWorkspaceName(input.name)) refuse("its name is not a DNS label of at most 63 that does not start with jr2-");
  if (!ASSEMBLY.test(input.assembly))
    refuse(`the Assembly hash ${JSON.stringify(input.assembly)} is not 12 hex digits`);
  if (input.workspace.length > 253 || !NO_CONTROL.test(input.workspace)) refuse("the Workspace id is not valid");
  if (!RUN.test(input.run)) refuse(`the run id ${JSON.stringify(input.run)} is not a label value`);
  if (input.path.length > 1024 || !NO_CONTROL.test(input.path)) refuse("the Workspace path is not valid");
  if (input.repos.length > MAX_REPOS) refuse(`it binds more than ${MAX_REPOS} Repo Slots from the run's input`);
  for (const r of input.repos) {
    if (!SLOT.test(r.slot)) refuse(`the Repo Slot name ${JSON.stringify(r.slot)} is not valid`);
    if (r.url.length > MAX_URL || !URL_TEXT.test(r.url)) refuse(`the url of Repo Slot "${r.slot}" is not valid`);
  }
  if (new Set(input.repos.map((r) => r.slot)).size !== input.repos.length) refuse("a Repo Slot is named two times");
  if (Number.isNaN(Date.parse(input.shutdownTime))) refuse("the shutdown time is not a time");
  if (!PUBLIC_KEY.test(input.publicKey)) refuse("the public key is not 32 raw bytes in base64");
  if (!VALUE.test(input.value)) refuse("the random value is not valid");
  return {
    apiVersion: JR2_API_VERSION,
    kind: WORKSPACE_KIND,
    metadata: {
      name: input.name,
      namespace: input.namespace,
      labels: { [LABEL_SANDBOX_RUN]: input.run, [LABEL_SANDBOX_WORKSPACE]: workspaceLabel(input.path) },
      annotations: { [ANNOTATION_HOLD]: HOLD_HELD },
    },
    spec: {
      assembly: input.assembly,
      workspace: input.workspace,
      run: input.run,
      path: input.path,
      ...(input.repos.length ? { repos: input.repos.map((r) => ({ slot: r.slot, url: r.url })) } : {}),
      shutdownTime: input.shutdownTime,
      publicKey: input.publicKey,
      value: input.value,
    },
  };
}
