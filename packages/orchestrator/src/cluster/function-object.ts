// The Function object (ADR-0001, ADR-0090): what the Orchestrator writes to ask for one script pod or one query pod, and
// what it reads back from the status that the operator writes. packages/operator/api/jr2/v1alpha1/function_types.go is the
// contract.
//
// The spec names no image, no Secret, no volume and no node. The status is data that the Orchestrator did not write, so it is
// read as that of a Command object is (command-object.ts): a field of the wrong type is absent, a text is cut, and nothing
// here throws. The address is an IP address or absent, never a name (ADR-0058).

import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { parseRawKey } from "@jr2/agent-protocol/key-cert";
import { LABEL_SANDBOX_RUN } from "../config/names.ts";
import type { FunctionSelection } from "../effects/function-pods.ts";
import { FUNCTION_VALUE_BYTES, FUNCTION_VALUE_PATTERN, type FunctionKind } from "../effects/function-wire.ts";
import { isFunctionName } from "./function-key.ts";
import { JR2_API_VERSION, type KubeObject } from "./kube-client.ts";
import { WORKSPACE_KIND, isWorkspaceName, podView, statusText, type PodView } from "./workspace-object.ts";

/** The kind's name. */
export const FUNCTION_KIND = "Function";
/** The label with the id of the Effect: on the object of a Query and of a pinned Script. */
export const LABEL_FUNCTION_EFFECT = "jr2.dev/effect";

export type FunctionPhase = "Pending" | "Running" | "Succeeded" | "Failed" | "Lost" | "Refused";
const PHASES: ReadonlySet<string> = new Set(["Pending", "Running", "Succeeded", "Failed", "Lost", "Refused"]);
/** The phases after which the operator does nothing more for the object. */
const LAST_PHASES: ReadonlySet<string> = new Set(["Succeeded", "Failed", "Lost", "Refused"]);

/** The unit that a script pod serves: each Script with no `pin` of a Workspace, or one pinned Script by its Effect. */
export type FunctionUnit = { kind: "unpinned" } | { kind: "pinned"; effect: string };
export type FunctionTake = { workspace: { name: string; uid: string }; unit: FunctionUnit };

/** A Function object, read by its shape. */
export type FunctionView = {
  name: string;
  deleting: boolean;
  run?: string;
  effect?: string;
  kind?: FunctionKind;
  orchestratorKey?: string;
  value?: string;
  selection?: FunctionSelection;
  /** The object names a unit, so it is never ready again. With no readable `take`, it is still true. */
  taken: boolean;
  take?: FunctionTake;
  phase?: FunctionPhase;
  message?: string;
  pod?: PodView;
  /** The pod's IP address. */
  ip?: string;
  levels: Readonly<Record<string, string>>;
  /** The operator accepted the take of the object: its status names the UID of the Workspace object in the take. */
  accepted: boolean;
  lost?: string;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A Function object read by its shape, or undefined when it has no name. Never throws. */
export function functionView(obj: unknown): FunctionView | undefined {
  if (!isRecord(obj)) return undefined;
  const part = (from: Record<string, unknown>, key: string): Record<string, unknown> =>
    isRecord(from[key]) ? from[key] : {};
  const meta = part(obj, "metadata");
  const name = statusText(meta["name"], 253);
  if (name === undefined || name.length === 0) return undefined;
  const labels = part(meta, "labels");
  const spec = part(obj, "spec");
  const status = part(obj, "status");
  const run = statusText(labels[LABEL_SANDBOX_RUN], 63);
  const effect = statusText(labels[LABEL_FUNCTION_EFFECT], 63);
  const kind = spec["kind"] === "script" || spec["kind"] === "query" ? spec["kind"] : undefined;
  const key = spec["orchestratorKey"];
  const orchestratorKey = typeof key === "string" && key.length <= 64 ? parseRawKey(key) : undefined;
  const value = spec["value"];
  const selection = selectionOf(spec["selection"]);
  const take = takeOf(spec["take"]);
  const phase = typeof status["phase"] === "string" && PHASES.has(status["phase"]) ? status["phase"] : undefined;
  const message = statusText(status["message"]);
  const pod = podView(status["pod"]);
  const ip = part(status, "pod")["ip"];
  const lost = isRecord(status["lost"])
    ? [statusText(status["lost"]["reason"], 253), statusText(status["lost"]["message"])].filter(Boolean).join(": ")
    : undefined;
  return {
    name,
    deleting: typeof meta["deletionTimestamp"] === "string",
    ...(run ? { run } : {}),
    ...(effect ? { effect } : {}),
    ...(kind ? { kind } : {}),
    ...(orchestratorKey ? { orchestratorKey } : {}),
    ...(typeof value === "string" && value.length === FUNCTION_VALUE_BYTES && FUNCTION_VALUE_PATTERN.test(value)
      ? { value }
      : {}),
    ...(selection ? { selection } : {}),
    taken: spec["take"] !== undefined && spec["take"] !== null,
    ...(take ? { take } : {}),
    ...(phase ? { phase: phase as FunctionPhase } : {}),
    ...(message ? { message } : {}),
    ...(pod ? { pod } : {}),
    ...(typeof ip === "string" && ip.length <= 45 && isIP(ip) !== 0 ? { ip } : {}),
    levels: levelsOf(status["levels"]),
    accepted: take !== undefined && status["accepted"] === take.workspace.uid,
    ...(lost ? { lost } : {}),
  };
}

function selectionOf(v: unknown): FunctionSelection | undefined {
  if (!isRecord(v)) return undefined;
  const { assembly, nodeClass } = v;
  if (typeof assembly !== "string" || !ASSEMBLY.test(assembly)) return undefined;
  if (nodeClass !== undefined && (typeof nodeClass !== "string" || !NODE_CLASS.test(nodeClass))) return undefined;
  return { assembly, ...(nodeClass !== undefined ? { nodeClass } : {}) };
}

function takeOf(v: unknown): FunctionTake | undefined {
  if (!isRecord(v) || !isRecord(v["workspace"]) || !isRecord(v["unit"])) return undefined;
  const { name, uid } = v["workspace"];
  const { kind, effect } = v["unit"];
  if (typeof name !== "string" || !isWorkspaceName(name) || typeof uid !== "string" || !UID.test(uid)) return undefined;
  if (kind === "unpinned") return { workspace: { name, uid }, unit: { kind } };
  if (kind !== "pinned" || typeof effect !== "string" || !EFFECT.test(effect)) return undefined;
  return { workspace: { name, uid }, unit: { kind, effect } };
}

/** The Levels of the pod's node: at most 16 words, each with its Level. */
function levelsOf(v: unknown): Readonly<Record<string, string>> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!isRecord(v)) return out;
  for (const [word, level] of Object.entries(v).slice(0, 16)) {
    if (word.length <= 64 && typeof level === "string" && level.length <= 64) out[word] = level;
  }
  return out;
}

/** Is the pod of this object live, with an address? The Orchestrator sends to a script pod only when the operator accepted
 * its take too ({@link FunctionView.accepted}), and to a query pod only when its node has the Proof. */
export const canDial = (view: FunctionView): boolean =>
  view.phase === "Running" && view.pod?.ready === true && view.ip !== undefined && !view.deleting;

/** How the container of a failed pod ended. The kubelet gives no word of its own for a program that ended by itself. */
function containerEnd(view: FunctionView): string | undefined {
  const end = view.phase === "Failed" ? view.pod?.containers.find((c) => c.lastEnd !== undefined)?.lastEnd : undefined;
  if (end === undefined) return undefined;
  const code = end.exitCode !== undefined ? ` with exit code ${end.exitCode}` : "";
  return `its container ended${code}${end.reason ? ` (${end.reason})` : ""}${end.message ? `: ${end.message}` : ""}`;
}

/** Why the pod of this object serves no more, or undefined while it can. `refused`: the operator made no pod, and makes none
 * for the same facts. `take`: it made the pod, and did not accept the take of the Workspace, so another pod can serve. */
export function functionEnd(view: FunctionView): { reason: string; refused?: "object" | "take" } | undefined {
  if (view.phase === "Refused") {
    const why = view.message ?? "no reason given";
    return view.taken && view.pod !== undefined
      ? { reason: `the operator did not accept the take of the script pod: ${why}`, refused: "take" }
      : { reason: `the operator refused the Function object: ${why}`, refused: "object" };
  }
  const said = view.lost ?? view.message ?? containerEnd(view);
  if (view.phase !== undefined && LAST_PHASES.has(view.phase)) {
    return { reason: `the pod of the function is ${view.phase}${said ? `: ${said}` : ""}` };
  }
  if (view.deleting) return { reason: "the Function object is being deleted" };
  return undefined;
}

/** What the pod of this object waits on, for `jr2 status` and `jr2 gates`. */
export function functionWait(view: FunctionView | undefined): string {
  const scheduled = view?.pod?.scheduled;
  if (scheduled?.status === "False") {
    return `its pod waits for a node: ${scheduled.message ?? scheduled.reason ?? "no reason given"}`;
  }
  const waiting = view?.pod?.containers.find((c) => c.waiting !== undefined)?.waiting;
  if (waiting !== undefined && waiting.reason !== undefined) {
    return `its pod starts: ${waiting.reason}${waiting.message ? `: ${waiting.message}` : ""}`;
  }
  if (view !== undefined && canDial(view) && !view.accepted) {
    if (view.kind === "query") return "the node of its pod has no Proof now that a query pod is closed (ADR-0089)";
    return Object.keys(view.levels).length === 0
      ? "the node of its pod has no Proof now (ADR-0052)"
      : "the operator did not accept the take of its pod yet";
  }
  return view?.message ? `its pod starts: ${view.message}` : "its pod starts";
}

// --- What the Orchestrator writes -------------------------------------------------------------------------

const ASSEMBLY = /^[0-9a-f]{12}$/;
const NODE_CLASS = /^[^\x00-\x1f\x7f]{1,253}$/;
const UID = /^[A-Za-z0-9-]{1,64}$/;
/** The id of an Effect is a label value too, so it has at most 63 characters here. */
const EFFECT = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;
/** The most seconds of a deadline that the CRD takes. */
const MAX_DEADLINE_SECONDS = 31_536_000;

/** A new name for one Function object: 128 random bits, never used two times (ADR-0058). */
export const functionName = (kind: FunctionKind): string => `jr2-${kind}-${randomBytes(16).toString("hex")}`;

/** A new random value for one Function object: 256 bits as 64 lowercase hex digits. */
export const functionValue = (): string => randomBytes(FUNCTION_VALUE_BYTES / 2).toString("hex");

/** Whose object it is: the labels by which a sweep and a new start of the Orchestrator find it. */
type Owner = { run: string; effect: string };
export type FunctionAsk =
  | { kind: "query"; assembly: string; deadlineSeconds: number; owner: Owner }
  | { kind: "script"; selection: FunctionSelection }
  | { kind: "script"; take: FunctionTake; owner: Owner };

/** The Function object of one ask. It refuses a field that the CRD refuses, before the write. */
export function functionObject(
  at: { name: string; namespace: string; orchestratorKey: string; value: string },
  ask: FunctionAsk,
): KubeObject & { spec: Record<string, unknown> } {
  const refuse = (what: string): never => {
    throw new Error(`the Function object "${at.name}" cannot be written: ${what} (ADR-0001, ADR-0090)`);
  };
  if (!isFunctionName(at.name)) refuse("its name does not end with 32 random hex digits");
  if (parseRawKey(at.orchestratorKey) === undefined) refuse("the Orchestrator's key is no raw Ed25519 public key");
  if (!FUNCTION_VALUE_PATTERN.test(at.value)) refuse("the random value is not 64 lowercase hex digits");
  const spec: Record<string, unknown> = { kind: ask.kind, orchestratorKey: at.orchestratorKey, value: at.value };
  let metadata: KubeObject["metadata"] & object = { name: at.name, namespace: at.namespace };
  if (ask.kind === "query") {
    if (!ASSEMBLY.test(ask.assembly)) refuse(`${JSON.stringify(ask.assembly)} is no Assembly's hash`);
    const { deadlineSeconds } = ask;
    if (!Number.isInteger(deadlineSeconds) || deadlineSeconds < 1 || deadlineSeconds > MAX_DEADLINE_SECONDS) {
      refuse(`the deadline of ${deadlineSeconds} s is not 1 to ${MAX_DEADLINE_SECONDS}`);
    }
    spec["query"] = { assembly: ask.assembly, deadlineSeconds };
    metadata = { ...metadata, labels: labelsOf(ask.owner, true) };
  } else if ("selection" in ask) {
    if (selectionOf(ask.selection) === undefined) refuse("the selection is not valid");
    spec["selection"] = ask.selection;
  } else {
    const taken = takePatch(ask.take, ask.owner);
    spec["take"] = taken.spec.take;
    metadata = { ...metadata, ...taken.metadata };
  }
  return { apiVersion: JR2_API_VERSION, kind: FUNCTION_KIND, metadata, spec };
}

/** The take of a script pod, as a merge patch: the unit, and the Workspace object as the owner of the object, so the
 * garbage collector deletes the object with it, also when no Orchestrator lives (ADR-0001). */
export function takePatch(take: FunctionTake, owner: Owner) {
  if (takeOf(take) === undefined) throw new Error("the take of a script pod is not valid (ADR-0001, ADR-0090)");
  return {
    metadata: {
      labels: labelsOf(owner, take.unit.kind === "pinned"),
      ownerReferences: [
        { apiVersion: JR2_API_VERSION, kind: WORKSPACE_KIND, name: take.workspace.name, uid: take.workspace.uid },
      ],
    },
    spec: { take },
  };
}

/** The pod of the Scripts with no `pin` is of no one Effect. */
function labelsOf(owner: Owner, ofEffect: boolean): Record<string, string> {
  for (const text of [owner.run, owner.effect]) {
    if (!EFFECT.test(text)) throw new Error(`${JSON.stringify(text)} cannot be the value of a label (ADR-0090)`);
  }
  return { [LABEL_SANDBOX_RUN]: owner.run, ...(ofEffect ? { [LABEL_FUNCTION_EFFECT]: owner.effect } : {}) };
}
