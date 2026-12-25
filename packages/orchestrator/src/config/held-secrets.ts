// Held secrets (ADR-0059): credentials the Harness uses and never holds — the entries of the
// `secrets` list that a Custodian claims: a `workspace()` lists it under `secrets`, or a provider
// an Agent there names reads it (secret-placement.ts places each one, ADR-0068).
//
// A held secret is never in the Sandbox and never in the env of the `harness` container: the
// Harness, and a Sandbox that the `workspace()` grants the secret to, carry a STAND-IN, and the
// Custodian's `proxy` puts the value into requests toward the hosts the secret is bound to, and
// nowhere else.
//
// This module is the pure half, shared by every seat that needs it:
//
//   standIn(name)        a held secret's Stand-in — deterministic and public
//   heldSecretsOf(...)   `jr2 up`'s normalization of the claimed entries: every refusal (R1–R13),
//                        every warning, and the engine-neutral bindings that the converged facts
//                        of each Custodian take their own from
//   heldHostRefusal(...) the hosts of the claimed entries alone (R5, R7–R9), with no cluster: the
//                        check that `jr2 up` and `jr2 check` run before anything is built or applied
//
// It runs HOST-SIDE, in `jr2 up`, because only there does the config carry values: in-cluster,
// `process.env` has no `.env`, so a `value` reads `undefined` and a `hosts` entry built from `.env`
// reads `""`. The in-cluster Orchestrator never re-derives any of this.

import { createHash } from "node:crypto";
import { isIP } from "node:net";
import {
  gitCredentialSecrets,
  isStdioServer,
  type JR2Config,
  type HarnessEnvVar,
  type SandboxEnvVar,
} from "./config.ts";
import { isAddressLike } from "./egress.ts";
import { MODEL_KEYS, MODEL_KEY_PROVIDERS, SIGNING_CREDENTIALS } from "./model-keys.ts";

/** The start of each name of a Secret or a ConfigMap of the kit's (R13), which neither tier of the
 * user's env may read: the Instance token and signing key, each pod's literal held values, the
 * Effector's Effect secrets and keys, the literals of each tier, the clone and push Secrets of
 * `git.credentials` (ADR-0051), a Caller's token and the digests of the Callers and the Hooks
 * (ADR-0078), the capability key, the Secrets of each provider check pod (they hold a literal model
 * key), and a `proxy`'s config with its signed capability. A prefix and not a list, so that an object
 * that the kit adds later is the kit's at once. packages/operator/testdata/kit-secrets.json is the one table
 * of it, which the operator refuses in each tier at converge too; a test compares the two. */
export const KIT_PREFIX = "jr2-";
/** The suffixes that the kit reserves for a Secret whose name starts `ws-`, as each Sandbox's name
 * does (`workspaceName`). No jr2 object has such a name, and the user's env cannot take one. */
export const KIT_SANDBOX_SECRET_SUFFIXES: readonly string[] = ["-effector", "-standins", "-token"];
/** True for a Secret of the kit's: a name with {@link KIT_PREFIX}, or a Sandbox's own
 * ({@link KIT_SANDBOX_SECRET_SUFFIXES}). */
export const isKitSecret = (name: string): boolean =>
  name.startsWith(KIT_PREFIX) || (name.startsWith("ws-") && KIT_SANDBOX_SECRET_SUFFIXES.some((s) => name.endsWith(s)));
/** True for a ConfigMap of the kit's: a name with {@link KIT_PREFIX}. */
export const isKitConfigMap = (name: string): boolean => name.startsWith(KIT_PREFIX);

/**
 * One hop of a placement route (ADR-0059, ADR-0068): the `actors` slot key a child is invoked by,
 * or — for a plain child Machine written INLINE on a state's invoke — xstate's generated invoke
 * src for that hop (`xstate.invoke.<index>.<state id>`), which the static walk computes from the
 * state node and the run reads off the live child. An inline hop is an object, so it can never
 * equal a slot key.
 */
export type RouteHop = string | { readonly inline: string };

/**
 * Where a placement sits: the chain of hops from the registered root down to it, a wrapper's
 * transparent body skipped as `OpenSlot`'s `path` (parts.ts) skips it. Unlike `path`, a route goes on
 * past an inline Machine, so every placement — a Workspace's pod, an Effect — has a route of its
 * own, and the pod keys of two Workspaces never collide. Where `path` is defined the route is that
 * same list of slot keys, so a pod key reached by slot keys alone is what it was.
 */
export type PlacementRoute = readonly RouteHop[];

/**
 * The pod key of one Workspace (ADR-0059): its registered workflow and the placement route to its
 * `workspace()` (`PlacementRoute`) — what `jr2 up` reads off the walk and the run host off the live
 * actor (`actorRoute`), so both name one pod alike. Every Workspace has a route of its own, an
 * inline-invoked one included, so two Workspaces never share a key. A digest, so it is a name a
 * Secret and a ConfigMap key can carry; `ws-` keeps it apart from the Instance Harness's.
 */
export function workspaceHeldPod(at: { workflow: string; route: PlacementRoute }): string {
  const key = JSON.stringify([at.workflow, at.route]);
  return `ws-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

/**
 * The names a provider claims for a pod (ADR-0059): the `secrets` entries that are a known model key
 * the provider of one of `models` reads, and the custom provider's key when an Agent there names
 * that provider. A model key is claimed by the PROVIDER — the Agent names its model, jr2 knows which
 * key that provider reads — so it is not listed under a `workspace()`'s `secrets`.
 */
export function providerClaims(config: JR2Config, models: readonly string[]): string[] {
  const providers = new Set(models.map((m) => m.split("/")[0] ?? ""));
  const claims = (config.secrets ?? [])
    .filter((s) => MODEL_KEYS[s.name]?.providers.some((p) => providers.has(p)))
    .map((s) => s.name);
  const custom = config.harness?.provider;
  if (custom?.apiKey && providers.has(custom.id)) claims.push(PROVIDER_KEY_NAME);
  return claims;
}

/** The Stand-in of a Held secret, `jr2-held-<NAME>` (ADR-0059): public, and the same in each pod. The Custodian's
 * `proxy` swaps it for the value toward the secret's hosts alone. */
export function standIn(name: string): string {
  return `jr2-held-${name}`;
}

/** An auth scheme: a token of RFC 7235, which `proxy` checks too (packages/custodian/internal/proxy). */
const AUTH_SCHEME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/** The longest auth scheme that a Held secret may state. */
const AUTH_SCHEME_MAX = 64;

/** The request headers a Stand-in is swapped in when a held secret names none — the four places a
 * model API carries its key: `Authorization: Bearer` (OpenAI-compatible, `ANTHROPIC_AUTH_TOKEN`),
 * `x-api-key` (Anthropic), `x-goog-api-key` (Gemini), `api-key` (Azure). */
export const DEFAULT_CREDENTIAL_HEADERS: readonly string[] = [
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
];

/** Headers the Custodian treats as a credential on every bound host, whether a secret names them or
 * not: one that is not the product of a swap is stripped, and one sent twice is refused. */
export const CREDENTIAL_HEADERS: readonly string[] = [...DEFAULT_CREDENTIAL_HEADERS, "proxy-authorization"];

/** The env var the custom provider's key rides as (ADR-0018) — held since ADR-0059, and the kit's. */
export const PROVIDER_KEY_NAME = "JR2_PROVIDER_API_KEY";

/** The trust variables (ADR-0059, ADR-0084): each one tells a program which CA to trust, or turns its
 * TLS check off (`NODE_TLS_REJECT_UNAUTHORIZED`). jr2 sets most of them in a Sandbox's container (the
 * operator's `trustEnv`). Neither a held secret (R2) nor `harness.env` (R11) may
 * choose them. packages/operator/testdata/reserved-env.json is the one table of jr2's own env names; a test
 * compares this list with its role `trust`. */
export const MECHANISM_ENV: readonly string[] = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "CARGO_HTTP_CAINFO",
  "PIP_CERT",
  "DENO_CERT",
  "AWS_CA_BUNDLE",
  "UV_NATIVE_TLS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
];

/** The proxy variables (ADR-0084): each call of the Harness goes to the Custodian's `proxy` on the
 * pod's loopback, and jr2 sets none of them. Neither a held secret (R2) nor `harness.env` (R11) may choose them: a proxy would send the
 * Harness's requests to a host that the Custodian carries as one more Tunneled host, never through
 * its swap, and the Harness removes each one from a confined child's env. The list holds the
 * upper-case form of each one; {@link isProxyEnv} is the check, in any ASCII case. */
export const PROXY_ENV: readonly string[] = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "NODE_USE_ENV_PROXY",
];

/** True for a proxy variable in any ASCII case (`https_proxy`, `Https_Proxy`): programs read these
 * names in more than one case (curl the lower-case form, Python's urllib each case), so a check of
 * two cases would let a third through. */
export function isProxyEnv(name: string): boolean {
  return PROXY_ENV.includes(name.replace(/[a-z]/g, (c) => c.toUpperCase()));
}

/** The variables that make node, OpenSSL, glibc or ld.so load code from a path, and the one that makes
 * node write files to a path (`NODE_V8_COVERAGE`) (ADR-0076). No held secret (R2) and no name of
 * `harness.env` (R11) takes one: the Harness process loads no code from, and writes nothing to, a
 * path that its env names. packages/operator/testdata/reserved-env.json is the one table of jr2's own env
 * names; a test compares this list with its role `loader`. */
export const LOADER_ENV: readonly string[] = [
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_COMPILE_CACHE",
  "NODE_REPL_EXTERNAL_MODULE",
  "OPENSSL_CONF",
  "OPENSSL_CONF_INCLUDE",
  "OPENSSL_MODULES",
  "OPENSSL_ENGINES",
  "GCONV_PATH",
  "NODE_V8_COVERAGE",
];

/**
 * Why a name of the `harness` container's env from the user — a name of `harness.env`, or a key that
 * `harness.envFrom` loads, with its prefix — is jr2's (R11, ADR-0059, ADR-0076), or undefined when
 * the user may set it. These names reach the `harness` container of each Custodian and the check
 * container of the provider check pod, and never the Sandbox. A known model key is R1's.
 */
export function harnessEnvNameFault(name: string): string | undefined {
  if (name.startsWith("JR2_")) return "JR2_ names are jr2's own, and the Harness takes them from jr2 alone (ADR-0076)";
  if (MECHANISM_ENV.includes(name)) {
    return (
      "a trust variable, which is jr2's own: the Harness trusts no CA, because each of its calls goes to the " +
      "Custodian's proxy on the pod's loopback. Put a private CA in harness.caBundle (ADR-0059)"
    );
  }
  if (isProxyEnv(name)) {
    return (
      "a proxy variable, and the Harness has no proxy: each call goes to the Custodian's proxy, which sends nothing " +
      "on to another proxy (ADR-0059, ADR-0084)"
    );
  }
  if (LOADER_ENV.includes(name)) {
    return "a variable that loads code from a path into the Harness process, which loads none (ADR-0076)";
  }
  if (name === "HOME" || name === "PATH") return "which the Harness process keeps as its own (ADR-0076)";
  return undefined;
}

/** The names that jr2 sets in the `sandbox` container of each Sandbox (ADR-0060, ADR-0076): the role
 * `container` of packages/operator/testdata/reserved-env.json; a test compares the two. */
export const CONTAINER_ENV: readonly string[] = ["PATH", "HOME", "OMP_NUM_THREADS", "PYTHON_CPU_COUNT", "GOMAXPROCS"];

/**
 * Why a name of the `sandbox` container's env from the user — a name of `sandbox.env`, or a key that
 * `sandbox.envFrom` loads, with its prefix — is jr2's (ADR-0059, ADR-0076), or undefined when the
 * user may set it. They are the names that the operator refuses in a Workspace's env (its
 * `reservedEnv`): each `JR2_` name, and the roles trust, proxy, loader and container. A known model
 * key and a Held secret's name are refused apart.
 */
export function sandboxEnvNameFault(name: string): string | undefined {
  if (name.startsWith("JR2_")) return "JR2_ names are jr2's own, and the guest agent takes them from jr2 alone";
  if (MECHANISM_ENV.includes(name)) {
    return "a trust variable, which jr2 sets in the Sandbox to the Sandbox's CA. Put a private CA in harness.caBundle";
  }
  if (isProxyEnv(name)) {
    return (
      "a proxy variable, and a Sandbox has no proxy: each connection goes to the Custodian's proxy, which sends " +
      "nothing on to another proxy. Give each host an Egress entry (ADR-0084)"
    );
  }
  if (LOADER_ENV.includes(name)) return "a variable that loads code from a path, which jr2 keeps as its own";
  if (CONTAINER_ENV.includes(name)) return "which jr2 sets in the Sandbox's container (ADR-0060, ADR-0076)";
  return undefined;
}

/** The names that no held secret may take (R2): its Stand-in is an env value of that name in the
 * Agent's domain (ADR-0059). They are the trust and the proxy variables, the variables that load
 * code (`LOADER_ENV`), the ones jr2 sets in a Sandbox's container (`PATH`, `HOME`, the CPU hints),
 * and the ones the Harness sets in the domain's env. A `JR2_` name is the kit's too. They are each
 * name of packages/operator/testdata/reserved-env.json, which the operator's converge and the Harness refuse
 * as well; a test compares the two. A held secret's name has no lower-case letter, so the upper-case
 * form of a proxy variable is each form that it can take. */
export const RESERVED_HELD_ENV: readonly string[] = [
  ...MECHANISM_ENV,
  ...PROXY_ENV,
  ...LOADER_ENV,
  ...CONTAINER_ENV,
  "TMPDIR",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
];

/** The Held secrets that `jr2 up` resolved (`heldSecretsOf`): the converged facts of each Custodian
 * read their bindings from it. Values never appear here. */
export type HeldManifest = { version: 1; secrets: HeldBinding[] };

/** One held secret, normalized. */
export type HeldBinding = {
  /** The env var; the Harness sees `standIn(name)`. */
  name: string;
  /** A literal lands in its pod's `jr2-held-secrets-<pod>` Secret under `name`; a `secret` is the user's own
   * Secret, mounted by reference so a rotation reaches new pods without a `jr2 up`. */
  source: { kind: "literal" } | { kind: "secret"; secret: string; key: string };
  /** `leaf` is the file stem of this host's certificate in `jr2-held-tls` (`leafStem`). */
  hosts: HeldHost[];
  headers: string[];
  paths?: string[];
  /** The one scheme that the Custodian swaps for it, in place of the token schemes and the bare
   * Stand-in (ADR-0059). Absent: the token schemes and the bare Stand-in. */
  scheme?: string;
  /** It rides a Basic pair (an http Effect's `basic` auth): a request to its host with
   * no credential gets 401 with `WWW-Authenticate: Basic`, so git sends its helper's pair. */
  basic?: true;
};

export type HeldHost = { host: string; port: number; leaf: string };

/**
 * The file stem of one bound `host:port`'s leaf certificate: 16 hex characters of its sha-256.
 * One leaf per target, because the Custodian selects the leaf by CONNECT target — and a change to
 * one host leaves the others' leaves alone.
 */
export function leafStem(host: string, port: number): string {
  return createHash("sha256").update(`${host}:${port}`).digest("hex").slice(0, 16);
}

/** The inputs `heldSecretsOf` cannot compute: what the cluster holds, read by `jr2 up`. */
export type HeldLookups = {
  /** The key NAMES (never the values) of each Secret and ConfigMap `harness.envFrom` names, by
   * `secret/<name>` or `configmap/<name>` — R1 refuses a known model key among them, and R11 a name
   * of jr2's. */
  envFromKeys?: ReadonlyMap<string, readonly string[]>;
  /** The key names of a Secret a `valueFrom.secretKeyRef` names, or undefined when it does not
   * exist in the namespace (R10). */
  secretKeys?: (name: string) => readonly string[] | undefined;
  /** The length in characters of one key's value in a Secret a `valueFrom.secretKeyRef` names —
   * never the value — or undefined when it is not known. An Effect secret shorter than 8 characters
   * is refused by it as a literal is (ADR-0068). */
  valueLength?: (name: string, key: string) => number | undefined;
  /** Every model specifier a carried Agent definition names (`anthropic/claude-sonnet-4-6`) — R9's
   * evidence that a provider's turns will reach its host. */
  models?: readonly string[];
};

/** `heldSecretsOf`'s answer: every claimed binding, the literal values (host-side only — each goes
 * into the `jr2-held-secrets-<pod>` Secret of a pod that claims it and nowhere else), and what
 * `jr2 up` should warn about. */
export type HeldResolution = {
  manifest: HeldManifest;
  values: Record<string, string>;
  warnings: string[];
};

const NAME = /^[A-Z_][A-Z0-9_]*$/;
/** A variable name that a shell can read: the operator's `envName` (converged.go). */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * Refuse the first entry of one tier's env (`harness` or `sandbox`) whose shape the operator refuses
 * at converge: an `env` entry with not exactly one of a `value` and a `valueFrom` (a `value` read
 * from an unset `process.env` name is none), a name that is not a variable name or that is set two
 * times, and an `envFrom` source that names not exactly one Secret or ConfigMap, or whose prefix is
 * no start of a variable name (ADR-0059, ADR-0076).
 */
function checkEnvShape(
  tier: "harness" | "sandbox",
  source: {
    env?: readonly (HarnessEnvVar | SandboxEnvVar)[];
    envFrom?: readonly { prefix?: string; secretRef?: unknown; configMapRef?: unknown }[];
  },
): void {
  const seen = new Set<string>();
  for (const [i, v] of (source.env ?? []).entries()) {
    const at = `${tier}.env[${i}]`;
    if (typeof v.name !== "string" || !ENV_NAME.test(v.name)) {
      throw new Error(`${at}.name ${JSON.stringify(v.name)} is not a variable name: write [A-Za-z_][A-Za-z0-9_]*`);
    }
    if (seen.has(v.name)) throw new Error(`${at}.name ${v.name} is set two times — drop one entry`);
    seen.add(v.name);
    const hasValue = v.value !== undefined;
    const hasRef = v.valueFrom !== undefined;
    if (hasValue && hasRef) {
      throw new Error(`${at} (${v.name}) has a value and a valueFrom — write one of them (ADR-0059)`);
    }
    if (!hasValue && !hasRef) throw new Error(`${at}.value is empty — set ${v.name} in .env (ADR-0059)`);
  }
  for (const [i, ref] of (source.envFrom ?? []).entries()) {
    const at = `${tier}.envFrom[${i}]`;
    if ((ref.secretRef === undefined) === (ref.configMapRef === undefined)) {
      throw new Error(`${at} names no Secret and no ConfigMap, or both — name one: { secretRef: { name } }`);
    }
    if (ref.prefix !== undefined && ref.prefix !== "" && !ENV_NAME.test(ref.prefix)) {
      throw new Error(`${at}.prefix ${ref.prefix} is no start of a variable name: write [A-Za-z_][A-Za-z0-9_]*`);
    }
  }
}
const HEADER_TOKEN = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;
const FRAMING_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "te",
  "trailer",
  "keep-alive",
  "cookie",
]);

/** The kinds of `valueFrom` that an entry of `harness.env` or `sandbox.env` takes (ADR-0059). The
 * operator takes the same kinds (converged.go, `valueFromKinds`). */
export const VALUE_FROM_KINDS = ["secretKeyRef", "configMapKeyRef", "fieldRef", "resourceFieldRef"] as const;

/**
 * Normalize the Held secrets — the entries of the `secrets` list some pod claims, and the implicit
 * `JR2_PROVIDER_API_KEY` when one claims it (`claimed`, from secret-placement.ts) — into bindings, or
 * throw the FIRST refusal. Every message names the config path and never a value, and says what to
 * write instead — the `checkGit` style. An entry no pod claims is not this function's: `hosts`,
 * `headers` and `paths` are the binding, never the placement, so R5 fires only for a claimed one.
 */
export function heldSecretsOf(
  config: JR2Config,
  claimed: ReadonlySet<string>,
  lookups: HeldLookups = {},
): HeldResolution {
  const harness = config.harness ?? {};
  const warnings: string[] = [];
  const env = harness.env ?? [];

  // R7 and R8 first: the catalog and the provider decide the effective hosts every default reads.
  const { catalogHosts, serverHosts } = hostSourcesOf(config, claimed);

  // The shape of each tier's entries (ADR-0059, ADR-0076), which the operator checks again at converge:
  // a literal `value` goes into the tier's Secret by the entry's name, so an entry with no value would
  // name a key that the Secret does not hold, and its container would not start.
  checkEnvShape("harness", harness);
  checkEnvShape("sandbox", config.sandbox ?? {});

  // jr2's own names first (ADR-0076): a `JR2_` name of `harness.env`, and each name of jr2's among
  // the keys that `harness.envFrom` loads, as the kubelet writes them (`prefix` first). The other
  // names of `harness.env` are R11's, below.
  for (const [i, v] of env.entries()) {
    if (v.name.startsWith("JR2_")) {
      throw new Error(
        `harness.env[${i}] sets ${v.name}: ${harnessEnvNameFault(v.name)}. Name the env var your program reads.`,
      );
    }
  }
  for (const [i, ref] of (harness.envFrom ?? []).entries()) {
    if (ref.prefix !== undefined && ref.prefix.startsWith("JR2_")) {
      throw new Error(
        `harness.envFrom[${i}].prefix ${ref.prefix} makes names of jr2's own: JR2_ names are jr2's, and the Harness ` +
          "takes them from jr2 alone (ADR-0076). Give the source another prefix.",
      );
    }
    const lookup = ref.secretRef
      ? `secret/${ref.secretRef.name}`
      : ref.configMapRef
        ? `configmap/${ref.configMapRef.name}`
        : "";
    for (const key of (lookups.envFromKeys?.get(lookup) ?? []).map((k) => (ref.prefix ?? "") + k)) {
      const fault = harnessEnvNameFault(key);
      if (fault === undefined) continue;
      const where = ref.secretRef ? `Secret "${ref.secretRef.name}"` : `ConfigMap "${ref.configMapRef?.name}"`;
      throw new Error(
        `harness.envFrom[${i}] loads ${where}, which carries ${key}, ${fault}. ` +
          "Drop the key, or give the source a prefix.",
      );
    }
  }

  // The Sandbox's tier (ADR-0059, ADR-0076): `sandbox.env` and each key that `sandbox.envFrom` loads
  // take the names that a Workspace's env takes (the operator's `reservedEnv`), and no model key: the
  // Agent reads each value of the Sandbox, so a model key is held instead.
  const sandbox = config.sandbox ?? {};
  const sandboxEnv = sandbox.env ?? [];
  const sourceKeys = (ref: { prefix?: string; secretRef?: { name: string }; configMapRef?: { name: string } }) => {
    const lookup = ref.secretRef
      ? `secret/${ref.secretRef.name}`
      : ref.configMapRef
        ? `configmap/${ref.configMapRef.name}`
        : "";
    const where = ref.secretRef ? `Secret "${ref.secretRef.name}"` : `ConfigMap "${ref.configMapRef?.name}"`;
    // The env var names, as the kubelet writes them: `prefix` first.
    return { where, keys: (lookups.envFromKeys?.get(lookup) ?? []).map((k) => (ref.prefix ?? "") + k) };
  };
  for (const [i, v] of sandboxEnv.entries()) {
    const fault = sandboxEnvNameFault(v.name);
    if (fault !== undefined) throw new Error(`sandbox.env[${i}] sets ${v.name}, ${fault}. Drop the entry.`);
    if (v.name in MODEL_KEYS) {
      throw new Error(
        `sandbox.env[${i}] sets ${v.name}, a model key, and the Agent reads each value of the Sandbox — hold it ` +
          `instead: secrets: [${heldLine(v)}] (ADR-0059)`,
      );
    }
  }
  for (const [i, ref] of (sandbox.envFrom ?? []).entries()) {
    if (ref.prefix !== undefined && ref.prefix.startsWith("JR2_")) {
      throw new Error(
        `sandbox.envFrom[${i}].prefix ${ref.prefix} makes names of jr2's own: JR2_ names are jr2's (ADR-0076). ` +
          "Give the source another prefix.",
      );
    }
    const { where, keys } = sourceKeys(ref);
    for (const key of keys) {
      const fault = sandboxEnvNameFault(key);
      if (fault !== undefined) {
        throw new Error(
          `sandbox.envFrom[${i}] loads ${where}, which carries ${key}, ${fault}. Drop the key, or give the source a prefix.`,
        );
      }
      if (key in MODEL_KEYS) {
        throw new Error(
          `sandbox.envFrom[${i}] loads ${where}, which carries ${key} — a model key, and the Agent reads each value ` +
            "of the Sandbox. Hold it " +
            `instead: secrets: [{ name: "${key}", valueFrom: { secretKeyRef: { name: "${ref.secretRef?.name ?? "<secret>"}", key: "${key}" } } }], ` +
            `and drop the key from that ${ref.secretRef ? "Secret" : "ConfigMap"} (ADR-0059)`,
        );
      }
    }
  }

  // R1: a known model key. The Harness holds Stand-ins only, and the key is held instead (ADR-0059).
  for (const [i, v] of env.entries()) {
    if (!(v.name in MODEL_KEYS)) continue;
    throw new Error(
      `harness.env[${i}] sets ${v.name}, a model key, and the Harness holds Stand-ins only — hold it ` +
        `instead: secrets: [${heldLine(v)}] (ADR-0059)`,
    );
  }
  for (const [i, ref] of (harness.envFrom ?? []).entries()) {
    const lookup = ref.secretRef
      ? `secret/${ref.secretRef.name}`
      : ref.configMapRef
        ? `configmap/${ref.configMapRef.name}`
        : "";
    // The env var names, as the kubelet writes them: `prefix` first.
    const keys = (lookups.envFromKeys?.get(lookup) ?? []).map((key) => (ref.prefix ?? "") + key);
    const known = keys.find((key) => key in MODEL_KEYS);
    if (known === undefined) continue;
    const where = ref.secretRef ? `Secret "${ref.secretRef.name}"` : `ConfigMap "${ref.configMapRef?.name}"`;
    throw new Error(
      `harness.envFrom[${i}] loads ${where}, which carries ${known} — a model key, and the Harness holds Stand-ins ` +
        "only. Hold it " +
        `instead: secrets: [{ name: "${known}", valueFrom: { secretKeyRef: { name: "${ref.secretRef?.name ?? "<secret>"}", key: "${known}" } } }], ` +
        `and drop the key from that ${ref.secretRef ? "Secret" : "ConfigMap"} (ADR-0059)`,
    );
  }
  for (const v of env) {
    if (SIGNING_CREDENTIALS.includes(v.name)) {
      warnings.push(
        `harness.env sets ${v.name}: a signing credential cannot be held (a Stand-in cannot be swapped into a ` +
          "signature), so the `harness` container of the Custodian holds the credential itself — route the provider through a gateway " +
          "that holds it, and hold the gateway's key instead (ADR-0059)",
      );
    }
  }

  const entries: Entry[] = claimedEntriesOf(config, claimed);

  // R2, for the user's own entries — before the implicit one joins them.
  for (const e of entries) {
    if (!NAME.test(e.name)) {
      throw new Error(`${e.at}.name "${e.name}" is not an env var name ([A-Z_][A-Z0-9_]*) (ADR-0059)`);
    }
    if (e.name.startsWith("JR2_") || RESERVED_HELD_ENV.includes(e.name)) {
      throw new Error(
        `${e.at}.name ${e.name} is the kit's — JR2_ names, the proxy and trust variables, LD_PRELOAD and the ` +
          "names of the Agent's own env (PATH, HOME, TMPDIR, the CPU hints, git's system config) belong to the " +
          "mechanism (ADR-0059). Name the env var your client reads.",
      );
    }
  }

  // The custom provider's key: held since ADR-0059, bound to its own endpoint.
  const provider = providerEntryOf(config, claimed);
  if (provider) entries.push(provider);

  // R11: the trust, proxy and loader variables and HOME are jr2's: the Harness process takes no CA, no
  // proxy, no code from a path and no HOME from the user (ADR-0059, ADR-0076).
  for (const [i, v] of env.entries()) {
    const fault = harnessEnvNameFault(v.name);
    if (fault !== undefined) throw new Error(`harness.env[${i}] sets ${v.name}, ${fault}. Drop the entry.`);
  }

  const envNames = new Set(env.map((v) => v.name));
  const seen = new Set<string>();
  const values: Record<string, string> = {};
  const secrets: HeldBinding[] = [];
  for (const e of entries) {
    // R3
    if (seen.has(e.name)) throw new Error(`${e.at}.name ${e.name} is held twice — one env var, one meaning (ADR-0059)`);
    seen.add(e.name);
    if (envNames.has(e.name)) {
      throw new Error(
        `${e.at}.name ${e.name} is also set by harness.env — drop that entry; the Harness sees the Stand-in (ADR-0059)`,
      );
    }
    // The Stand-in of a Held secret is an env value of its name in the `sandbox` container of a
    // Sandbox whose `workspace()` grants it (ADR-0059): `sandbox.env` and `sandbox.envFrom` take no
    // such name.
    const inSandboxEnv = sandboxEnv.findIndex((v) => v.name === e.name);
    if (inSandboxEnv >= 0) {
      throw new Error(
        `${e.at}.name ${e.name} is also set by sandbox.env[${inSandboxEnv}] — drop that entry; a Sandbox that the ` +
          "secret is granted to holds its Stand-in under that name (ADR-0059)",
      );
    }
    for (const [i, ref] of (sandbox.envFrom ?? []).entries()) {
      const { where, keys } = sourceKeys(ref);
      if (!keys.includes(e.name)) continue;
      throw new Error(
        `${e.at}.name ${e.name} is also a key that sandbox.envFrom[${i}] loads from ${where} — a Sandbox that the ` +
          "secret is granted to holds its Stand-in under that name. Drop the key, or give the source a prefix (ADR-0059)",
      );
    }

    // R4
    const source = sourceOf(e, lookups);
    if (source.kind === "literal") values[e.name] = e.value as string;

    // R6. An MCP server's secret with no binding goes in `authorization` alone (ADR-0079): the
    // Harness sends `Authorization: Bearer <Stand-in>`.
    const mcpDefault = e.hosts === undefined && e.headers === undefined && serverHosts.has(e.name);
    const headers = [...(e.headers ?? (mcpDefault ? ["authorization"] : DEFAULT_CREDENTIAL_HEADERS))];
    const seenHeader = new Set<string>();
    for (const [j, header] of headers.entries()) {
      if (!HEADER_TOKEN.test(header) || FRAMING_HEADERS.has(header) || header.startsWith("proxy-")) {
        throw new Error(
          `${e.at}.headers[${j}] "${header}" cannot carry a held secret — a lowercase header name that does not ` +
            "frame or route the request (not host, content-length, transfer-encoding, connection, upgrade, te, " +
            "trailer, keep-alive, cookie, proxy-*) (ADR-0059)",
        );
      }
      if (seenHeader.has(header)) throw new Error(`${e.at}.headers lists "${header}" twice (ADR-0059)`);
      seenHeader.add(header);
    }
    // R6 for an MCP server's secret (ADR-0079): the Harness sends its Stand-in in `authorization`
    // alone, so a binding without that header removes it on each call.
    for (const s of serverHosts.get(e.name) ?? []) {
      if (headers.includes("authorization")) break;
      throw new Error(
        `${e.at}.headers leaves out "authorization", where the Harness sends the Stand-in of ${e.name} to ` +
          `mcp.${s.server}.url — each call of that server would arrive with no credential. Add it, or drop headers ` +
          "to take that default (ADR-0059, ADR-0079)",
      );
    }

    // R12
    const paths = e.paths === undefined ? undefined : [...e.paths];
    for (const [j, path] of (paths ?? []).entries()) {
      if (!/^\/[A-Za-z0-9._~!$&'()*+,=:@%/-]*$/.test(path) || path.includes("..") || /%2e|%2f|%5c/i.test(path)) {
        throw new Error(
          `${e.at}.paths[${j}] "${path}" must start with "/" and hold no "..", ";", "%2e", "%2f" or "%5c" — a prefix the ` +
            "request could step around is no prefix (ADR-0059)",
        );
      }
    }
    // R12 for an MCP server's secret (ADR-0079): every call goes to the url's path, so `paths` must
    // cover it, by the prefix rule the Custodian applies.
    for (const s of serverHosts.get(e.name) ?? []) {
      if (paths === undefined || paths.some((p) => pathCovers(p, s.path))) continue;
      throw new Error(
        `${e.at}.paths does not cover ${s.path}, the path of mcp.${s.server}.url, whose secret ${e.name} is — ` +
          `each call of that server would be refused with 403. Add "${s.path}", or drop paths (ADR-0059, ADR-0079)`,
      );
    }

    // R6 for a stated scheme: the one form that the Custodian swaps (ADR-0059), by the rule that
    // `proxy` checks at its load.
    if (e.scheme !== undefined) {
      if (!AUTH_SCHEME.test(e.scheme) || e.scheme.length > AUTH_SCHEME_MAX) {
        throw new Error(
          `${e.at}.scheme ${JSON.stringify(e.scheme)} is not an auth scheme — a token of at most ${AUTH_SCHEME_MAX} ` +
            "letters, digits and !#$%&'*+.^_`|~- (RFC 7235), which the Custodian swaps in place of the token schemes " +
            "and the bare Stand-in (ADR-0059)",
        );
      }
      if (e.scheme.toLowerCase() === "basic") {
        throw new Error(
          `${e.at}.scheme ${JSON.stringify(e.scheme)} is Basic, whose credential is a pair the Custodian does not ` +
            "make from a Held secret — drop scheme, or name the scheme that the host takes (ADR-0059)",
        );
      }
      // For an MCP server's secret (ADR-0079): the Harness sends `Bearer <Stand-in>`, and the
      // Custodian swaps the stated scheme alone, so another scheme removes the header on each call.
      for (const s of serverHosts.get(e.name) ?? []) {
        if (e.scheme.toLowerCase() === "bearer") break;
        throw new Error(
          `${e.at}.scheme ${JSON.stringify(e.scheme)} is not Bearer, the scheme in which the Harness sends the ` +
            `Stand-in of ${e.name} to mcp.${s.server}.url — the Custodian would not swap it, and each call of that ` +
            "server would arrive with no credential. Drop scheme, or state Bearer (ADR-0059, ADR-0079)",
        );
      }
    }

    // R5 (+ the §3.4 default and R9)
    const hosts = boundHostsOf(e, catalogHosts, lookups.models ?? [], serverHosts.get(e.name) ?? []);
    secrets.push({
      name: e.name,
      source,
      hosts: hosts.map((t) => ({ ...t, leaf: leafStem(t.host, t.port) })),
      headers,
      ...(paths ? { paths } : {}),
      ...(e.scheme !== undefined ? { scheme: e.scheme } : {}),
    });
  }

  // R13: a held value the `harness` container is also handed, under any name, is not held — `env`
  // wins only a same-name collision (R3), so the Stand-in cannot cover it under another name. The
  // value of each entry of `secrets` is held, by a Custodian's `proxy` or an Effector (ADR-0068),
  // whether or not a Harness claims it, and so is each Secret that a `git.credentials` entry names
  // (ADR-0051). The kit's own Secrets and ConfigMaps are never the Harness's.
  const gitHolder = (secret: string): string | undefined => {
    const entry = (config.git?.credentials ?? []).find((c) => gitCredentialSecrets(c).includes(secret));
    return entry === undefined ? undefined : `the git.credentials entry "${entry.match}"`;
  };
  // The holder of a held value, and whether it is a git.credentials entry: a git credential is the
  // Repo cache's and the Effector's alone, so it cannot be granted to a workspace() instead.
  const heldBy = (secret: string, key?: string): { by: string; git: boolean } | undefined => {
    const name =
      secrets.find(
        (b) => b.source.kind === "secret" && b.source.secret === secret && (key === undefined || b.source.key === key),
      )?.name ??
      (config.secrets ?? []).find(
        (e) => e.valueFrom?.secretKeyRef.name === secret && (key === undefined || e.valueFrom.secretKeyRef.key === key),
      )?.name;
    if (name !== undefined) return { by: name, git: false };
    const git = gitHolder(secret);
    return git === undefined ? undefined : { by: git, git: true };
  };
  const GIT_FIX = "the Repo cache and the Effector alone use a git credential (ADR-0051, ADR-0059)";
  // Each literal of `secrets`, by its name: the claimed ones (`values`), then the others.
  const literals: Record<string, string> = { ...values };
  for (const e of config.secrets ?? []) {
    if (e.value !== undefined && e.value !== "" && literals[e.name] === undefined) literals[e.name] = e.value;
  }
  // R13 for each tier (ADR-0059, ADR-0076): a held value, and a Secret or a ConfigMap of the kit's,
  // reach the Harness and the Sandbox under no name.
  const tiers = [
    { tier: "harness", source: harness, reader: "the Harness", whose: "the Harness's" },
    { tier: "sandbox", source: sandbox, reader: "the Agent", whose: "the Sandbox's" },
  ] as const;
  for (const { tier, source, reader, whose } of tiers) {
    const fix =
      tier === "harness"
        ? "the Harness holds Stand-ins only (ADR-0059)"
        : "grant the secret to the workspace() instead (ADR-0059)";
    for (const [i, v] of (source.env ?? []).entries()) {
      // A `valueFrom` reads a Secret, a ConfigMap or a field of the pod, and no other source: a
      // `fileKeyRef` reads a file of a volume of the pod, and each volume of the pod is jr2's.
      if (v.valueFrom !== undefined) {
        const kinds = Object.keys(v.valueFrom);
        if (kinds.length !== 1 || !(VALUE_FROM_KINDS as readonly string[]).includes(kinds[0]!)) {
          throw new Error(
            `${tier}.env[${i}] (${v.name}) has valueFrom { ${kinds.join(", ")} }: write exactly one of ` +
              `${VALUE_FROM_KINDS.join(", ")}. The pod's volumes are jr2's (ADR-0059)`,
          );
        }
      }
      const from = v.valueFrom as
        | { secretKeyRef?: { name?: string; key?: string }; configMapKeyRef?: { name?: string } }
        | undefined;
      const ref = from?.secretKeyRef;
      if (ref?.name !== undefined && isKitSecret(ref.name)) {
        throw new Error(
          `${tier}.env[${i}] (${v.name}) reads Secret "${ref.name}", which is the kit's and never ${whose}. ` +
            "Drop the entry (ADR-0059)",
        );
      }
      const cm = from?.configMapKeyRef?.name;
      if (cm !== undefined && isKitConfigMap(cm)) {
        throw new Error(
          `${tier}.env[${i}] (${v.name}) reads ConfigMap "${cm}", which is the kit's and never ${whose}. ` +
            "Drop the entry (ADR-0059)",
        );
      }
      const held = ref?.name !== undefined ? heldBy(ref.name, ref.key) : undefined;
      if (held !== undefined) {
        throw new Error(
          `${tier}.env[${i}] reads key "${ref!.key}" of Secret "${ref!.name}", which ${held.by} holds — ${reader} ` +
            `would ${tier === "harness" ? "hold" : "read"} the value as ${v.name}. Drop the entry; ` +
            (held.git ? GIT_FIX : fix),
        );
      }
      const same = v.value !== undefined ? Object.keys(literals).find((n) => literals[n] === v.value) : undefined;
      if (same !== undefined) {
        throw new Error(
          `${tier}.env[${i}] (${v.name}) is set to the value ${same} holds — ${reader} would ` +
            `${tier === "harness" ? "hold" : "read"} the value. Drop the entry; ${fix}`,
        );
      }
    }
    for (const [i, ref] of (source.envFrom ?? []).entries()) {
      const cm = ref.configMapRef?.name;
      if (cm !== undefined && isKitConfigMap(cm)) {
        throw new Error(
          `${tier}.envFrom[${i}] loads ConfigMap "${cm}", which is the kit's and never ${whose}. ` +
            "Drop the entry (ADR-0059)",
        );
      }
      const secret = ref.secretRef?.name;
      if (secret === undefined) continue;
      if (isKitSecret(secret)) {
        throw new Error(
          `${tier}.envFrom[${i}] loads Secret "${secret}", which is the kit's and never ${whose}. ` +
            "Drop the entry (ADR-0059)",
        );
      }
      const held = heldBy(secret);
      if (held !== undefined) {
        throw new Error(
          `${tier}.envFrom[${i}] loads Secret "${secret}", which ${held.by} holds — ${reader} would ` +
            `${tier === "harness" ? "hold" : "read"} the value. ` +
            (held.git
              ? `Drop the entry; ${GIT_FIX}`
              : `Move the held key to a Secret ${tier}.envFrom does not load (ADR-0059)`),
        );
      }
    }
  }

  return { manifest: { version: 1, secrets }, values, warnings };
}

/** One claimed entry of the `secrets` list, by its config path, or the custom provider's key. */
type Entry = {
  at: string;
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef: { name: string; key: string } };
  hosts?: readonly string[];
  headers?: readonly string[];
  paths?: readonly string[];
  scheme?: string;
};

/** The host of each MCP server whose secret a pod claims, by that secret's name. */
type ServerHosts = Map<string, Array<{ server: string; host: string; port: number; path: string }>>;

/** The entries of the `secrets` list that some pod claims, by their config path. */
function claimedEntriesOf(config: JR2Config, claimed: ReadonlySet<string>): Entry[] {
  return (config.secrets ?? []).flatMap((s, i) => (claimed.has(s.name) ? [{ at: `secrets[${i}]`, ...s }] : []));
}

/** R7 and R8: the host of each catalog provider's `baseUrl`, and of the url of each MCP server whose secret a pod
 * claims. Each default host of a Held secret is read from these. */
function hostSourcesOf(
  config: JR2Config,
  claimed: ReadonlySet<string>,
): { catalogHosts: Map<string, string>; serverHosts: ServerHosts } {
  const harness = config.harness ?? {};
  const catalogHosts = new Map<string, string>();
  for (const [id, reach] of Object.entries(harness.catalog ?? {})) {
    if (!MODEL_KEY_PROVIDERS.has(id)) {
      throw new Error(
        `harness.catalog.${id}: "${id}" is not a pi catalog provider jr2 knows a key for — the catalog ids are ` +
          `${[...MODEL_KEY_PROVIDERS].sort().join(", ")} (ADR-0059)`,
      );
    }
    if (harness.provider && harness.provider.id === id) {
      throw new Error(
        `harness.catalog.${id}: "${id}" is also harness.provider.id — a custom provider owns its own baseUrl; ` +
          "rename the custom provider or drop the catalog entry (ADR-0059)",
      );
    }
    const target = httpsTarget(reach.baseUrl);
    if (!target) {
      throw new Error(
        `harness.catalog.${id}.baseUrl must be an https:// URL — the Custodian carries TLS only (ADR-0059). ` +
          'Read it from .env: catalog: { anthropic: { baseUrl: process.env.LITELLM_URL ?? "" } }',
      );
    }
    // An IPv6 host in brackets, so that `parseTarget` reads its port as a port.
    const host = target.host.includes(":") ? `[${target.host}]` : target.host;
    catalogHosts.set(id, target.port === 443 ? host : `${host}:${target.port}`);
  }

  // R7 for an MCP server (ADR-0079): one with a `secret` needs an https url, because the Custodian
  // carries TLS only. Its url's host is the default binding of the secret it names (`hostsOf`).
  const serverHosts: ServerHosts = new Map();
  for (const [server, declared] of Object.entries(config.mcp ?? {})) {
    if (isStdioServer(declared) || declared.secret === undefined || !claimed.has(declared.secret)) continue;
    const target = httpsTarget(declared.url);
    if (!target) {
      throw new Error(
        `mcp.${server}.url must be an https:// URL — the server has a secret, ${declared.secret}, and the Custodian ` +
          "carries TLS only (ADR-0059, ADR-0079). Read it from .env: " +
          `mcp: { "${server}": { url: process.env.${server.toUpperCase().replace(/-/g, "_")}_URL ?? "", secret: "${declared.secret}" } }`,
      );
    }
    const path = new URL(declared.url).pathname || "/";
    serverHosts.set(declared.secret, [...(serverHosts.get(declared.secret) ?? []), { server, ...target, path }]);
  }
  return { catalogHosts, serverHosts };
}

/** The custom provider's key, as an entry, when a pod claims it: held since ADR-0059, bound to its own endpoint. R7:
 * its `baseUrl` is `https://`. */
function providerEntryOf(config: JR2Config, claimed: ReadonlySet<string>): Entry | undefined {
  const provider = config.harness?.provider;
  if (!provider?.apiKey || !claimed.has(PROVIDER_KEY_NAME)) return undefined;
  if (!httpsTarget(provider.baseUrl)) {
    throw new Error(
      "harness.provider.apiKey is set, and harness.provider.baseUrl is not https:// — the key is a held secret " +
        "and the Custodian carries TLS only (ADR-0059). Serve the endpoint over TLS (and name its CA in " +
        "harness.caBundle), or drop apiKey for an endpoint that needs none.",
    );
  }
  return {
    at: "harness.provider.apiKey",
    name: PROVIDER_KEY_NAME,
    value: provider.apiKey,
    hosts: [provider.baseUrl],
    headers: DEFAULT_CREDENTIAL_HEADERS,
  };
}

/**
 * The hosts of each claimed Held secret, checked with no cluster (ADR-0059): R5 (each `hosts` entry, and a default
 * host where one is needed), R7 and R8 (the URLs that a default host is read from), and the one rule of the host of a
 * Held secret (`heldHostFault`), for each way that a secret gets a host: a `hosts` entry, the custom provider's
 * `baseUrl`, a catalog provider's `baseUrl`, and the url of an MCP server. Throws the first refusal. `jr2 up` and
 * `jr2 check` run it before anything is built or applied; `heldSecretsOf` makes the same refusals, with R9 also,
 * because it knows the models that the Agents name.
 */
export function heldHostRefusal(config: JR2Config, claimed: ReadonlySet<string>): void {
  const { catalogHosts, serverHosts } = hostSourcesOf(config, claimed);
  const entries = claimedEntriesOf(config, claimed);
  const provider = providerEntryOf(config, claimed);
  if (provider) entries.push(provider);
  for (const e of entries) boundHostsOf(e, catalogHosts, [], serverHosts.get(e.name) ?? []);
}

/**
 * Why `proxy` refuses `host` (lowercase, no trailing dot, no IPv6 brackets) as a host of a Held secret, or undefined.
 * It is the rule that `proxy` applies at its load (`addSecret` in `packages/custodian/internal/proxy/config.go`): a
 * name of labels of letters, digits, `-` and `_`, each of 1 to 63 characters, at most 253 in all, that is not an
 * address in any spelling (`isAddressLike`, ADR-0084). The Custodian checks the host's certificate against that name,
 * and the Sandbox's CA can name no address.
 */
export function heldHostFault(host: string): "address" | "name" | undefined {
  if (isAddressLike(host)) return "address";
  if (host.length > 253 || !/^[a-z0-9_-]{1,63}(\.[a-z0-9_-]{1,63})*$/.test(host)) return "name";
  return undefined;
}

/** R5, R9 and the rule of `heldHostFault`: where one claimed secret may go, each host checked. The refusal names the
 * config path where the host is written, the secret, the host and what to write. */
function boundHostsOf(
  e: Entry,
  catalogHosts: ReadonlyMap<string, string>,
  models: readonly string[],
  servers: ReadonlyArray<{ server: string; host: string; port: number }>,
): Array<{ host: string; port: number }> {
  const hosts = hostsOf(e, catalogHosts, models, servers);
  for (const t of hosts) {
    const fault = heldHostFault(t.host);
    if (fault === undefined) continue;
    const at = hostOrigin(e, t, catalogHosts, servers);
    const where = t.port === 443 ? t.host : t.host.includes(":") ? `[${t.host}]:${t.port}` : `${t.host}:${t.port}`;
    const why =
      fault === "address"
        ? "which is an address. The Custodian binds a Held secret to a DNS name only, and checks that name " +
          "against the certificate of the host"
        : "which is not a DNS name that the Custodian can bind: labels of letters, digits, - and _, each of 1 to " +
          "63 characters, at most 253 in all";
    throw new Error(`${at.path}: the Held secret ${e.name} would go to ${where}, ${why}. ${at.fix} (ADR-0059)`);
  }
  return hosts;
}

/** Where a bound host is written in the config, and what to write there in its place. */
function hostOrigin(
  e: Entry,
  t: { host: string; port: number },
  catalogHosts: ReadonlyMap<string, string>,
  servers: ReadonlyArray<{ server: string; host: string; port: number }>,
): { path: string; fix: string } {
  const named = "a DNS name that its certificate names";
  if (e.at === "harness.provider.apiKey") {
    return {
      path: "harness.provider.baseUrl",
      fix: `Serve the endpoint at ${named}, or remove harness.provider.apiKey: an endpoint with no key can be an address`,
    };
  }
  if (e.hosts !== undefined) return { path: `${e.at}.hosts`, fix: `Write the host as ${named}` };
  const server = servers.find((s) => s.host === t.host && s.port === t.port);
  if (server !== undefined) {
    return {
      path: `mcp.${server.server}.url`,
      fix: `Serve the server at ${named}, or remove its secret: a server with no secret can be an address`,
    };
  }
  for (const provider of MODEL_KEYS[e.name]?.providers ?? []) {
    const host = catalogHosts.get(provider);
    if (host === undefined) continue;
    return { path: `harness.catalog.${provider}.baseUrl`, fix: `Serve the gateway at ${named}` };
  }
  return { path: `${e.at}.hosts`, fix: `Write the host as ${named}` };
}

/** R4 and R10: exactly one source, and a literal that can ride a header. */
export function sourceOf(
  e: { at: string; name: string; value?: string; valueFrom?: { secretKeyRef: { name: string; key: string } } },
  lookups: HeldLookups,
): HeldBinding["source"] {
  const hasValue = e.value !== undefined;
  if (hasValue === (e.valueFrom !== undefined)) {
    throw new Error(
      `${e.at} needs exactly one of value or valueFrom — ` +
        (hasValue
          ? "not both"
          : `${e.name} has neither, which is what an unset .env variable reads as: set ${e.name} in .env, or ` +
            "reference a Secret with valueFrom: { secretKeyRef: { name, key } }") +
        " (ADR-0059)",
    );
  }
  if (e.valueFrom) {
    const { name, key } = e.valueFrom.secretKeyRef;
    const keys = lookups.secretKeys?.(name);
    if (keys === undefined) {
      throw new Error(
        `${e.at}.valueFrom names Secret "${name}", which does not exist in the instance's namespace — create it ` +
          `first: kubectl create secret generic ${name} --from-literal=${key}=... (ADR-0019, ADR-0059)`,
      );
    }
    if (!keys.includes(key)) {
      throw new Error(`${e.at}.valueFrom names key "${key}" of Secret "${name}", which has no such key (ADR-0059)`);
    }
    return { kind: "secret", secret: name, key };
  }
  const value = e.value as string;
  if (value === "") {
    throw new Error(`${e.at}.value is empty — set ${e.name} in .env (ADR-0059)`);
  }
  if (!/^[\x20-\x7e]+$/.test(value) || value !== value.trim()) {
    throw new Error(
      `${e.at}.value holds a character a header cannot carry (outside printable ASCII) or leading or trailing ` +
        "space — a pasted newline, most likely; the value itself is not shown (ADR-0059)",
    );
  }
  return { kind: "literal" };
}

/** R5 and R9: where one secret may go. A known model key with no `hosts` goes where its provider's
 * calls go — the catalog override's host, else the table's — so the key and the calls read one
 * config and cannot drift. An MCP server's secret with no `hosts` goes to the host of the url of
 * each server that names it (ADR-0079), for the same reason. */
function hostsOf(
  e: { at: string; name: string; hosts?: readonly string[] },
  catalogHosts: ReadonlyMap<string, string>,
  models: readonly string[],
  servers: ReadonlyArray<{ server: string; host: string; port: number }>,
): Array<{ host: string; port: number }> {
  const known = MODEL_KEYS[e.name];
  const effective = new Map<string, string | undefined>();
  for (const provider of known?.providers ?? []) effective.set(provider, catalogHosts.get(provider) ?? known?.host);

  if (e.hosts === undefined && servers.length > 0) {
    const out: Array<{ host: string; port: number }> = [];
    const add = (t: { host: string; port: number }) => {
      if (!out.some((o) => o.host === t.host && o.port === t.port)) out.push({ host: t.host, port: t.port });
    };
    for (const s of servers) add(s);
    // A model key that an MCP server also names keeps its provider's host beside the servers'.
    const defaults = new Set(effective.values());
    const only = defaults.size === 1 ? [...defaults][0] : undefined;
    if (only !== undefined) add(parseTarget(`${e.at}.hosts`, only));
    return out;
  }

  if (e.hosts === undefined || e.hosts.length === 0) {
    const defaults = new Set(effective.values());
    const only = defaults.size === 1 ? [...defaults][0] : undefined;
    if (e.hosts === undefined && only !== undefined) return [parseTarget(`${e.at}.hosts`, only)];
    throw new Error(
      `${e.at}.hosts is ${e.hosts === undefined ? "absent" : "empty"}, and ${e.name} has no single default host — ` +
        'name where the value may go: hosts: ["gateway.example.com"] (ADR-0059)',
    );
  }

  const targets = e.hosts.map((entry, j) => parseTarget(`${e.at}.hosts[${j}]`, entry));
  for (const [provider, host] of effective) {
    if (host === undefined) continue;
    if (!models.some((m) => m.startsWith(`${provider}/`))) continue;
    const want = parseTarget(`${e.at}.hosts`, host);
    if (targets.some((t) => t.host === want.host && t.port === want.port)) continue;
    throw new Error(
      `${e.at}.hosts leaves out ${want.host}${want.port === 443 ? "" : `:${want.port}`}, where pi sends every ` +
        `"${provider}/…" turn an Agent here names — each would arrive with the Stand-in and fail with 401. Add it, ` +
        `or drop hosts to take that default (ADR-0059)`,
    );
  }
  for (const s of servers) {
    if (targets.some((t) => t.host === s.host && t.port === s.port)) continue;
    throw new Error(
      `${e.at}.hosts leaves out ${s.host}${s.port === 443 ? "" : `:${s.port}`}, the host of mcp.${s.server}.url, ` +
        `whose secret ${e.name} is — each call of that server would arrive with the Stand-in and fail with 401. ` +
        "Add it, or drop hosts to take that default (ADR-0059, ADR-0079)",
    );
  }
  return targets;
}

/** Whether the `paths` entry `prefix` lets a request to `path` through: the Custodian's rule — the
 * same path, or `prefix` and then a `/` (or `prefix` ends in `/`). */
function pathCovers(prefix: string, path: string): boolean {
  return path === prefix || (path.startsWith(prefix) && (prefix.endsWith("/") || path.charAt(prefix.length) === "/"));
}

/** An `https://` URL's host and port, or undefined for anything else. */
function httpsTarget(url: string): { host: string; port: number } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) return undefined;
  return { host: normalHost(parsed.hostname), port: parsed.port ? Number(parsed.port) : 443 };
}

/** One `hosts` entry: `host`, `host:port`, `[v6]:port`, or an `https://` URL (R5). */
export function parseTarget(at: string, entry: string): { host: string; port: number } {
  const refuse = (why: string): never => {
    throw new Error(`${at} "${entry}" ${why} — an entry is host, host:port, or an https:// URL (ADR-0059)`);
  };
  if (entry.includes("*")) refuse("holds a wildcard; a binding names exact hosts");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(entry)) {
    if (!/^https:\/\//i.test(entry)) refuse("is not https://; the Custodian carries TLS only");
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      return refuse("is not a URL");
    }
    if (url.username || url.password) refuse("carries userinfo");
    return checkedTarget(refuse, url.hostname, url.port ? Number(url.port) : 443);
  }
  if (/[/?#@\s]/.test(entry)) refuse("has a path, a query or userinfo on a bare host");
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
  if (bracketed) return checkedTarget(refuse, bracketed[1] as string, portOf(refuse, bracketed[2]));
  if (isIP(entry) === 6) return checkedTarget(refuse, entry, 443);
  const [host, port, extra] = entry.split(":");
  if (extra !== undefined) refuse("is not host:port");
  return checkedTarget(refuse, host as string, portOf(refuse, port));
}

function portOf(refuse: (why: string) => never, raw: string | undefined): number {
  if (raw === undefined) return 443;
  if (!/^\d+$/.test(raw)) return refuse("has a port that is not a number");
  return Number(raw);
}

function checkedTarget(refuse: (why: string) => never, rawHost: string, port: number): { host: string; port: number } {
  if (!Number.isInteger(port) || port < 1 || port > 65535) refuse("has a port outside 1–65535");
  const host = normalHost(rawHost);
  // An address passes here, and `boundHostsOf` refuses it with the rule of each host of a Held secret.
  if (isIP(host) === 0 && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host)) {
    refuse("is not a DNS name");
  }
  return { host, port };
}

/** One spelling per host: lowercase, no trailing dot, no IPv6 brackets, IPv6 compressed — the form
 * the Custodian compares a CONNECT target in. */
export function normalHost(raw: string): string {
  const bare = raw
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (isIP(bare) === 6) return new URL(`https://[${bare}]/`).hostname.replace(/^\[|\]$/g, "");
  return bare;
}

/** The `secrets` line R1 hands back, built from the entry it refuses. */
function heldLine(v: HarnessEnvVar | SandboxEnvVar): string {
  const ref = (v.valueFrom as { secretKeyRef?: { name?: string; key?: string } } | undefined)?.secretKeyRef;
  if (ref?.name && ref.key) {
    return `{ name: "${v.name}", valueFrom: { secretKeyRef: { name: "${ref.name}", key: "${ref.key}" } } }`;
  }
  return `{ name: "${v.name}", value: process.env.${v.name} }`;
}
