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
// one of jr2's (ADR-0013).
//
// An `envFrom` source does not reach a container as an `envFrom`: `jr2 up` reads the key names of
// each source, checks them (`heldSecretsOf`), and writes each key as an entry of its own, a
// `secretKeyRef` or a `configMapKeyRef`. So an edit of the source after `jr2 up` cannot add a name
// that no one checked (a loader variable, a proxy variable, a model key, a `JR2_` name) to a
// container: a value that changes in the source reaches the next pod, and a key that is added needs
// a new `jr2 up`. The order of precedence is Kubernetes' own: an `env` entry wins over an `envFrom`
// key of the same name, and of two sources with one key, the later source wins. jr2's own env goes
// after these entries in each container, so a name of both is jr2's.

import type { HarnessEnvFromSource, HarnessEnvVar, SandboxEnvFromSource, SandboxEnvVar } from "./config.ts";

/** The env of one tier from the user: `harness.env` and `harness.envFrom`, or `sandbox.env` and
 * `sandbox.envFrom`. The two have the same shapes. */
export type UserEnv = {
  env?: readonly (HarnessEnvVar | SandboxEnvVar)[];
  envFrom?: readonly (HarnessEnvFromSource | SandboxEnvFromSource)[];
};

/** One env entry of a container from the user: each with a `valueFrom`. */
export type ContainerEnvEntry = { name: string; valueFrom: Record<string, unknown> };

/** The key names of each `envFrom` source, by `secret/<name>` or `configmap/<name>`, as `jr2 up`
 * read them from the cluster. Never a value. */
export type EnvFromKeys = ReadonlyMap<string, readonly string[]>;

/** The most entries of one tier's env: its `env` entries and the keys of its `envFrom` sources. The
 * operator (`maxUserEnv`, converged.go) refuses above it too. */
export const MAX_USER_ENV = 256;

/** A variable name that a shell can read: the operator's `envName` (converged.go). */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** The lookup key of one `envFrom` source in {@link EnvFromKeys}. */
export function envFromLookup(ref: { secretRef?: { name: string }; configMapRef?: { name: string } }): string {
  return ref.secretRef ? `secret/${ref.secretRef.name}` : `configmap/${ref.configMapRef?.name ?? ""}`;
}

/** The keys of one `envFrom` source that no container gets: each one whose name, with the prefix, is
 * not a variable name. The kubelet does not set such a name either. */
export function envFromSkipped(
  ref: { prefix?: string; secretRef?: { name: string }; configMapRef?: { name: string } },
  keys: EnvFromKeys,
): string[] {
  return (keys.get(envFromLookup(ref)) ?? []).filter((k) => !ENV_NAME.test((ref.prefix ?? "") + k));
}

/**
 * One tier's env as a container takes it: each literal `value` as a `secretKeyRef` of
 * `literalSecret` under the entry's name, each `valueFrom` as it is, then each key of each `envFrom`
 * source as an entry of its own (a key that an `env` entry or a later source also sets is left out).
 * `jr2 up` checked the names before (`heldSecretsOf`). Throws for a source whose keys `jr2 up` did not
 * read, and above {@link MAX_USER_ENV} entries.
 */
export function containerEnvOf(
  tier: "harness" | "sandbox",
  source: UserEnv | undefined,
  literalSecret: string,
  envFromKeys: EnvFromKeys,
): ContainerEnvEntry[] {
  const env: ContainerEnvEntry[] = (source?.env ?? []).map((v) =>
    v.valueFrom !== undefined
      ? { name: v.name, valueFrom: v.valueFrom }
      : { name: v.name, valueFrom: { secretKeyRef: { name: literalSecret, key: v.name } } },
  );
  const fromSources = new Map<string, ContainerEnvEntry>();
  for (const ref of source?.envFrom ?? []) {
    const lookup = envFromLookup(ref);
    const keys = envFromKeys.get(lookup);
    if (keys === undefined) throw new Error(`the keys of the envFrom source ${lookup} were not read — a jr2 defect`);
    const [kind, name] = ref.secretRef
      ? (["secretKeyRef", ref.secretRef.name] as const)
      : (["configMapKeyRef", ref.configMapRef?.name ?? ""] as const);
    for (const key of keys) {
      const envName = (ref.prefix ?? "") + key;
      if (!ENV_NAME.test(envName)) continue;
      // A later source wins: its entry takes the place of the earlier one.
      fromSources.delete(envName);
      fromSources.set(envName, { name: envName, valueFrom: { [kind]: { name, key } } });
    }
  }
  const named = new Set(env.map((e) => e.name));
  const out = [...env, ...[...fromSources.values()].filter((e) => !named.has(e.name))];
  if (out.length > MAX_USER_ENV) {
    throw new Error(
      `${tier}.env and the keys that ${tier}.envFrom loads are ${out.length} variables, above ${MAX_USER_ENV}: ` +
        "load fewer keys (ADR-0059, ADR-0076)",
    );
  }
  return out;
}

/** The literal values of one tier's env, by name: the data of the Secret that `containerEnvOf` names. */
export function containerEnvLiterals(source: UserEnv | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of source?.env ?? []) if (v.valueFrom === undefined && v.value !== undefined) out[v.name] = v.value;
  return out;
}
