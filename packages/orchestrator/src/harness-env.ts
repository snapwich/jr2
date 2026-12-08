// The env of a container from the user (ADR-0059, ADR-0076), in two trust tiers, each in the
// shapes of a pod spec:
//
//   harness.env, harness.envFrom   the `harness` container of each Custodian (the operator composes
//                                  a Workspace's, `jr2 up` the Instance Custodian's) and the check
//                                  container of the provider check pod, and no other container.
//   sandbox.env, sandbox.envFrom   the `sandbox` container of each Sandbox's pod (the operator
//                                  composes it), and no other container: each program that the
//                                  guest agent starts gets the Sandbox container's start env.
//
// Neither tier reaches the other: the Harness holds Stand-ins only, and the Agent reads each value
// of the Sandbox.
//
// A literal `value` is not written into a pod spec or the converged ConfigMap: `jr2 up` writes it
// into the tier's own Secret (`jr2-harness-env`, `jr2-sandbox-env`), and the entry becomes a
// `secretKeyRef` of that Secret by the entry's own name. The Secret holds no other value, and never
// one of jr2's (ADR-0013). jr2's own env goes after these entries in each container, so a name of
// both is jr2's; Kubernetes gives each `env` entry the higher place over an `envFrom` key of the
// same name.

import type { HarnessEnvFromSource, HarnessEnvVar, SandboxEnvFromSource, SandboxEnvVar } from "./config.ts";

/** The env of one tier from the user: `harness.env` and `harness.envFrom`, or `sandbox.env` and
 * `sandbox.envFrom`. The two have the same shapes. */
export type UserEnv = {
  env?: readonly (HarnessEnvVar | SandboxEnvVar)[];
  envFrom?: readonly (HarnessEnvFromSource | SandboxEnvFromSource)[];
};

/** One env entry of a container from the user: each with a `valueFrom`. */
export type ContainerEnvEntry = { name: string; valueFrom: Record<string, unknown> };

/** One `envFrom` source of a container from the user. */
export type ContainerEnvFromEntry = HarnessEnvFromSource;

/**
 * One tier's env as a container takes it: each literal `value` as a `secretKeyRef` of
 * `literalSecret` under the entry's name, each `valueFrom` as it is, and each `envFrom` source as it
 * is. `jr2 up` checked the names before (`heldSecretsOf`).
 */
export function containerEnvOf(
  source: UserEnv | undefined,
  literalSecret: string,
): { env: ContainerEnvEntry[]; envFrom: ContainerEnvFromEntry[] } {
  const env = (source?.env ?? []).map((v) =>
    v.valueFrom !== undefined
      ? { name: v.name, valueFrom: v.valueFrom }
      : { name: v.name, valueFrom: { secretKeyRef: { name: literalSecret, key: v.name } } },
  );
  const envFrom = (source?.envFrom ?? []).map((f) => ({ ...f }));
  return { env, envFrom };
}

/** The literal values of one tier's env, by name: the data of the Secret that `containerEnvOf` names. */
export function containerEnvLiterals(source: UserEnv | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of source?.env ?? []) if (v.valueFrom === undefined && v.value !== undefined) out[v.name] = v.value;
  return out;
}
