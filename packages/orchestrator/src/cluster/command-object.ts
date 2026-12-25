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
// What the status tells the Settlement of the Effect (`commandVerdict`) is in effects/command-pods.ts,
// with the port that the Effect drives.

import { randomBytes } from "node:crypto";
import { JR2_API_VERSION, type KubeObject } from "./kube-client.ts";
import { LABEL_SANDBOX_RUN } from "../config/names.ts";
import { isWorkspaceName, podView, statusText } from "./workspace-object.ts";
import type { CommandView, CommandPhase } from "../effects/command-pods.ts";

/** The kind's name. */
export const COMMAND_KIND = "Command";

/** The label of each Command object with its Effect's id: the Effect's objects are found by it,
 * after a restart too (ADR-0067). */
export const LABEL_COMMAND_EFFECT = "jr2.dev/effect";
const PHASES: ReadonlySet<string> = new Set(["Pending", "Running", "Succeeded", "Failed", "Lost", "Refused"]);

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
