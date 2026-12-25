// The Command object (ADR-0001, ADR-0068): what the Orchestrator writes to ask for one Command pod
// for one credentialed `command`, and what it reads back from the status that the operator writes.
//
// The spec names three things and nothing else: the Workspace object of the command, the Effect by
// its slot in the Assembly, and a random value, by which the Effector knows the pod's guest agent.
// The image, the Size, the env and the Secrets of the pod are in the converged ConfigMap under that
// Workspace and slot, so nothing here names an image, a Secret, a Size or a host.
//
// The status is data that the Orchestrator did not write, as a Workspace object's is: each field is
// read by its shape, a field of the wrong type is absent, each text is cut and has no control
// character, and nothing here throws. `packages/operator/api/jr2/v1alpha1/command_types.go` is the contract.
//
// The verdict (`commandVerdict`) is what the status tells the Settlement of the Effect: a pod that
// could not start (Refused, an image that does not pull, no node in the command's timeout), or a pod
// that ended or went while the command ran (ADR-0067, ADR-0068).

import { randomBytes } from "node:crypto";
import { JR2_API_VERSION, type KubeObject } from "./kube-client.ts";
import { LABEL_SANDBOX_RUN } from "../config/names.ts";
import { isWorkspaceName, podView, statusText, type PodView } from "./workspace-object.ts";

/** The kind's name. */
export const COMMAND_KIND = "Command";

/** The label of each Command object with its Effect's id: the Effect's objects are found by it,
 * after a restart too (ADR-0067). */
export const LABEL_COMMAND_EFFECT = "jr2.dev/effect";

/** The operator's one word for a Command pod (command_types.go). */
export type CommandPhase = "Pending" | "Running" | "Succeeded" | "Failed" | "Lost" | "Refused";
const PHASES: ReadonlySet<string> = new Set(["Pending", "Running", "Succeeded", "Failed", "Lost", "Refused"]);
/** The phases after which the operator does nothing more for the object. */
const LAST_PHASES: ReadonlySet<string> = new Set(["Succeeded", "Failed", "Lost", "Refused"]);

/** A Command object, read by its shape. */
export type CommandView = {
  name: string;
  uid?: string;
  deleting: boolean;
  /** When the API server made the object (ms since the epoch), when it states a time. */
  created?: number;
  run?: string;
  effect?: string;
  spec: { workspace?: string; slot?: string };
  phase?: CommandPhase;
  message?: string;
  pod?: PodView;
  lost?: { reason?: string; message?: string };
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A Command object read by its shape, or undefined when it has no name. Never throws. */
export function commandView(obj: unknown): CommandView | undefined {
  if (!isRecord(obj)) return undefined;
  const meta = isRecord(obj["metadata"]) ? obj["metadata"] : {};
  const name = statusText(meta["name"], 253);
  if (name === undefined || name.length === 0) return undefined;
  const labels = isRecord(meta["labels"]) ? meta["labels"] : {};
  const spec = isRecord(obj["spec"]) ? obj["spec"] : {};
  const status = isRecord(obj["status"]) ? obj["status"] : {};
  const uid = statusText(meta["uid"], 253);
  const at = statusText(meta["creationTimestamp"], 64);
  const created = at === undefined ? undefined : Date.parse(at);
  const run = statusText(labels[LABEL_SANDBOX_RUN], 63);
  const effect = statusText(labels[LABEL_COMMAND_EFFECT], 63);
  const workspace = statusText(spec["workspace"], 253);
  const slot = statusText(spec["slot"], 253);
  const phase = typeof status["phase"] === "string" && PHASES.has(status["phase"]) ? status["phase"] : undefined;
  const message = statusText(status["message"]);
  const pod = podView(status["pod"]);
  const lostRaw = status["lost"];
  const lost = isRecord(lostRaw)
    ? {
        ...(statusText(lostRaw["reason"], 253) ? { reason: statusText(lostRaw["reason"], 253)! } : {}),
        ...(statusText(lostRaw["message"]) ? { message: statusText(lostRaw["message"])! } : {}),
      }
    : undefined;
  return {
    name,
    ...(uid ? { uid } : {}),
    deleting: typeof meta["deletionTimestamp"] === "string",
    ...(created !== undefined && Number.isFinite(created) ? { created } : {}),
    ...(run ? { run } : {}),
    ...(effect ? { effect } : {}),
    spec: { ...(workspace ? { workspace } : {}), ...(slot ? { slot } : {}) },
    ...(phase ? { phase: phase as CommandPhase } : {}),
    ...(message ? { message } : {}),
    ...(pod ? { pod } : {}),
    ...(lost ? { lost } : {}),
  };
}

/** The shapes the CRD checks (command_types.go), checked here too, so that a refusal names the
 * field before a write. */
const NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const RUN = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;
const EFFECT = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;
const SLOT = /^[^\u0000-\u001f\u007f]{1,253}$/;
/** The value's alphabet and length: the guest agent's (command_types.go, workspace_types.go). */
export const COMMAND_VALUE = /^[A-Za-z0-9._~+/=-]{16,200}$/;

/** A new random value for one Command object: 32 bytes, base64url, 43 characters. */
export function commandValue(): string {
  return randomBytes(32).toString("base64url");
}

/** A new name for one Command object: `jr2-cmd-` and 24 hex digits, a DNS label of 32. The Effect's
 * objects are found by their label, never by a name. */
export function commandName(): string {
  return `jr2-cmd-${randomBytes(12).toString("hex")}`;
}

/** What the Orchestrator writes into one Command object. */
export type CommandSpecInput = {
  name: string;
  namespace: string;
  /** The name of the Command's Workspace object. */
  workspace: string;
  /** The Effect's slot in the Assembly. */
  slot: string;
  value: string;
  /** The run, and the Effect's id: labels, so that a release and the sweep find the object. */
  run: string;
  effect: string;
};

/** The Command object for one start of a credentialed command. It refuses a field that the CRD
 * refuses, before the write. */
export function commandObject(input: CommandSpecInput): KubeObject & { spec: Record<string, unknown> } {
  const refuse = (what: string) => {
    throw new Error(`the Command object "${input.name}" cannot be written: ${what} (ADR-0001, ADR-0068)`);
  };
  if (input.name.length > 63 || !NAME.test(input.name)) refuse("its name is not a DNS label of at most 63");
  if (!isWorkspaceName(input.workspace))
    refuse(`the Workspace object's name ${JSON.stringify(input.workspace)} is not valid`);
  if (!SLOT.test(input.slot))
    refuse(`the slot ${JSON.stringify(input.slot)} is not 1 to 253 characters with no control character`);
  if (!COMMAND_VALUE.test(input.value)) refuse("the random value is not valid");
  if (!RUN.test(input.run)) refuse(`the run id ${JSON.stringify(input.run)} is not a label value`);
  if (!EFFECT.test(input.effect)) refuse(`the Effect id ${JSON.stringify(input.effect)} is not a label value`);
  return {
    apiVersion: JR2_API_VERSION,
    kind: COMMAND_KIND,
    metadata: {
      name: input.name,
      namespace: input.namespace,
      labels: { [LABEL_SANDBOX_RUN]: input.run, [LABEL_COMMAND_EFFECT]: input.effect },
    },
    spec: { workspace: input.workspace, slot: input.slot, value: input.value },
  };
}

/** The kubelet's reasons for a container that does not start: an image that cannot be pulled, or a
 * config that cannot be made. The operator makes the pod one time, with no restart, so none mends. */
const NOT_STARTING: ReadonlySet<string> = new Set([
  "InvalidImageName",
  "ErrImageNeverPull",
  "ImagePullBackOff",
  "CreateContainerConfigError",
  "CreateContainerError",
]);

/** Did the pod of this status start its command's container: the phase says Running, or a
 * container of the pod is ready, ended or restarted? */
export function commandStarted(view: CommandView | undefined): boolean {
  if (view === undefined) return false;
  if (view.phase === "Running") return true;
  return (view.pod?.containers ?? []).some((c) => !c.init && (c.ready || c.lastEnd !== undefined || c.restarts > 0));
}

/**
 * What the status of a Command object tells the Settlement of its Effect, or undefined while there
 * is nothing to tell (ADR-0068):
 *
 *   - `started: false`: the pod did not start, and will not: the operator refused the object, a
 *     container cannot start, the pod ended or went before it started, or it did not start within
 *     the command's timeout. The command did not run.
 *   - `started: true`: the pod ended or went after its command started. The Effector says how the
 *     command ended; without its word the outcome is not known.
 *
 * `seen`: the watch held the object at least one time. An object that the watch never held is not
 * judged gone: a create is not in the watch at once.
 */
export function commandVerdict(
  view: CommandView | undefined,
  at: { now: number; since: number; timeoutMs: number; synced: boolean; seen: boolean; sawStart: boolean },
): { started: boolean; reason: string } | undefined {
  const started = at.sawStart || commandStarted(view);
  if (view === undefined) {
    if (at.synced && at.seen) return { started, reason: "the Command object is gone" };
  } else {
    if (view.phase === "Refused") {
      return {
        started: false,
        reason: `the operator refused the Command object: ${view.message ?? "no reason given"}`,
      };
    }
    if (view.phase !== undefined && LAST_PHASES.has(view.phase)) {
      const lost = view.lost?.reason
        ? ` (${view.lost.reason}${view.lost.message ? `: ${view.lost.message}` : ""})`
        : "";
      return { started, reason: `the Command pod is ${view.phase}${lost}${view.message ? `: ${view.message}` : ""}` };
    }
    if (view.deleting) return { started, reason: "the Command object is being deleted" };
    if (!started) {
      for (const c of view.pod?.containers ?? []) {
        const why = c.waiting?.reason;
        if (why !== undefined && NOT_STARTING.has(why)) {
          return {
            started: false,
            reason: `the Command pod's container "${c.name}" cannot start: ${why}${c.waiting?.message ? `: ${c.waiting.message}` : ""}`,
          };
        }
      }
    }
  }
  if (!started && at.now - at.since > at.timeoutMs) {
    const s = view?.pod?.scheduled;
    const why =
      s?.status === "False"
        ? `no node: ${s.message ?? s.reason ?? "no reason given"}`
        : (view?.message ?? (view === undefined ? "the operator wrote no status" : `phase ${view.phase ?? "none"}`));
    return { started: false, reason: `the Command pod did not start in ${Math.round(at.timeoutMs / 1000)}s: ${why}` };
  }
  return undefined;
}
