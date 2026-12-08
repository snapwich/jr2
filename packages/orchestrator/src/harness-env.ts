// The env of a Harness container from the user (ADR-0059, ADR-0076): `harness.env` and
// `harness.envFrom`, in the shapes of a pod spec. They reach the `harness` container of each
// Custodian (the operator composes a Workspace's, `jr2 up` the Instance Custodian's) and the check
// container of the provider check pod, and no other container: never the Sandbox, whose programs
// get their env from the Sandbox container's own start env, through the guest agent.
//
// A literal `value` is not written into a pod spec or the converged ConfigMap: `jr2 up` writes it
// into a Secret, and the entry becomes a `secretKeyRef` of that Secret by the entry's own name.
// The Secret holds no other value, and never one of jr2's (ADR-0013). jr2's own env goes after
// these entries in each container, so a name of both is jr2's; Kubernetes gives each `env` entry
// the higher place over an `envFrom` key of the same name.

import type { HarnessConfig } from "./config.ts";

/** One env entry of a Harness container from the user: each with a `valueFrom`. */
export type HarnessEnvEntry = { name: string; valueFrom: Record<string, unknown> };

/** One `envFrom` source of a Harness container from the user. */
export type HarnessEnvFromEntry = NonNullable<HarnessConfig["envFrom"]>[number];

/**
 * `harness.env` and `harness.envFrom` as a container takes them: each literal `value` as a
 * `secretKeyRef` of `literalSecret` under the entry's name, each `valueFrom` as it is, and each
 * `envFrom` source as it is. `jr2 up` checked the names before (`heldSecretsOf`, R1, R11, R13).
 */
export function harnessEnvOf(
  harness: HarnessConfig | undefined,
  literalSecret: string,
): { env: HarnessEnvEntry[]; envFrom: HarnessEnvFromEntry[] } {
  const env = (harness?.env ?? []).map((v) =>
    v.valueFrom !== undefined
      ? { name: v.name, valueFrom: v.valueFrom }
      : { name: v.name, valueFrom: { secretKeyRef: { name: literalSecret, key: v.name } } },
  );
  const envFrom = (harness?.envFrom ?? []).map((f) => ({ ...f }));
  return { env, envFrom };
}

/** The literal values of `harness.env`, by name: the data of the Secret that `harnessEnvOf` names. */
export function harnessEnvLiterals(harness: HarnessConfig | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of harness?.env ?? []) if (v.valueFrom === undefined && v.value !== undefined) out[v.name] = v.value;
  return out;
}
