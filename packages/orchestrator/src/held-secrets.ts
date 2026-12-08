// Held secrets (ADR-0059): credentials the Harness uses and never holds — the entries of the
// `secrets` list that a Harness pod claims: a `workspace()` lists it under `secrets`, or a provider
// an Agent there names reads it (secret-placement.ts places each one, ADR-0068).
//
// The Agent executes code in the Harness container (ADR-0005), so a key in that container's env is
// a key it can take out of the pod. A held secret is not there: the Harness's env carries a
// STAND-IN, and the Custodian — a container of the same pod that the Agent executes nothing in —
// puts the value into requests toward the hosts the secret is bound to, and nowhere else.
//
// This module is the pure half, shared by every seat that needs it:
//
//   heldStandIn(...)     a held secret's Stand-in, minted per pod by the pod's maker — secret
//   standIn(name)        the fetch Stand-in's form — deterministic and public, for that one alone
//   heldSecretsOf(...)   `jr2 up`'s normalization of the claimed entries: every refusal (R1–R13),
//                        every warning, and the engine-neutral bindings each pod's manifest
//                        (`held-<pod>.json`) takes its own from
//
// It runs HOST-SIDE, in `jr2 up`, because only there does the config carry values: in-cluster,
// `process.env` has no `.env`, so a `value` reads `undefined` and a `hosts` entry built from `.env`
// reads `""`. The in-cluster Orchestrator never re-derives any of this. It reads the manifest
// `jr2 up` wrote, per provision, from a mount (the `jr2-images` pattern, ADR-0038).

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { isStdioServer, type JR2Config, type HarnessEnvVar, type SandboxEnvVar } from "./config.ts";
import { MODEL_KEYS, MODEL_KEY_PROVIDERS, SIGNING_CREDENTIALS } from "./model-keys.ts";
import {
  CUSTODIAN_SERVICE,
  HARNESS_ENV_SECRET,
  HELD_CA_SECRET,
  HELD_SECRETS_SECRET,
  HELD_TLS_SECRET,
  INSTANCE_CUSTODIAN_HARNESS_SECRET,
  INSTANCE_EFFECTOR,
  INSTANCE_HARNESS_SERVICE,
  INSTANCE_SECRET,
  SANDBOX_ENV_SECRET,
} from "./names.ts";
import type { PlacementRoute } from "./parts.ts";
import { sign } from "./tokens.ts";
import type { EgressRule } from "./egress.ts";

/** The kit's Secrets no Harness container may read (R13): the Instance token and signing key, each
 * pod's literal held values, the leaves, the CA, and every Effector's (ADR-0068) — the Instance
 * Effector's Effect secrets and key, each Workspace's Sandbox Effector Secret (`jr2-effector-<pod>`),
 * each Sandbox's Effector key (`<sandbox>-effector`), and each `git.credentials` entry's clone and
 * push Secrets (`jr2-git-<hash>`, `jr2-git-push-<hash>`, ADR-0051) — and each pod's own credentials
 * (ADR-0076) on the Fence (ADR-0084): its slot Secret (`jr2-custodian-slot-<i>`), which holds its real
 * tokens, its control Stand-in and its leaf keys, and its Stand-in Secret (`<sandbox>-standins`, the
 * Instance Harness's `jr2-instance-harness-standins`), and a pod's credentials Secret of before the
 * Fence (`jr2-instance-harness-token`, which `jr2 up` deletes, and `<sandbox>-token`, which goes with
 * its CR), each of which holds a live control token — and the Instance's
 * dial token (`jr2-custodian-dial`). Every Secret of the Custodian starts `jr2-custodian-`. Neither tier
 * of the user's env reads one of them. operator/testdata/kit-secrets.json is the one table of these
 * names, which the operator refuses in each tier at converge too; a test compares the two. */
export const KIT_SECRETS: readonly string[] = [
  INSTANCE_SECRET,
  HELD_SECRETS_SECRET,
  HELD_TLS_SECRET,
  HELD_CA_SECRET,
  INSTANCE_EFFECTOR,
  `${INSTANCE_HARNESS_SERVICE}-token`,
  `${INSTANCE_HARNESS_SERVICE}-standins`,
  // The Instance Custodian's Harness key (ADR-0068).
  INSTANCE_CUSTODIAN_HARNESS_SECRET,
  // The literals of each tier of the user's env (ADR-0059, ADR-0076): neither tier reads the other's.
  HARNESS_ENV_SECRET,
  SANDBOX_ENV_SECRET,
];
export const KIT_SECRET_PREFIXES: readonly string[] = [
  `${HELD_SECRETS_SECRET}-`,
  "jr2-effector-",
  "jr2-git-",
  `${CUSTODIAN_SERVICE}-`,
];
/** A Sandbox's own Effector key and its Stand-ins: every Sandbox's name starts `ws-`
 * (`workspaceName`). `-token` is a Sandbox's credentials Secret of before the Fence (above). */
export const KIT_SANDBOX_SECRET_SUFFIXES: readonly string[] = ["-effector", "-standins", "-token"];
/** True for a Secret of the kit's: {@link KIT_SECRETS}, a name with a prefix of
 * {@link KIT_SECRET_PREFIXES}, or a Sandbox's own ({@link KIT_SANDBOX_SECRET_SUFFIXES}). */
export const isKitSecret = (name: string): boolean =>
  KIT_SECRETS.includes(name) ||
  KIT_SECRET_PREFIXES.some((p) => name.startsWith(p)) ||
  (name.startsWith("ws-") && KIT_SANDBOX_SECRET_SUFFIXES.some((s) => name.endsWith(s)));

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

/**
 * The PUBLIC Stand-in form, `jr2-held-<NAME>`. Since ADR-0076 one Stand-in alone takes it: the fetch
 * Stand-in, `standIn("JR2_SANDBOX_TOKEN")`, which `jr2-upload-pack` holds as a constant and the
 * Custodian swaps on the fetch route alone. Every other Stand-in is secret ({@link heldStandIn}).
 */
export function standIn(name: string): string {
  return `jr2-held-${name}`;
}

/** What a Stand-in must never contain (ADR-0059): pi reads a key with it as an Anthropic OAuth
 * token, and answers with different auth headers. */
const OAUTH_MARK = "sk-ant-oat";

/**
 * The SECRET Stand-in of one held secret in one pod (ADR-0059, ADR-0076): what the Harness process
 * holds for it, as the file `/run/jr2/standins/<NAME>`, and what the Custodian of that pod swaps for
 * the value. `jr2-held-<NAME>.<hmac>` — the readable prefix keeps a log scrub's pattern, and the
 * HMAC under the signing key makes it unguessable, so Workspace code can spend only the secrets its
 * `workspace()` grants. `pod` is the Sandbox's name, or `instance` for the Instance Harness. The
 * pod's maker mints it: the Orchestrator for a Sandbox, `jr2 up` for the Instance Harness and a
 * check pod. ASCII letters, digits, `-`, `_` and `.` only, so it is a valid header and env value,
 * and it never contains `sk-ant-oat`: a signature that would is signed again under a counter.
 */
export function heldStandIn(key: Buffer, pod: string, name: string): string {
  for (let n = 0; ; n++) {
    const domain = `held-standin:${pod}/${name}${n === 0 ? "" : `#${n}`}`;
    const value = `${standIn(name)}.${sign(key, domain)}`;
    if (!value.includes(OAUTH_MARK)) return value;
  }
}

/** An auth scheme: a token of RFC 7235, which `proxy` checks too (effector/internal/proxy). */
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

/** The fetch token's held name (ADR-0013, ADR-0076) — a held secret of the kit's own, bound to the
 * Orchestrator's fetch route (ADR-0059). Its Stand-in is the public `jr2-held-JR2_SANDBOX_TOKEN`,
 * which `jr2-upload-pack` holds; the Custodian holds the token. */
export const SANDBOX_TOKEN_NAME = "JR2_SANDBOX_TOKEN";

/** The control token's held name (ADR-0076) — the kit's own, bound to the agent routes. Its Stand-in
 * is secret: the Harness process alone holds it, as `/run/jr2/control/standin`. */
export const CONTROL_TOKEN_NAME = "JR2_CONTROL_TOKEN";

/** The trust variables (ADR-0059, ADR-0084): each one tells a program which CA to trust. jr2 sets
 * some of them on each Harness pod (the pod's CA, `fenceComposition`) and each one in a Sandbox's
 * container (the operator's `trustEnv`). Neither a held secret (R2) nor `harness.env` (R11) may
 * choose them. operator/testdata/reserved-env.json is the one table of jr2's own env names; a test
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
];

/** The proxy variables (ADR-0084): a Harness pod's only network is the Fence, and jr2 sets none of
 * them. Neither a held secret (R2) nor `harness.env` (R11) may choose them: a proxy would send the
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

/** The variables that make node, OpenSSL, glibc or ld.so load code from a path (ADR-0076). No held
 * secret (R2) and no name of `harness.env` (R11) takes one: the Harness process loads no code from a
 * path that its env names. operator/testdata/reserved-env.json is the one table of jr2's own env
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
];

/**
 * Why a name of the Harness container's env from the user — a name of `harness.env`, or a key that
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
      "a proxy variable, and a Harness pod has no proxy: each call goes to the Custodian's proxy, which sends nothing " +
      "on to another proxy. " +
      "Give each host the pod calls an Egress entry (ADR-0059, ADR-0084)"
    );
  }
  if (LOADER_ENV.includes(name)) {
    return "a variable that loads code from a path into the Harness process, which loads none (ADR-0076)";
  }
  if (name === "HOME") return "which the Harness process keeps as its own (ADR-0076)";
  return undefined;
}

/** The names that jr2 sets in the `sandbox` container of each Sandbox (ADR-0060, ADR-0076): the role
 * `container` of operator/testdata/reserved-env.json; a test compares the two. */
export const CONTAINER_ENV: readonly string[] = ["PATH", "HOME", "OMP_NUM_THREADS", "PYTHON_CPU_COUNT", "GOMAXPROCS"];

/**
 * Why a name of the Sandbox container's env from the user — a name of `sandbox.env`, or a key that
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
 * name of operator/testdata/reserved-env.json, which the operator's converge and the Harness refuse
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
  "JR2_CUSTODIAN_URL",
];

/** What `jr2 up` placed in one pod; what its composition reads (`held-<pod>.json` in the `jr2-held`
 * ConfigMap): its Held secrets, and its derived Egress list (ADR-0084), one rule per host and port.
 * Values never appear here. */
export type HeldManifest = { version: 1; secrets: HeldBinding[]; egress: EgressRule[] };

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
  /** A secret of the pod's Sandbox Effector (ADR-0068), which the Custodian holds for it: its Stand-in
   * is a file of the Effector's container, never of the Harness's. Absent: a Held secret of the
   * Harness. Its name is {@link effectorBindingName} or {@link pushBindingName}. */
  holder?: "effector";
  /** It rides a Basic pair (an http Effect's `basic` auth, a token push): a request to its host with
   * no credential gets 401 with `WWW-Authenticate: Basic`, so git sends its helper's pair. */
  basic?: true;
  /** A push token (ADR-0051): the name of the entry's push Secret. The value is the `token` key of
   * the entry's token Secret (`gitPushTokenSecretName`), and the Stand-in is the entry's own
   * ({@link gitPushStandIn}, minted from this name), which the push Secret holds as `password`. */
  push?: string;
};

/**
 * The binding name of an Effect secret that the Custodian holds for a Sandbox Effector (ADR-0068):
 * `effector_` and the secret's name, each character outside `[A-Za-z0-9]` written `_` and its two
 * hex digits. A Held secret's name is upper case, so no Held name takes this form, and the form is
 * one to one. It is an env name, as the Custodian's files of values need.
 */
export function effectorBindingName(secret: string): string {
  return `effector_${secret.replace(/[^A-Za-z0-9]/g, (c) => `_${c.charCodeAt(0).toString(16).padStart(2, "0")}`)}`;
}

/** The binding name of the token of an entry's push Secret (`jr2-git-push-<hash>`): `push_<hash>`. */
export function pushBindingName(pushSecret: string): string {
  return `push_${pushSecret.replace(/^jr2-git-push-/, "").replace(/[^A-Za-z0-9]/g, "_")}`;
}

/**
 * The Stand-in of an entry's push token (ADR-0068): what `jr2 up` writes as `password` in the
 * entry's push Secret, which the pod template projects into each Sandbox Effector that pushes with the
 * entry, and what the Custodian swaps for the token (the `token` key of the entry's token Secret). One for each entry, minted
 * with the signing key, so no process can guess it.
 */
export function gitPushStandIn(key: Buffer, pushSecret: string): string {
  return heldStandIn(key, `@git/${pushSecret}`, "password");
}

export type HeldHost = { host: string; port: number; leaf: string };

/** The manifest with nothing held — what `jr2 up` writes when the config holds no secret. */
export const EMPTY_HELD: HeldManifest = { version: 1, secrets: [], egress: [] };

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
    catalogHosts.set(id, target.port === 443 ? target.host : `${target.host}:${target.port}`);
  }

  // R7 for an MCP server (ADR-0079): one with a `secret` needs an https url, because the Custodian
  // carries TLS only. Its url's host is the default binding of the secret it names (`hostsOf`).
  const serverHosts = new Map<string, Array<{ server: string; host: string; port: number; path: string }>>();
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
          "signature), so the Harness container holds the credential itself — route the provider through a gateway " +
          "that holds it, and hold the gateway's key instead (ADR-0059)",
      );
    }
  }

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
  const entries: Entry[] = (config.secrets ?? []).flatMap((s, i) =>
    claimed.has(s.name) ? [{ at: `secrets[${i}]`, ...s }] : [],
  );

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
  const provider = harness.provider;
  if (provider?.apiKey && claimed.has(PROVIDER_KEY_NAME)) {
    const target = httpsTarget(provider.baseUrl);
    if (!target) {
      throw new Error(
        "harness.provider.apiKey is set, and harness.provider.baseUrl is not https:// — the key is a held secret " +
          "and the Custodian carries TLS only (ADR-0059). Serve the endpoint over TLS (and name its CA in " +
          "harness.caBundle), or drop apiKey for an endpoint that needs none.",
      );
    }
    entries.push({
      at: "harness.provider.apiKey",
      name: PROVIDER_KEY_NAME,
      value: provider.apiKey,
      hosts: [provider.baseUrl],
      headers: DEFAULT_CREDENTIAL_HEADERS,
    });
  }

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
    const hosts = hostsOf(e, catalogHosts, lookups.models ?? [], serverHosts.get(e.name) ?? []);
    secrets.push({
      name: e.name,
      source,
      hosts: hosts.map((t) => ({ ...t, leaf: leafStem(t.host, t.port) })),
      headers,
      ...(paths ? { paths } : {}),
      ...(e.scheme !== undefined ? { scheme: e.scheme } : {}),
    });
  }

  // R13: a held value the Harness container is also handed, under any name, is not held — `env`
  // wins only a same-name collision (R3), so the Stand-in cannot cover it under another name. The
  // value of each entry of `secrets` is held, by a Custodian's `proxy` or an Effector (ADR-0068),
  // whether or not a Harness claims it. The kit's own Secrets are never the Harness's.
  const heldBy = (secret: string, key?: string): string | undefined =>
    secrets.find(
      (b) => b.source.kind === "secret" && b.source.secret === secret && (key === undefined || b.source.key === key),
    )?.name ??
    (config.secrets ?? []).find(
      (e) => e.valueFrom?.secretKeyRef.name === secret && (key === undefined || e.valueFrom.secretKeyRef.key === key),
    )?.name;
  // Each literal of `secrets`, by its name: the claimed ones (`values`), then the others.
  const literals: Record<string, string> = { ...values };
  for (const e of config.secrets ?? []) {
    if (e.value !== undefined && e.value !== "" && literals[e.name] === undefined) literals[e.name] = e.value;
  }
  for (const [i, v] of env.entries()) {
    const ref = (v.valueFrom as { secretKeyRef?: { name?: string; key?: string } } | undefined)?.secretKeyRef;
    if (ref?.name !== undefined && isKitSecret(ref.name)) {
      throw new Error(
        `harness.env[${i}] (${v.name}) reads Secret "${ref.name}", which is the kit's and never the Harness's. ` +
          "Drop the entry (ADR-0059)",
      );
    }
    const by = ref?.name !== undefined ? heldBy(ref.name, ref.key) : undefined;
    if (by !== undefined) {
      throw new Error(
        `harness.env[${i}] reads key "${ref!.key}" of Secret "${ref!.name}", which ${by} holds — the Harness ` +
          `would hold the value as ${v.name}. Drop the entry; the Harness holds Stand-ins only (ADR-0059)`,
      );
    }
    const same = v.value !== undefined ? Object.keys(literals).find((n) => literals[n] === v.value) : undefined;
    if (same !== undefined) {
      throw new Error(
        `harness.env[${i}] (${v.name}) is set to the value ${same} holds — the Harness would hold the value. Drop ` +
          `the entry; the Harness holds Stand-ins only (ADR-0059)`,
      );
    }
  }
  for (const [i, ref] of (harness.envFrom ?? []).entries()) {
    const secret = ref.secretRef?.name;
    if (secret === undefined) continue;
    if (isKitSecret(secret)) {
      throw new Error(
        `harness.envFrom[${i}] loads Secret "${secret}", which is the kit's and never the Harness's. ` +
          "Drop the entry (ADR-0059)",
      );
    }
    const by = heldBy(secret);
    if (by !== undefined) {
      throw new Error(
        `harness.envFrom[${i}] loads Secret "${secret}", which ${by} holds — the Harness would hold ` +
          "the value. Move the held key to a Secret harness.envFrom does not load (ADR-0059)",
      );
    }
  }

  // R13 for the Sandbox's tier (ADR-0059, ADR-0076): a held value, and a Secret of the kit's, reach
  // the Sandbox under no name, as they reach no Harness.
  for (const [i, v] of sandboxEnv.entries()) {
    const ref = (v.valueFrom as { secretKeyRef?: { name?: string; key?: string } } | undefined)?.secretKeyRef;
    if (ref?.name !== undefined && isKitSecret(ref.name)) {
      throw new Error(
        `sandbox.env[${i}] (${v.name}) reads Secret "${ref.name}", which is the kit's and never the Sandbox's. ` +
          "Drop the entry (ADR-0059)",
      );
    }
    const by = ref?.name !== undefined ? heldBy(ref.name, ref.key) : undefined;
    if (by !== undefined) {
      throw new Error(
        `sandbox.env[${i}] reads key "${ref!.key}" of Secret "${ref!.name}", which ${by} holds — the Agent would ` +
          `read the value as ${v.name}. Drop the entry; grant the secret to the workspace() instead (ADR-0059)`,
      );
    }
    const same = v.value !== undefined ? Object.keys(literals).find((n) => literals[n] === v.value) : undefined;
    if (same !== undefined) {
      throw new Error(
        `sandbox.env[${i}] (${v.name}) is set to the value ${same} holds — the Agent would read the value. Drop ` +
          "the entry; grant the secret to the workspace() instead (ADR-0059)",
      );
    }
  }
  for (const [i, ref] of (sandbox.envFrom ?? []).entries()) {
    const secret = ref.secretRef?.name;
    if (secret === undefined) continue;
    if (isKitSecret(secret)) {
      throw new Error(
        `sandbox.envFrom[${i}] loads Secret "${secret}", which is the kit's and never the Sandbox's. ` +
          "Drop the entry (ADR-0059)",
      );
    }
    const by = heldBy(secret);
    if (by !== undefined) {
      throw new Error(
        `sandbox.envFrom[${i}] loads Secret "${secret}", which ${by} holds — the Agent would read ` +
          "the value. Move the held key to a Secret sandbox.envFrom does not load (ADR-0059)",
      );
    }
  }

  // The Egress list is each pod's own (`egressRulesOf`): the caller derives it per pod.
  return { manifest: { version: 1, secrets, egress: [] }, values, warnings };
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
  if (isIP(host) === 0 && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host)) {
    refuse("is not a DNS name or an IP literal");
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

/**
 * Read the manifest `jr2 up` wrote for one pod (`held-<pod>.json`, mounted from the `jr2-held`
 * ConfigMap), per call —
 * the `readImageRefs` stance (ADR-0038): no cache, so a `jr2 up` that changes a held secret reaches
 * the next provision without rolling the Orchestrator. Absent or malformed is a pointed error naming
 * `jr2 up`, never "nothing held": a Sandbox composed on a guess would put a key where the converge
 * did not, or leave out one it did.
 */
export async function readHeldManifest(path: string): Promise<HeldManifest> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    throw new Error(
      `no held-secret manifest at ${path} (${(err as NodeJS.ErrnoException).code ?? "read failed"}) — every ` +
        "Harness pod's Custodian is composed from its own manifest in the `jr2-held` ConfigMap, which `jr2 up` " +
        "writes for each Workspace it walked (ADR-0059). Converge this instance with `jr2 up`.",
    );
  }
  const bad = (why: string): never => {
    throw new Error(`the held-secret manifest at ${path} is malformed: ${why} — re-run \`jr2 up\` (ADR-0059).`);
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return bad(`not JSON (${err instanceof Error ? err.message : err})`);
  }
  const manifest = parsed as Partial<HeldManifest>;
  if (manifest?.version !== 1 || !Array.isArray(manifest.secrets) || !Array.isArray(manifest.egress))
    return bad("expected { version: 1, secrets: [...], egress: [...] }");
  for (const s of manifest.secrets) {
    if (typeof s?.name !== "string" || !Array.isArray(s.hosts) || !Array.isArray(s.headers)) {
      bad(`an entry is not { name, source, hosts, headers } (got ${JSON.stringify(s)})`);
    }
  }
  for (const r of manifest.egress) {
    if (typeof r?.host !== "string" || typeof r.port !== "number" || typeof r.intercept !== "boolean") {
      bad(`an egress rule is not { host, port, match, intercept, from } (got ${JSON.stringify(r)})`);
    }
  }
  return manifest as HeldManifest;
}
