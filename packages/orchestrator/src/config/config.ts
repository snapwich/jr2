// Instance configuration (ADR-0050): the deployment facts a Machine cannot carry — the instance's
// identity and reach, what its Harness may reach, and how the cluster authenticates to Repos. What
// a Sandbox is MADE of and which Repos it attaches are not here — they are `workspace()` options
// (ADR-0037/0049/0051), and every image ref is resolved by `jr2 up` (ADR-0038). There is no `images`
// block and nothing that names a Repo, deliberately: neither would type anything a Machine cannot
// carry itself, and an override seat for the Harness ref is the eject hatch ADR-0027 refuses.
//
// `defineConfig` is an identity passthrough — it exists solely so a `jr2.config.ts` is checked
// against `JR2Config` at authoring time and in `jr2 up`'s typecheck gate (ADR-0050), exactly like
// the config helpers in vite/tsup/etc. No runtime behavior beyond returning its argument. It is
// NOT generic: the parameter is `JR2Config` itself, so the literal an author writes gets
// excess-property checking at every depth. A generic `<T extends JR2Config>` would infer `T` as
// the literal's own type and check nothing an extra key could break — a `tokn` on a
// `git.credentials` entry would compile, and that entry would admit its prefix
// anonymously (ADR-0051). Nothing reads the literal's type back, so the generic buys nothing.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import type { Hook } from "../hook-kinds/index.ts";
import { hookParts, isHook, kindsById } from "../hook-kinds/door.ts";
import { repoIdentity } from "./repo-identity.ts";
import { assertSize, type Size } from "./size.ts";
import { periodMs } from "../lib/duration.ts";
import type { EgressEntry } from "./egress.ts";

// ------------------------------------------------------------------------------------------------
// `git.credentials` (ADR-0051): how the cluster authenticates to a Repo, and the match.
//
// A Repo is identified by its url and nothing in this file names one (GLOSSARY.md "Repo"). What
// the config declares is CREDENTIALS, matched by prefix on the identity — the Argo and Flux shape.
// `jr2 up` gives the Repo cache the list, names only, and the cache resolves the entry for each Repo
// itself and reads only that entry's Secret. The list is also the match: a per-run url (run input, a
// ticket field) that matches no entry is refused at attach, so nothing can spend this cluster's
// credential against an arbitrary host. A bound url is code the Instance typechecked and deployed
// — admitted without a match, cloned anonymously.

/** A Kubernetes Secret of the Instance's namespace that you manage, by its name. In `jr2.config.ts`, a
 * plain string names an entry of `secrets`, and a Kubernetes Secret is always written as a reference. */
export type SecretRef = {
  /** The Secret. */
  secretRef: {
    /** The name of the Secret. */
    name: string;
  };
};

// One credentials entry. An entry may carry neither `token` nor `sshKey`: it then admits its
// prefix and the clone is anonymous.
/** One entry of `git.credentials`: the credential that the cluster uses for the Repos whose
 * identity starts with `match`. An entry with neither `token` nor `sshKey` admits its Repos,
 * and they clone with no credential. */
export type GitCredential = {
  /** The Repos this entry is for: a prefix of a Repo's identity, such as `github.com/ourorg/`, or
   * `*` for every Repo. The identity of a Repo is its host and path with no scheme, user or `.git`.
   * When more than one entry matches, the longest `match` wins; on a tie, the first entry in the
   * list wins. */
  match: string;
  // The Repo cache spends the clone credential; the Orchestrator never holds it (ADR-0068).
  /** For an `https://` url: a name of the `secrets` list, whose value is the token. The Repo cache
   * holds it for the clone and the fetch, and the Effector of each Workspace that pushes holds it
   * for the push. The Agent never sees it. With a `value`, `jr2 up` writes the token into a Secret
   * of jr2's own. With a `valueFrom`, both mount that one key of your Secret, and read a new value
   * with no `jr2 up`. When the config loads, a name that the list does not hold is refused:
   * `<file> at git.credentials[<i>].token: "<NAME>" is not an entry of secrets`. */
  token?: string;
  /** For an ssh url: a Secret that you create, `{ secretRef: { name } }`. It holds a deploy key under
   * the Flux key names `identity` and `known_hosts`. The Repo cache and the Effector mount those keys,
   * and read a new value with no `jr2 up`. When the Secret does not exist, `jr2 up` offers to make the
   * key. */
  sshKey?: SecretRef;
  // The credential a `push()` spends (ADR-0051, ADR-0067). A token goes Basic through a credential
  // helper only.
  /** The credential that a `push()` Effect uses, when it is not the clone credential. Write
   * `{ sshKey }` or `{ token }`. Default: the clone credential pushes. An entry with no credential
   * admits a clone and never a push. When the push finds no usable credential, it is refused, for
   * example: `no git.credentials entry matches "<identity>" — a push spends the entry its url
   * matches`, or `git.credentials entry "<match>" holds no credential a push over <scheme> can
   * spend`. */
  push?:
    | {
        /** For an ssh url: a Secret that you create, with the same keys as the entry's `sshKey`. */
        sshKey: SecretRef;
      }
    | {
        /** For an `https://` url: a name of the `secrets` list, whose value is the push token. */
        token: string;
      };
  // Explicit (ADR-0067): an auth key is never reused as a signing key.
  /** The key that a `push({ sign: true })` signs with, and the committer it signs as:
   * `{ sshKey, name, email }` or `{ gpgKey, name, email }`. `sshKey` names a Secret with
   * `identity`. `gpgKey` names a Secret with `private.asc` and no passphrase. jr2 never signs with
   * the clone or push key, so name the signing key here. The email must belong to the forge account
   * that holds the key, or the forge shows the signature as unverified. A signed push without it is
   * refused: `signed, and git.credentials entry "<match>" holds no sign field`. */
  sign?:
    | {
        /** A Secret that you create, which holds the ssh signing key under `identity`. */
        sshKey: SecretRef;
        /** The committer's name on the signed commit. */
        name: string;
        /** The committer's email. It must belong to the forge account that holds the key. */
        email: string;
      }
    | {
        /** A Secret that you create, which holds the GPG signing key under `private.asc`, with no
         * passphrase. */
        gpgKey: SecretRef;
        /** The committer's name on the signed commit. */
        name: string;
        /** The committer's email. It must belong to the forge account that holds the key. */
        email: string;
      };
  // The squashed commit is new, and without `sign` no signer names its committer (ADR-0067).
  /** Who commits an unsigned `push({ squash: true })`: `{ name, email }`. The squashed commit is
   * new, so it needs a committer. Its date comes from the Effector's clock, and its author stays
   * the Agent. A signed push is committed by the signer, so it does not read this field. A squashed
   * push with neither field is refused: `squashed without sign, and git.credentials entry "<match>"
   * holds neither sign nor committer`. */
  committer?: {
    /** The committer's name on the squashed commit. */
    name: string;
    /** The committer's email on the squashed commit. */
    email: string;
  };
};

/** The user's Secrets that one `git.credentials` entry names: `sshKey`, `push.sshKey`,
 * `sign.sshKey` and `sign.gpgKey`. The Repo cache and the Effector use their values, so neither tier
 * of the user's env may read one (ADR-0051, ADR-0059). */
export function gitCredentialSecrets(entry: GitCredential): string[] {
  const out = [
    entry.sshKey,
    entry.push !== undefined && "sshKey" in entry.push ? entry.push.sshKey : undefined,
    entry.sign !== undefined && "sshKey" in entry.sign ? entry.sign.sshKey : undefined,
    entry.sign !== undefined && "gpgKey" in entry.sign ? entry.sign.gpgKey : undefined,
  ].flatMap((ref) => (ref === undefined ? [] : [ref.secretRef.name]));
  return [...new Set(out)];
}

/** The token that a push under an entry spends, by its name in `secrets`: its `push` field's alone
 * when it has one, else the clone token. */
export function gitPushToken(entry: GitCredential): string | undefined {
  if (entry.push === undefined) return entry.token;
  return "token" in entry.push ? entry.push.token : undefined;
}

/** How the cluster authenticates to Repos. */
export type GitConfig = {
  /** The credential entries, matched by prefix on the Repo identity. A prefix matches only where a
   * path segment of the identity ends: `github.com/org` matches `github.com/org/repo`, and not
   * `github.com/org-evil/repo` or `github.com:2222/org/repo`. The longest `match` wins; on a tie, the
   * first entry in the list wins.
   *
   * The list is also the match. A per-run url, which comes from the run input, must match an entry,
   * or the Sandbox refuses it when it attaches the Repo:
   * `Sandbox "<name>" refuses the per-run repo <url> for slot "<slot>": no git.credentials entry matches "<identity>"`.
   * Thus a run cannot spend this cluster's credentials against any host. A url that a Machine
   * binds needs no entry. When no entry matches it, it clones with no credential.
   *
   * Each entry is checked when the config loads:
   * `<file> at git.credentials[<i>]<path>: <problem>`, followed by the shape of an entry. */
  credentials?: readonly GitCredential[];
};

/** Does a `match` that is not `*` cover an identity? A prefix of it that ends where a path segment
 * ends: `github.com/org` covers `github.com/org/repo` and not `github.com/org-evil/repo`, and
 * `git.example.com` covers neither `git.example.com.attacker.tld/x` nor `git.example.com:2222/x`,
 * another origin. The Effector and the Repo cache read a match in the same way (ADR-0051). */
function covers(identity: string, match: string): boolean {
  if (match === "" || !identity.startsWith(match)) return false;
  return identity.length === match.length || match.endsWith("/") || identity[match.length] === "/";
}

/** The entry for an identity: `*` matches everything at length 0, else a match that covers it
 * (`covers`); the longest `match` wins, and a tie goes to the first in the list. `undefined` when
 * none matches, and then a per-run url is refused. */
export function matchCredential(identity: string, list: readonly GitCredential[]): GitCredential | undefined {
  let best: { entry: GitCredential; length: number } | undefined;
  for (const entry of list) {
    const length = entry.match === "*" ? 0 : covers(identity, entry.match) ? entry.match.length : -1;
    if (length < 0) continue;
    if (best === undefined || length > best.length) best = { entry, length };
  }
  return best?.entry;
}

/** The token Secret's name for one entry — deterministic in `match`, so a redeploy finds its own
 * Secret and two entries never share one. */
export function gitTokenSecretName(match: string): string {
  return `jr2-git-${createHash("sha256").update(match).digest("hex").slice(0, 8)}`;
}

/** Whether `url` clones over ssh — scp-style `git@host:path`, `ssh://`, or `git+ssh://`. A url
 * that does not parse is not an ssh url. */
export function isSshUrl(url: string): boolean {
  try {
    return repoIdentity(url).scheme === "ssh";
  } catch {
    return false;
  }
}

// An env var of the `harness` containers (ADR-0059, ADR-0076), in the corev1.EnvVar shape — `value`
// or a `valueFrom` reference of a Secret, a ConfigMap, a field or a resource, passed through to the pod
// spec as it is.
/** One env var of the `harness` container of each Custodian and of the provider check pod, in the
 * Kubernetes `EnvVar` shape. It never reaches the Sandbox. The Harness holds Stand-ins only, so it
 * must not hold a model key: put a model key in `secrets`. */
export type HarnessEnvVar = {
  /** The env var's name. A known model key name, such as `ANTHROPIC_API_KEY`, is refused:
   * `harness.env[<i>] sets <NAME>, a model key, and the Harness holds Stand-ins only — hold it instead`. */
  name: string;
  /** The value, usually read from `process.env`. `jr2 up` writes it into the Secret `jr2-harness-env`
   * of the Instance, which holds no other value. Write `value` or `valueFrom`. */
  value?: string;
  /** Or a Kubernetes `valueFrom` reference, such as `{ secretKeyRef: { name, key } }`, given to the
   * container as it is. It holds exactly one of `secretKeyRef`, `configMapKeyRef`, `fieldRef` and
   * `resourceFieldRef`; a `fileKeyRef` is refused, because each volume of the pod is jr2's. A reference to a Secret or a ConfigMap whose name starts with `jr2-` is
   * refused, because it is the kit's:
   * `harness.env[<i>] (<NAME>) reads Secret "<name>", which is the kit's and never the Harness's`.
   * So is a Secret that a `git.credentials` entry names. */
  valueFrom?: Record<string, unknown>;
};

// A whole-Secret/ConfigMap env injection (corev1.EnvFromSource) for the `harness` containers.
/** A Secret or a ConfigMap whose keys all become env vars of the `harness` container of each
 * Custodian and of the provider check pod, in the Kubernetes `EnvFromSource` shape. They never reach
 * the Sandbox. Write `secretRef` or `configMapRef`. Each key takes the name rules of `harness.env`, so
 * `jr2 up` refuses one that holds a known model key:
 * `harness.envFrom[<i>] loads <where>, which carries <KEY> — a model key, and the Harness holds Stand-ins only`. */
export type HarnessEnvFromSource = {
  /** Text put before each key's name, as Kubernetes does. Default: none. */
  prefix?: string;
  /** A Secret that you manage, by name: `{ name }`. `jr2 up` checks that it exists. */
  secretRef?: {
    /** The name of the Secret. */
    name: string;
  };
  /** A ConfigMap that you manage, by name: `{ name }`. `jr2 up` checks that it exists. */
  configMapRef?: {
    /** The name of the ConfigMap. */
    name: string;
  };
};

// An env var of the `sandbox` container of each Sandbox's pod (ADR-0059, ADR-0076): the shape of
// `HarnessEnvVar`, for the other trust tier. The Agent's programs read it.
/** One env var of the `sandbox` container of each Sandbox, in the Kubernetes `EnvVar` shape: each
 * program that an Agent starts in the Sandbox, and a person's shell, get it. It never reaches a
 * Custodian or the provider check pod. The Agent reads each value, so a credential goes in
 * `secrets`, never here. */
export type SandboxEnvVar = {
  /** The env var's name. A known model key name, such as `ANTHROPIC_API_KEY`, is refused:
   * `sandbox.env[<i>] sets <NAME>, a model key, and the Agent reads each value of the Sandbox — hold it instead`. */
  name: string;
  /** The value, usually read from `process.env`. `jr2 up` writes it into the Secret `jr2-sandbox-env`
   * of the Instance, which holds no other value. Write `value` or `valueFrom`. */
  value?: string;
  /** Or a Kubernetes `valueFrom` reference, such as `{ secretKeyRef: { name, key } }`, given to the
   * container as it is. It holds exactly one of `secretKeyRef`, `configMapKeyRef`, `fieldRef` and
   * `resourceFieldRef`; a `fileKeyRef` is refused, because each volume of the pod is jr2's. A reference to a Secret or a ConfigMap whose name starts with `jr2-` is
   * refused, because it is the kit's:
   * `sandbox.env[<i>] (<NAME>) reads Secret "<name>", which is the kit's and never the Sandbox's`.
   * So is a Secret that a `git.credentials` entry names. */
  valueFrom?: Record<string, unknown>;
};

/** A Secret or a ConfigMap whose keys all become env vars of the `sandbox` container of each
 * Sandbox, in the Kubernetes `EnvFromSource` shape. They never reach a Custodian or the provider check
 * pod. Write `secretRef` or `configMapRef`. Each key takes the name rules of `sandbox.env`, so `jr2 up`
 * refuses one that holds a known model key:
 * `sandbox.envFrom[<i>] loads <where>, which carries <KEY> — a model key, and the Agent reads each value of the Sandbox`. */
export type SandboxEnvFromSource = {
  /** Text put before each key's name, as Kubernetes does. Default: none. */
  prefix?: string;
  /** A Secret that you manage, by name: `{ name }`. `jr2 up` checks that it exists. */
  secretRef?: {
    /** The name of the Secret. */
    name: string;
  };
  /** A ConfigMap that you manage, by name: `{ name }`. `jr2 up` checks that it exists. */
  configMapRef?: {
    /** The name of the ConfigMap. */
    name: string;
  };
};

/** This kit's version — npm version == published image tag, one release train (ADR-0019). */
export const KIT_VERSION = (
  JSON.parse(await readFile(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as {
    version: string;
  }
).version;

// Token limits for one model — the Harness's provider-registration options, keyed per model
// because limits are properties of the MODEL, not the endpoint (agents pick models per definition,
// ADR-0018).
/** The token limits and the rates of one model of a custom provider. */
export type HarnessProviderModel = {
  /** The model's context window, in tokens (vLLM: `max_model_len`). Default: the provider's
   * `contextWindow`. */
  contextWindow?: number;
  /** The most output tokens in one completion. Default: the provider's `maxTokens`. */
  maxTokens?: number;
  /** What the model costs, for the cost in the Usage of each run. Default: none, and the model
   * costs 0. */
  rates?: ModelRates;
};

/** The rates of one model of `harness.provider.models`, in US dollars for each million tokens. The
 * Harness computes the cost of each model call of jr2's engine from them; the Orchestrator only
 * adds the costs. They apply only to a model of `harness.provider`: a model of the catalog costs
 * what the engine's catalog says. Each rate is a finite number of 0 or more, else the config is
 * refused: `harness.provider.models.<id>.rates.<field>: expected a finite number of 0 or more`. */
export type ModelRates = {
  /** The rate of the input tokens. */
  input: number;
  /** The rate of the output tokens. */
  output: number;
  /** The rate of the input tokens that the provider read from its cache. Default: 0. */
  cacheRead?: number;
  /** The rate of the input tokens that the provider wrote to its cache. Default: 0. */
  cacheWrite?: number;
};

/** The wire protocols the Harness speaks for a custom provider (`harness.provider.api`, ADR-0018) —
 * `CUSTOM_APIS` in `@jr2/harness`, whose test holds the two lists equal. `jr2 up` refuses any other
 * value before it starts anything, as the Harness would refuse it at boot. */
export const CUSTOM_PROVIDER_APIS: readonly string[] = ["openai-completions"];

// A custom model provider (ADR-0018) — what the stock Harness registers with pi's
// `registerProvider(id, { api, baseUrl, … })` (ADR-0027). The vLLM/Ollama path: an
// OpenAI-compatible endpoint under an instance-chosen provider id.
/** A custom model provider: an endpoint that is not in the model catalog, such as vLLM or Ollama,
 * under a provider id that you choose. An Agent names one of its models as `<id>/<model>`. */
export type HarnessProvider = {
  /** The provider id that model names start with: `vllm` in `vllm/Qwen/Qwen3-32B`. It must not
   * also be a key of `harness.catalog`:
   * `harness.catalog.<id>: "<id>" is also harness.provider.id — a custom provider owns its own baseUrl`. */
  id: string;
  /** The wire protocol. The only value is `"openai-completions"`, which most OpenAI-compatible
   * endpoints speak, such as vLLM and Ollama. `jr2 up` refuses any other value before it builds or
   * applies anything:
   * `refusing: harness.provider.api is "<api>" — the Harness speaks: openai-completions (ADR-0018)`. */
  api: string;
  // Deployment-varying → resolve from env (`.env`), never hardcode (ADR-0019).
  /** The endpoint's URL. The pods must reach it: `localhost` never works, and a LAN address works
   * on kind. It changes between deployments, so read it from `process.env` (`.env`). `jr2 up`
   * checks from inside the cluster that the endpoint answers. */
  baseUrl: string;
  // A Held secret (ADR-0059). Genuinely optional: an unauthenticated endpoint needs none (the
  // Harness sends the wire library's placeholder, which vLLM/Ollama ignore).
  /** A name of the `secrets` list: the API key, when the endpoint needs one. It is a Held secret:
   * only the Custodian holds the value, and the Harness process holds its Stand-in. With no `hosts`,
   * that entry is bound to the host of `baseUrl`, in `authorization`. Thus `baseUrl` must be
   * `https://` when you set it:
   * `harness.provider.baseUrl must be an https:// URL — the provider has a secret, <NAME>`. Its host
   * must be a DNS name that the certificate of the endpoint names, not an address:
   * `harness.provider.baseUrl: the Held secret <NAME> would go to <host>, which is an address`. An
   * endpoint with no key can be an address. When the config loads, a name that the list does not hold
   * is refused: `<file> at harness.provider.secret: "<NAME>" is not an entry of secrets`. Default:
   * none, for an endpoint that needs no key. */
  secret?: string;
  // Limits resolve per-model → provider-level → 0, and a CUSTOM provider id has no catalog entry —
  // unset limits resolve to 0, which leaves auto-compaction no context budget to reason about. The
  // wire request sends no limit for a 0 `maxTokens`: pi-ai omits it when the context window is
  // known, and the Harness removes the 1 that pi-ai would send when neither is (`unlimitedPayload`).
  /** The context window, in tokens, of each model of this provider that `models` does not set.
   * Set it here or in `models`: a limit that nothing sets is 0, and then Compaction has no context
   * budget. */
  contextWindow?: number;
  /** The most output tokens in one completion, for each model of this provider that `models` does
   * not set. Default: no limit is sent. */
  maxTokens?: number;
  // Committable model properties, not deployment-varying: whichever model an Agent definition names
  // resolves its own entry.
  /** Token limits and rates for each model, keyed by the model id after the provider prefix: the key
   * for `vllm/Qwen/Qwen3-32B` is `"Qwen/Qwen3-32B"`. A limit set here wins over the provider's. */
  models?: Record<string, HarnessProviderModel>;
};

// Where one of pi's catalog providers sends its calls (ADR-0059) — reach, not a model choice
// (ADR-0018). The catalog keeps every model fact (limits, cost, thinking levels).
/** Where the calls of one catalog provider go: a gateway that serves that provider's own API, such
 * as LiteLLM. Only the endpoint changes. The catalog keeps every fact about the models. */
export type CatalogReach = {
  // Replaces `model.baseUrl` for every model of this provider.
  /** The whole base URL that the provider's API adds its paths to: `https://litellm.corp.example`
   * for `anthropic`, which adds `/v1/messages`; `https://litellm.corp.example/v1` for `openai`. It
   * must be `https://`: `harness.catalog.<id>.baseUrl must be an https:// URL`. Its host must be a DNS
   * name, not an address, because the provider's key is bound to it:
   * `harness.catalog.<id>.baseUrl: the Held secret <NAME> would go to <host>, which is an address`. It
   * changes between deployments, so read it from `process.env` (`.env`). */
  baseUrl: string;
};

// One secret of the Instance (ADR-0059's entry shape, ADR-0068's list). Its placement is READ,
// never declared, and naming is placement: a pod gets the secrets something in it names. Both is
// both, and `jr2 up` reports it per pod. `hosts`, `headers` and `paths` are the binding, never the
// placement.
/**
 * One secret of the Instance. You do not say where it goes: it goes where something names it.
 *
 * - It is a Held secret in each Custodian that names it. A Workspace's Custodian names it when its
 *   `workspace()` lists it under `secrets`, or when it is the model key of a provider that an Agent
 *   there uses. The Harness then holds only its Stand-in, a secret value that starts
 *   `jr2-held-<name>.`, and the Custodian's `proxy` puts the value into requests toward `hosts` only.
 *   The Agent's programs in the Sandbox get the Stand-in, in their env under this name, only when the
 *   `workspace()` lists it under `secrets`.
 * - It is an Effect secret where an Effect names it with `secret("name")`: a file in that
 *   Effect's Effector.
 *
 * One secret can be both. Its `hosts`, `headers` and `paths` are its binding, never its placement:
 * they say where the value may go, not which pod gets it. `jr2 up` warns about an entry that nothing names:
 * `secrets[<i>] (<NAME>) is named by nothing; goes nowhere`.
 */
export type SecretEntry = {
  /** As a Held secret, the name of its Stand-in: the file the Harness reads it from, the env var
   * that the engine reads a model key from, and the env var of the Agent's programs when the
   * `workspace()` lists it under `secrets`. As an Effect secret, the name that `secret("<name>")` names, and the name of the
   * Effector's file. For a Held secret, it must match `[A-Z_][A-Z0-9_]*`:
   * `secrets[<i>].name "<name>" is not an env var name ([A-Z_][A-Z0-9_]*)`. It must not start with
   * `JR2_`, and must not be a proxy or trust variable of the kit, `LD_PRELOAD`, or a name of the
   * Agent's own env (`PATH`, `HOME`, `TMPDIR`, the CPU hints, git's system config):
   * `secrets[<i>].name <NAME> is the kit's — JR2_ names, the proxy and trust variables, LD_PRELOAD and the names of the Agent's own env (PATH, HOME, TMPDIR, the CPU hints, git's system config) belong to the mechanism`.
   * One name, one entry: `secrets[<i>].name <NAME> is held twice`. */
  name: string;
  // `jr2 up` writes it into the Secret of each placement that names it —
  // `jr2-held-secrets-<pod>` (that pod's Custodian's), `jr2-instance-effector` — and nowhere else.
  /** The value, usually read from `process.env` (`.env`). `jr2 up` writes it only into the Secrets
   * of the containers that hold it. Write exactly one of `value` and `valueFrom`:
   * `secrets[<i>] needs exactly one of value or valueFrom`. A `.env` variable that is not set reads
   * as no value, and an empty one is refused: `secrets[<i>].value is empty — set <NAME> in .env`. */
  value?: string;
  /** Or a key of a Secret that you manage (Sealed Secrets, External Secrets):
   * `{ secretKeyRef: { name, key } }`. `jr2 up` checks that the Secret and the key exist. Each
   * container that holds the secret mounts that one key as a file, and no other container does. */
  valueFrom?: {
    /** The Secret and the key in it that hold the value. */
    secretKeyRef: {
      /** The name of the Secret. */
      name: string;
      /** The key in the Secret that holds the value. */
      key: string;
    };
  };
  // A known model-key name is a key of `MODEL_KEYS` (model-keys.ts), which holds its default host.
  /** Where the value may go as a Held secret. Each entry is `host`, `host:port`, or an `https://`
   * URL, of which only the host and port count. Write exact DNS names, with no wildcards and no
   * address: the Custodian checks the certificate of the host against the name. The port default is
   * 443. `jr2 up` refuses an address before it builds or applies anything:
   * `secrets[<i>].hosts: the Held secret <NAME> would go to <host>, which is an address`. A known model key, such as `ANTHROPIC_API_KEY`, may leave
   * it out: it then goes to the one host that its provider calls. Any other Held secret must name
   * its hosts: `secrets[<i>].hosts is absent, and <NAME> has no single default host`. */
  hosts?: readonly string[];
  /** The request headers in which the Custodian puts the value in place of the Stand-in,
   * lowercase. Default: `["authorization", "x-api-key", "x-goog-api-key", "api-key"]`. A header
   * that frames or routes the request is refused:
   * `secrets[<i>].headers[<j>] "<header>" cannot carry a held secret`. */
  headers?: readonly string[];
  // A key minted through the Custodian is a key the Agent can take away.
  /** The path prefixes to which the value may be sent, such as `/v1/messages`. Each starts with
   * `/`. Default: every path. Narrow it for a gateway key that can reach admin routes, such as a
   * LiteLLM key that can make new keys. The Agent could take away a key made that way. */
  paths?: readonly string[];
  // The swap's forms are ADR-0059's; `TokenSchemes` of packages/custodian/internal/proxy is the default list.
  /** The one auth scheme in which the Custodian puts the value in place of the Stand-in, such as
   * `Splunk` for `Authorization: Splunk <Stand-in>`. Default: none. With no `scheme`, the Custodian
   * swaps the Stand-in alone and a scheme of `Bearer`, `Token`, `ApiKey`, `Bot` and `SSWS`, in any
   * case, one space and the Stand-in. With a `scheme`, it swaps only that scheme, in any case, one
   * space and the Stand-in: not the Stand-in alone, and not another scheme of the list. A scheme is
   * an RFC 7235 token of at most 64 characters, and not `Basic`:
   * `secrets[<i>].scheme "<scheme>" is not an auth scheme`. The secret of an MCP server states no
   * scheme or `Bearer`, because the Harness sends it as `Bearer <Stand-in>`:
   * `secrets[<i>].scheme "<scheme>" is not Bearer`. */
  scheme?: string;
};

// One MCP server of the Instance (ADR-0079), by the author's name. A url and a secret are facts of
// the Instance, never of an Agent's definition, so a packaged Machine names a server and the
// Instance declares it. The name is the author's: two servers of one service with two secrets are
// two names.
/**
 * A remote MCP server, which the Harness reaches over Streamable HTTP. An Agent that names it in its
 * `mcp` list gets the tools that its `tools` allowlist names.
 *
 * A server with a `secret` needs an `https://` url, because the Custodian puts the value on TLS
 * only: `mcp.<name>.url must be an https:// URL`. Its host must be a DNS name, not an address:
 * `mcp.<name>.url: the Held secret <NAME> would go to <host>, which is an address`. A server with no
 * secret can use `http://` and an address. The
 * Harness sends `Authorization: Bearer <Stand-in>`, and the Custodian of each pod whose Agents name
 * the server puts the value in its place. A `secret` that the `secrets` list does not hold is
 * refused when the config loads: `<file> at mcp.<name>.secret: "<NAME>" is not an entry of secrets`.
 * Past `timeout`, the Harness cancels the call, and the model reads jr2's text.
 *
 * @example
 * ```ts
 * import { defineConfig } from "@jr2/orchestrator";
 *
 * export default defineConfig({
 *   secrets: [{ name: "SLACK_ACME_TOKEN", value: process.env.SLACK_ACME_TOKEN }],
 *   mcp: { "slack-acme": { url: "https://mcp.slack.example/mcp", secret: "SLACK_ACME_TOKEN" } },
 * });
 * ```
 */
export type McpRemoteServer = {
  /** Its Streamable HTTP endpoint: `https://` when it has a `secret`. */
  url: string;
  /** A name of the `secrets` list: its bearer token. With no `hosts`, that entry is bound to the
   * url's host, in `authorization`. Default: none. */
  secret?: string;
  /** How long one call can run, such as `"90s"`. Default `"60s"`. */
  timeout?: `${number}s` | `${number}m` | `${number}h`;
};

/**
 * A stdio MCP server: a program of the Sandbox Image that the Harness starts for each Agent
 * conversation, through the guest agent, in the Sandbox. It is Workspace code: its env holds only
 * the Stand-ins that the `workspace()` grants, so it has no `secret` of its own. A `"none"` Agent
 * cannot name one, because its Turns run on the Instance Harness, which has no Sandbox.
 *
 * @example
 * ```ts
 * import { defineConfig } from "@jr2/orchestrator";
 *
 * export default defineConfig({ mcp: { notes: { command: "notes-mcp", args: ["--root", "/work"] } } });
 * ```
 */
export type McpStdioServer = {
  /** A program of the Sandbox Image. */
  command: string;
  /** Its arguments. */
  args?: readonly string[];
  /** How long one call can run, such as `"90s"`. Default `"60s"`. */
  timeout?: `${number}s` | `${number}m` | `${number}h`;
};

/** One MCP server of the Instance: a {@link McpRemoteServer} (`url`) or a {@link McpStdioServer}
 * (`command`). */
export type McpServer = McpRemoteServer | McpStdioServer;

// The agent-runtime section (ADR-0018): what the stock Harness image consumes alongside the Agent
// definition each Turn hands it (ADR-0049). It is apart from `sandbox` on purpose: `sandbox` is
// the Sandbox's pod, and model concerns are the Harness's, in the Custodian.
//
// It declares what this instance can REACH — endpoints, credentials, trust — and never WHICH
// model to use (ADR-0018). This config holds no instance-wide `model` default and no Agent
// roster: an Agent is an actor slot on ONE Machine, whose definition rides the Turn (ADR-0049).
// One definition value may still be carried by several Machines, so the variation that matters is
// per-definition and per-invocation, which one global default serves not at all.
/** What the Harness can reach: the model endpoints, their credentials, and the CAs it trusts. It
 * never says which model an Agent uses: each Agent's definition names its model. */
export type HarnessConfig = {
  // Preflighted from inside the cluster by `jr2 up` (ADR-0019); its `secret` is held (ADR-0059).
  /** A custom model provider, such as a vLLM or Ollama endpoint. See {@link HarnessProvider}.
   * Default: none; the Agents use catalog providers only. */
  provider?: HarnessProvider;
  // A gateway that serves the provider's own API (ADR-0059).
  /** Catalog providers whose calls go to another endpoint, such as a gateway, keyed by the catalog
   * provider id: `anthropic`, `openai`, and so on. See {@link CatalogReach}. A key that is not a
   * catalog provider with a known model key is refused:
   * `harness.catalog.<id>: "<id>" is not a pi catalog provider jr2 knows a key for`. Default:
   * each provider's own endpoint. */
  catalog?: Readonly<Record<string, CatalogReach>>;
  // Values read from `process.env`/`.env` are materialized into the instance-owned Secret by
  // `jr2 up`. A known model key here is refused (ADR-0059).
  /** Env vars of the Harness: the `harness` container of each Custodian (each Workspace's and the
   * Instance Custodian's) and the check container of the provider check pod. They never reach the
   * Sandbox, so the Agent's programs do not get them. The Harness holds Stand-ins only, so a known
   * model key is refused here: put it in the top-level `secrets` list. A name that starts with
   * `JR2_`, a trust or a proxy variable, a variable that loads code from a path (`NODE_OPTIONS`,
   * `LD_PRELOAD` and the rest), `HOME` and `PATH` are jr2's own, and are refused. See {@link HarnessEnvVar}. */
  env?: readonly HarnessEnvVar[];
  // `jr2 up` preflights that each referenced Secret and ConfigMap exists (ADR-0019), and refuses one
  // that carries a known model key (ADR-0059).
  /** Secrets and ConfigMaps that you manage, whose keys all become env vars of the Harness
   * containers, as `env` does, and never of the Sandbox. `jr2 up` reads the key names of each one,
   * refuses a key that `env` would refuse, and gives each container one entry for each key. A
   * changed value reaches the next pod; a key that you add after `jr2 up` reaches no pod until the
   * next `jr2 up`. An entry of `env` wins over a key of the same name, and jr2's own env wins over
   * both. See {@link HarnessEnvFromSource}. */
  envFrom?: readonly HarnessEnvFromSource[];
  // Only `jr2 up` reads it (host-side): it materializes the `jr2-ca` ConfigMap and runs the
  // provider preflight with the same trust (ADR-0020, ADR-0059).
  /** A path to a PEM CA bundle, relative to the Instance folder. An example is the CA of an
   * internal endpoint in front of a LAN vLLM. Commit the file: CA certificates are public. `jr2 up`
   * puts it in the `jr2-ca` ConfigMap and uses it when it checks the provider. The Harness
   * container trusts it, and so does the Custodian when it verifies a host that a Held secret is
   * bound to. */
  caBundle?: string;
};

// One pod-spec toleration, verbatim (ADR-0052): `nodeSelector` and `tolerations` are the raw
// Kubernetes shapes, the stance `HarnessEnvVar` takes for `EnvVar`.
/** One toleration of a Sandbox pod, in the Kubernetes `Toleration` shape: a node taint that the
 * pod tolerates. */
export type Toleration = {
  /** The taint key. Leave it out, with `operator: "Exists"`, to tolerate every taint. */
  key?: string;
  /** `"Equal"` matches a taint whose value is `value`; `"Exists"` matches any value. Default:
   * `"Equal"`. */
  operator?: "Exists" | "Equal";
  /** The taint value, for `operator: "Equal"`. */
  value?: string;
  /** The taint effect to tolerate: `"NoSchedule"`, `"PreferNoSchedule"` or `"NoExecute"`. Default:
   * every effect. */
  effect?: "NoSchedule" | "PreferNoSchedule" | "NoExecute";
  /** For `"NoExecute"`: how many seconds the pod stays on the node after the taint is added.
   * Default: the pod stays. */
  tolerationSeconds?: number;
};

// Where a Sandbox may land (ADR-0052). Both keys ride the Sandbox pod and each Command pod verbatim,
// and `jr2 up` reads the same predicate off the nodes to report the set. A Machine writes no label: a
// node label is a deployment fact (ADR-0050). It writes a name, its Node class, and the Instance maps
// the name to one of these.
/** One set of nodes that a Sandbox may run on. In `sandbox` itself, it is the set of each Workspace
 * that names no Node class; in `sandbox.nodeClasses`, it is the set of that class. With neither key,
 * a Sandbox runs wherever an ordinary pod runs: on a node that is not cordoned and has no taint. A
 * person puts no jr2 label on a node. Of these nodes, a Sandbox lands only on one that has the Proof
 * of each Requirement that its Workspace needs (ADR-0089). `jr2 up` reports each set and warns when
 * it is empty. */
export type SandboxPlacement = {
  /** The pod's `nodeSelector`: a Sandbox node must have every one of these labels. Default: none. */
  nodeSelector?: Readonly<Record<string, string>>;
  // No `tolerationSeconds` is added.
  /** The pod's `tolerations`, as you write them. Default: none. jr2 adds no `tolerationSeconds`.
   * Thus a tolerated `NoExecute` taint keeps a Sandbox on its node while its Lease is renewed. */
  tolerations?: readonly Toleration[];
};

// The Instance's Sandbox defaults (ADR-0052, ADR-0060).
/** The Instance's Sandbox defaults: the Sandbox nodes (see {@link SandboxPlacement}), the Node
 * classes that its Machines name, the Size of a Workspace that states none, and the env of its
 * `sandbox` container. No key names a RuntimeClass or lowers a Requirement: each is a fact of the
 * cluster, and its admin writes it with `jr2 cluster init` and `jr2 cluster accept` (ADR-0089). The
 * config load refuses a `sandbox` that is not an object:
 * `<file> at sandbox: expected an object — { nodeSelector?, tolerations?, nodeClasses?, resources?, env?, envFrom? }`.
 * A key that this type does not have fails the typecheck that `jr2 up` runs. */
export type SandboxConfig = SandboxPlacement & {
  // Complete, never a patch of the two keys above (ADR-0052): a class is an alternative to them, as a
  // StorageClass is to the default one. Spread a `const` to share a part.
  /**
   * The Node classes: for each name that a Machine gives as `workspace(body, { nodeClass })`, the
   * nodes where its Sandbox and its Command pods run, as `{ nodeSelector?, tolerations? }`. An
   * example is `{ highmem: { nodeSelector: { pool: "highmem" } } }`. A class replaces
   * `sandbox.nodeSelector` and `sandbox.tolerations` for its Workspaces and takes nothing from them,
   * so `{ highmem: {} }` is each node where an ordinary pod runs. `jr2 up` and `jr2 check` refuse a
   * Machine that names a class which is not here. A class that no Machine names is permitted, and
   * `jr2 up` does not check its nodes. A class gives no device and no Size. Default: none. The
   * config load refuses each other key of a class:
   * `<file> at sandbox.nodeClasses.<name>.<key> is not accepted — a Node class is { nodeSelector?, tolerations? } …`.
   */
  nodeClasses?: Readonly<Record<string, SandboxPlacement>>;
  // The Sandbox's trust tier (ADR-0059, ADR-0076): the env of the Agent's tools and builds. The
  // operator puts it in the `sandbox` container alone; `harness.env` is the other tier.
  /** Env vars of the `sandbox` container of each Sandbox: each program that an Agent starts there,
   * and a person's shell, get them. They never reach a Custodian, the Harness or the provider check
   * pod. The Agent reads each value, so a known model key is refused here: put it in the top-level
   * `secrets` list. A name that starts with `JR2_`, a trust or a proxy variable, a variable that
   * loads code from a path (`LD_PRELOAD` and the rest), a name that jr2 sets in the container
   * (`PATH`, `HOME`, the CPU hints), and the name of a Held secret are refused. See
   * {@link SandboxEnvVar}. */
  env?: readonly SandboxEnvVar[];
  /** Secrets and ConfigMaps that you manage, whose keys all become env vars of the `sandbox`
   * container, as `env` does. `jr2 up` reads the key names of each one, refuses a key that `env`
   * would refuse, and gives the container one entry for each key. A changed value reaches the next
   * pod; a key that you add after `jr2 up` reaches no pod until the next `jr2 up`. An entry of `env`
   * wins over a key of the same name, and jr2's own env wins over both. See
   * {@link SandboxEnvFromSource}. */
  envFrom?: readonly SandboxEnvFromSource[];
  // NEVER an override of a Size a Machine states: a Size is a fact of the Machine, and its one
  // override path is `customize(machine, { resources })` (ADR-0060).
  /**
   * The Size of a Workspace that states no Size at all: `{ limits: { memory, cpu } }` and nothing
   * else. The kit default fills a field that it leaves out. It never changes a Size that a Machine
   * states: to change that, use `customize(machine, { resources })`. Default: the kit default,
   * memory `2Gi` and cpu `1`. jr2 reserves the whole Size and enforces the cpu limit. See
   * {@link Size} for the refusals, such as
   * `<file> at sandbox.resources.requests is not accepted`.
   */
  resources?: Size;
};

// The pods of Scripts and Queries (ADR-0052, ADR-0090). The size is by selection and not a key of a Node class: a
// Node class is placement and nothing else.
/** The number of ready script pods that jr2 holds for each selection of nodes that a Workspace with a Script has. */
export type ReadyScriptPods = {
  /** The number for each selection that `nodeClasses` does not name, the Instance's own selection too, from 0 to 256.
   * Default 1. */
  default?: number;
  /** The number for the Workspaces of a Node class, from 0 to 256, by the name that `sandbox.nodeClasses` has. */
  nodeClasses?: Readonly<Record<string, number>>;
};

/**
 * The bounds on the pods that run the functions of Scripts and Queries. Each number is a whole number.
 *
 * The config load refuses:
 * - another value: `<file> at functions.<key>: <value> is not a whole number of <0|1> or more`
 * - another key: `<file> at functions.<key>: not a field`, and the keys that it has
 * - more than 256 ready script pods: `<file> at functions.<key>: <value> is above 256, the most of one selection`
 * - a Node class that the config does not have: `<file> at functions.readyScriptPods.nodeClasses.<name>:
 *   sandbox.nodeClasses has no Node class of this name`.
 */
export type FunctionsConfig = {
  /**
   * How many ready script pods jr2 holds for each selection of nodes that a Workspace with a Script has: one number for
   * each selection, or `{ default?, nodeClasses? }`. Default 1. A ready pod makes the first Script of a Workspace start
   * with no wait for a new kernel, and it holds about 1.1 GiB of a node. `0` is permitted: a Script there waits for a new
   * pod. At most 256. An Instance in which no Workflow has a Script holds none.
   */
  readyScriptPods?: number | ReadyScriptPods;
  /** How many query pods can exist at one time, 1 or more. A Query above it waits, and the wait is not in its timeout.
   * Default 16. */
  maxQueryPods?: number;
  /** How many query pods can start in one second, 1 or more. A Query above it waits, and the wait is not in its timeout.
   * Default 2. */
  queryPodStartsPerSecond?: number;
};

/** The default of `functions.readyScriptPods` for each selection (ADR-0052). */
export const READY_SCRIPT_PODS_DEFAULT = 1;
/** The most ready script pods of one selection. The operator refuses a converged ConfigMap with a larger size, and a test
 * of it reads this number (packages/operator/internal/workspace/function_test.go). */
const MAX_READY_SCRIPT_PODS = 256;
/** The default of `functions.maxQueryPods` (ADR-0090). */
export const MAX_QUERY_PODS_DEFAULT = 16;
/** The default of `functions.queryPodStartsPerSecond` (ADR-0090). */
export const QUERY_POD_STARTS_PER_SECOND_DEFAULT = 2;

/** The three values of `functions`, each with its default (ADR-0052, ADR-0090). */
export type FunctionBounds = {
  /** How many ready script pods jr2 holds for a selection: the one of a Node class, or with no name the Instance's own. */
  readyScriptPods(nodeClass?: string): number;
  readonly maxQueryPods: number;
  readonly queryPodStartsPerSecond: number;
};

/** The values of `functions`, with the defaults. The config load checked the shape (`checkFunctions`). */
export function functionBounds(functions: FunctionsConfig | undefined): FunctionBounds {
  const ready = functions?.readyScriptPods;
  const sizes: ReadyScriptPods = typeof ready === "number" ? { default: ready } : (ready ?? {});
  const standard = sizes.default ?? READY_SCRIPT_PODS_DEFAULT;
  return {
    readyScriptPods: (nodeClass) =>
      nodeClass !== undefined && sizes.nodeClasses !== undefined && Object.hasOwn(sizes.nodeClasses, nodeClass)
        ? sizes.nodeClasses[nodeClass]!
        : standard,
    maxQueryPods: functions?.maxQueryPods ?? MAX_QUERY_PODS_DEFAULT,
    queryPodStartsPerSecond: functions?.queryPodStartsPerSecond ?? QUERY_POD_STARTS_PER_SECOND_DEFAULT,
  };
}

// The PriorityClasses jr2's pods run under (ADR-0060). Absent, `jr2 up` creates two,
// cluster-scoped, beside the CRDs.
/**
 * The PriorityClasses that jr2's pods run under. Absent, `jr2 up` creates two: `jr2-control`
 * (value 100000, `PreemptLowerPriority`) and `jr2-sandbox` (value 1000, `preemptionPolicy: Never`).
 * Thus an ordinary pod cannot preempt a live Workspace, and a Sandbox that waits for a node evicts
 * no pod. A cluster with its own scheme names its existing classes here, and `jr2 up` then creates
 * none for that key. The config load refuses any other key:
 * `<file> at priorityClasses<path>: <problem> — { control?, sandbox? }, each the name of an existing PriorityClass`.
 */
export type PriorityClasses = {
  /** An existing PriorityClass for the Orchestrator, the operator and the Repo cache agent.
   * Default: `jr2-control`, which `jr2 up` creates. */
  control?: string;
  /** An existing PriorityClass for the Sandboxes, the Instance Harness, and the pods that run a Script or a Query.
   * Default: `jr2-sandbox`, which `jr2 up` creates. */
  sandbox?: string;
};

/**
 * The Workflows that one scope of a Caller opens (ADR-0078): `"all"` for every Workflow, or a list
 * of Workflow names. A Chart wrapper's name in the list also opens each named Chart of that wrapper
 * (`plan` opens `plan/weekly`), because a named Chart runs its wrapper's Machine. A named Chart's
 * own name (`plan/weekly`) opens that Chart alone.
 */
export type ScopeGrant = "all" | readonly string[];

/**
 * What a Caller may do: five scopes, each one for the Workflows that it names (ADR-0078). A scope
 * that is absent opens nothing. Which scope opens which route is in the HTTP API Reference.
 *
 * A Caller's scope does not limit what its run dispatches: a Caller with `start` on `triage` starts
 * a run whose Machine can dispatch `deploy`. The Machine is the author's, and it is the boundary of
 * what its run does.
 */
export type Scopes = {
  /** Start a run. */
  start?: ScopeGrant;
  /** Answer a Gate, and read a run's open Gates without its context. A list item
   * `{ workflow, gates }` opens only the Gates that it names, by invoke id (see {@link GateGrant}). */
  answer?: AnswerGrant;
  /** Cancel a run. */
  cancel?: ScopeGrant;
  /** Read a run's state: its status, its context and its feed. */
  read?: ScopeGrant;
  /** Send a Steering message to an Agent of a run. */
  steer?: ScopeGrant;
};

/**
 * The Gates that the `answer` scope opens (ADR-0078): `"all"`, or a list in which each item is a
 * Workflow name, which opens every Gate of that Workflow, or a {@link GateGrant}, which opens only
 * the Gates that it names: `["triage", { workflow: "deploy", gates: ["approve"] }]`.
 */
export type AnswerGrant = "all" | readonly (string | GateGrant)[];

/**
 * Some Gates of one Workflow, in the `answer` scope (ADR-0078). A Gate's name is its invoke id: the
 * static name that it has in the Machine that invokes it, and the id that its events carry as their
 * sender (ADR-0011). That is the invoke `id` that the author wrote, or else the key path of its
 * gated state below the root of that Machine (`body.humanReview`). One name opens every Gate of the
 * Workflow with that id, in each child of a Pool too.
 *
 * `jr2 up` refuses an item for a Workflow that the Assembly does not have, a name that no Machine
 * of the Workflow has, and a name that Gates in more than one Machine of the Workflow have. A Chart
 * wrapper's item (`{ workflow: "plan", gates }`) opens those Gates in each Chart of `plan` too, and
 * `jr2 up` checks its names against the wrapper's Machines and its Chart files. A runtime Chart is
 * not in the Assembly, so `jr2 up` cannot check its Gates: a name that no Machine and no Chart file
 * of the wrapper has, and an item for a runtime Chart (`plan/weekly` with no Chart file), are
 * warnings, not refusals.
 */
export type GateGrant = {
  /** The Workflow, as a bare name in the list names it. */
  workflow: string;
  /** The Gates' names. */
  gates: readonly string[];
};

/** The name of one scope of a Caller (ADR-0078). */
export type Scope = keyof Scopes;

/** Every scope, in the order a reader meets them. */
export const SCOPES: readonly Scope[] = ["start", "answer", "cancel", "read", "steer"];

/**
 * One named Caller token (ADR-0078). `jr2 up` makes its value once, in a Secret of its own, and
 * gives the Orchestrator only the sha-256 of the value. `jr2 caller token <name>` prints the value,
 * and `jr2 caller rotate <name>` makes a new one.
 */
export type CallerToken = {
  /** What the token may do. See {@link Scopes}. */
  may: Scopes;
};

/**
 * The Callers of an Instance that do not hold the Instance token (ADR-0078). The CLI on a kube
 * context is the Caller `token/instance`, which needs no entry. When the config loads, a bad entry
 * is refused: `<file> at callers<path>: <problem>`, followed by the shape of the block.
 */
export type CallersConfig = {
  // The name is part of a Secret's name (`jr2 up`), so it is a DNS label. `instance` is the
  // Instance token's Caller name, so no named token takes it.
  /** The named Caller tokens, by name. A name is lowercase letters, digits and `-`, at most 40
   * characters, from a letter to a letter or digit. The config load refuses `instance`, the
   * Instance token's name. A name that the config no longer declares stops working at the next
   * `jr2 up`. */
  tokens?: Readonly<Record<string, CallerToken>>;
  /** The identity providers whose JWTs are Callers. See {@link JwtIssuer}. Two entries with one
   * `issuer` are refused. */
  issuers?: readonly JwtIssuer[];
};

/**
 * One identity provider whose JWTs are Callers (ADR-0078). For each bearer that is a JWT with this
 * `issuer` in its `iss` claim, jr2 checks the signature against the issuer's published keys, and the
 * issuer, the audience and the expiry. A JWT that fails a check is 401.
 *
 * The Caller's name is the `sub` claim, and the name that jr2 shows is the `email` claim; `claims`
 * names other claims. Its scopes come from the values of one claim, a list of groups or roles,
 * through `groups`: each value that `groups` names adds its scopes. A JWT that gets no scope is 403
 * on every route that needs a scope. jr2 never treats it as read-only.
 *
 * The Orchestrator fetches the keys from the issuer: this is its one call out of the Instance, and
 * it spends no secret (ADR-0068). It keeps the keys for 10 minutes, and fetches them again at once
 * for a JWT whose key it does not know, at most once each 30 seconds, so a key that the issuer
 * rotated works with no restart.
 */
export type JwtIssuer = {
  /** The issuer's URL, exactly as the `iss` claim gives it, such as `https://dex.example.com`. */
  issuer: string;
  /** The audience that a JWT must name in its `aud` claim: for a login, the client id. */
  audience: string;
  /** The URL of the issuer's public keys (a JWKS). Default: the `jwks_uri` of the issuer's
   * `/.well-known/openid-configuration`. */
  jwks?: string;
  /** The claims to read. Default: `{ name: "sub", shown: "email", groups: "groups" }`. */
  claims?: {
    /** The claim that is the Caller's name. Use a claim that the provider never reassigns. */
    name?: string;
    /** The claim that is the name that jr2 shows. */
    shown?: string;
    /** The claim that holds the list of groups or roles that `groups` maps to scopes. */
    groups?: string;
  };
  /** The scopes that each value of the groups claim gives, such as
   * `{ "jr2-ops": { start: "all", answer: "all" } }`. A JWT with more than one value gets the scopes
   * of each, joined. A value that is not here gives nothing. */
  groups: Readonly<Record<string, Scopes>>;
  /** The Console offers a login against this issuer (ADR-0032): OIDC, the authorization code flow
   * with PKCE, as a public client, with `audience` as the client id. Register the client as public
   * (no secret), with the Console's root (`https://<console>/`) as its redirect URI. The Console
   * reads the issuer and the client id before the login, from the open route
   * `GET /console/config`: both are public values. A login needs the Console on https or on
   * localhost, and the issuer must let the Console's origin call its discovery document and its
   * token endpoint (CORS). Default: `false`, because an issuer for machines (a CI provider's
   * tokens) has no login page. */
  login?: boolean;
};

/**
 * How long jr2 keeps an ended run, and the volume that keeps it (ADR-0065). When the config loads,
 * a bad field is refused: `<file> at runs.<field>: <problem>`.
 *
 * @example
 * ```ts
 * import { defineConfig } from "@jr2/orchestrator";
 *
 * export default defineConfig({ runs: { retain: "90d", volume: "20Gi" } });
 * ```
 */
export type RunsConfig = {
  /** How long jr2 keeps an ended run: its row, its conversations and the hook log. A number and
   * `m`, `h`, `d` or `w`, such as `"90d"`. At least `"1h"`, with no upper limit. A live run is
   * never removed. Default: `"30d"`. */
  retain?: `${number}${"m" | "h" | "d" | "w"}`;
  /** The size of the Orchestrator's state volume claim: a number and a unit, such as `"5Gi"` or
   * `"500Mi"` (a number with no unit is refused). Default: `"5Gi"` for a
   * new claim; unset, `jr2 up` keeps the size of a claim that exists. A larger size grows the
   * claim where its StorageClass allows expansion, else `jr2 up` refuses it. A smaller size is
   * refused: Kubernetes never makes a claim smaller. */
  volume?: string;
};

/** `runs.retain` when the config sets none (ADR-0065). */
export const RUNS_RETAIN_DEFAULT = "30d";
/** The shortest `runs.retain` (ADR-0065). */
export const RUNS_RETAIN_MIN_MS = 3_600_000;
/** The size of a new state volume claim when the config sets no `runs.volume` (ADR-0065). */
export const STATE_VOLUME_DEFAULT = "5Gi";

/**
 * The Orchestrator's metrics (ADR-0087). The Orchestrator always serves its metrics at
 * `GET /metrics` on port 9464, plain HTTP with no token, in OpenMetrics text. The Service port and
 * the container port are named `metrics`, and the Orchestrator's NetworkPolicy admits the port from
 * each source. This key only tells `jr2 up` to write the objects that a Prometheus Operator reads.
 * When the config loads, a bad field is refused: `<file> at metrics.<field>: <problem>`.
 *
 * @example
 * ```ts
 * import { defineConfig } from "@jr2/orchestrator";
 *
 * export default defineConfig({ metrics: { serviceMonitor: { labels: { release: "prometheus" } } } });
 * ```
 */
export type MetricsConfig = {
  /** `true`, or the labels by which the cluster's Prometheus selects a ServiceMonitor, such as
   * `{ labels: { release: "prometheus" } }` for kube-prometheus-stack. A label key or value must be
   * one that Kubernetes accepts, and a key of jr2's own (`app.kubernetes.io/managed-by`, or a key
   * with the prefix `jr2.dev/`) is refused.
   *
   * Set, `jr2 up` first reads the CRD `servicemonitors.monitoring.coreos.com`. When the cluster has
   * no such CRD, `jr2 up` refuses and applies nothing. Then, after the Instance's objects and its Assembly, it writes
   * two ServiceMonitors with these labels. The first is `jr2-orchestrator` in the Instance's
   * namespace: it selects the Orchestrator's Service and scrapes its port `metrics` over `http`. The
   * second is `jr2-operator` in `jr2-system`: it scrapes the operator's port `https` with the
   * scraper's own ServiceAccount token. The operator answers that token only when its identity may
   * `get` the URL `/metrics` that is not a resource: bind the Prometheus ServiceAccount to the
   * ClusterRole `jr2-metrics-reader`, which the operator's manifest has, or the operator's target is
   * down (403). `jr2 up` writes the second only when it manages the operator
   * (`operator.manage` is not `false`). The operator is one for each cluster, so the labels of the
   * last converge of any Instance win on it. A converge never deletes it: `jr2 cluster remove` removes
   * it with `jr2-system`. With `operator.manage: false`, the operator's ServiceMonitor is the
   * cluster admin's.
   *
   * The person who runs `jr2 up` needs `list` on `customresourcedefinitions` (cluster-scoped), and
   * `get`, `create` and `patch` on `servicemonitors.monitoring.coreos.com` in the Instance's
   * namespace, and also in `jr2-system` when `jr2 up` manages the operator.
   *
   * Unset or `false`, `jr2 up` reads no CRD. It deletes the ServiceMonitor `jr2-orchestrator` of the
   * Instance's namespace when it finds one, which needs `get` and `delete` on
   * `servicemonitors.monitoring.coreos.com` there. `jr2 down` removes it with the namespace.
   * Default: `false`. */
  serviceMonitor?: boolean | { labels: Readonly<Record<string, string>> };
};

const METRICS_HINT = 'metrics is { serviceMonitor?: true | { labels: { release: "prometheus" } } } (ADR-0087)';
// The forms that Kubernetes accepts for a label (its `IsQualifiedName` and `IsValidLabelValue`).
const LABEL_NAME = /^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/;
const LABEL_PREFIX = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

/** Why Kubernetes refuses `key` as a label key, or undefined when it accepts it. */
function labelKeyProblem(key: string): string | undefined {
  const slash = key.lastIndexOf("/");
  const prefix = slash < 0 ? undefined : key.slice(0, slash);
  const name = slash < 0 ? key : key.slice(slash + 1);
  if (prefix !== undefined && (prefix.length > 253 || !LABEL_PREFIX.test(prefix))) {
    return "its prefix is not a DNS subdomain of at most 253 characters";
  }
  if (name.length > 63 || !LABEL_NAME.test(name)) {
    return "its name is not 1 to 63 characters of [A-Za-z0-9-_.] that start and end with a letter or a digit";
  }
  return undefined;
}

/** A key that jr2 writes on its ServiceMonitors (ADR-0087): `app.kubernetes.io/managed-by`, or a key
 * with the prefix `jr2.dev/`. */
const isJr2LabelKey = (key: string): boolean => key.startsWith("jr2.dev/") || key === "app.kubernetes.io/managed-by";

/** `metrics`' SHAPE (ADR-0087): `serviceMonitor` a boolean, or `{ labels }` with label keys and
 * values that Kubernetes accepts. */
export function checkMetrics(metrics: unknown, where: string): void {
  if (typeof metrics !== "object" || metrics === null || Array.isArray(metrics)) {
    throw new Error(`${where} at metrics: expected an object — ${METRICS_HINT}`);
  }
  for (const key of Object.keys(metrics)) {
    if (key !== "serviceMonitor") throw new Error(`${where} at metrics.${key}: not a field — ${METRICS_HINT}`);
  }
  const { serviceMonitor } = metrics as { serviceMonitor?: unknown };
  if (serviceMonitor === undefined || typeof serviceMonitor === "boolean") return;
  if (typeof serviceMonitor !== "object" || serviceMonitor === null || Array.isArray(serviceMonitor)) {
    throw new Error(`${where} at metrics.serviceMonitor: expected true, false or { labels } — ${METRICS_HINT}`);
  }
  for (const key of Object.keys(serviceMonitor)) {
    if (key !== "labels") {
      throw new Error(`${where} at metrics.serviceMonitor.${key}: not a field — ${METRICS_HINT}`);
    }
  }
  const { labels } = serviceMonitor as { labels?: unknown };
  if (typeof labels !== "object" || labels === null || Array.isArray(labels)) {
    throw new Error(
      `${where} at metrics.serviceMonitor.labels: expected an object of label keys and values — ${METRICS_HINT}`,
    );
  }
  for (const [key, value] of Object.entries(labels)) {
    const problem = labelKeyProblem(key);
    if (problem !== undefined) {
      throw new Error(
        `${where} at metrics.serviceMonitor.labels: ${JSON.stringify(key)} is not a label key: ${problem}`,
      );
    }
    if (isJr2LabelKey(key)) {
      throw new Error(
        `${where} at metrics.serviceMonitor.labels: ${JSON.stringify(key)} is a key that jr2 writes on its ` +
          "ServiceMonitors; use another key",
      );
    }
    if (typeof value !== "string" || value.length > 63 || (value !== "" && !LABEL_NAME.test(value))) {
      throw new Error(
        `${where} at metrics.serviceMonitor.labels.${key}: ${JSON.stringify(value)} is not a label value — at most 63 ` +
          "characters of [A-Za-z0-9-_.] that start and end with a letter or a digit, or empty",
      );
    }
  }
}

/**
 * The Orchestrator's traces (ADR-0087). Set, the Orchestrator sends the spans of each run to
 * `endpoint` as OTLP over HTTP in JSON: a run is one trace. It posts to `<endpoint>/v1/traces`, or
 * to `endpoint` as it is when its path ends in `/v1/traces`. So the base URL of an OTLP/HTTP
 * receiver (`http://tempo.monitoring:4318`) and its trace URL
 * (`http://tempo.monitoring:4318/v1/traces`) both work. A URL with no port means port 80 for
 * `http:` and 443 for `https:`, not 4318.
 *
 * Write the endpoint as a literal. The Orchestrator reads this file in its pod, where `.env` is
 * absent, so a value that reads `process.env` is empty there and the config is refused.
 *
 * jr2 sends no header but the content type, and no key or token: a receiver that asks for one
 * refuses each batch. An `https:` endpoint needs a certificate that the Orchestrator trusts: one of
 * a public CA, or of the cluster's own CA. No `caBundle` of the config applies. In the cluster,
 * `http:` is the usual form.
 *
 * The Orchestrator follows no redirect: write the final URL. An endpoint that answers 3xx refuses
 * each batch, and the line `spans-dropped reason=refused` gives the status. It reads at most 64 KiB
 * of an answer.
 *
 * What the trace store receives: run ids, Turn IDs, Instance IDs, effect ids, Workspace names,
 * the names of the Machine (its Workflow, Agents, Gates and states, and the state names of a Chart
 * as its planner wrote them), the id of a Pool's item (which the author's `itemId` gives), outcome
 * words and Usage. Never
 * the text of a conversation, a tool's arguments, a Steering message, an event's payload or a
 * Caller's name. Give the endpoint the trust that you give the cluster's log store.
 *
 * The Orchestrator sends in the background: nothing of a run waits for a send. It keeps at most
 * 2048 spans that wait. A span that it cannot send is lost and counted in `jr2_dropped_spans`. A
 * publish that changes the endpoint takes effect at once; one that removes `traces` stops the sends.
 *
 * When the config loads, a bad field is refused: `<file> at traces.<field>: <problem>`.
 *
 * @example
 * ```ts
 * import { defineConfig } from "@jr2/orchestrator";
 *
 * export default defineConfig({ traces: { endpoint: "http://tempo.monitoring:4318" } });
 * ```
 */
export type TracesConfig = {
  /** The URL of an OTLP/HTTP receiver: `http:` or `https:`, with no user, no password, no query,
   * no fragment, and not on a port to which `fetch` never connects (such as 6000). A literal;
   * required. */
  endpoint: string;
};

/**
 * The model that writes the title of a run (ADR-0031). A title that the start of the run gives is the
 * only title, and then jr2 does not ask the model. A run that got no title gets one from this model
 * after its start, and does not wait for it. The model reads the name and the description of the
 * Workflow and the run's input, so use one that may read the input of each of your Workflows. A run
 * with no input gets no title. When no title comes, the run shows its ID.
 *
 * The call goes through the Instance Harness, so `jr2 up` converges the Instance Custodian. A small
 * and fast model is enough. Its cost is not in the Usage of the run: the log of the Instance Harness
 * has the tokens and the cost of each title.
 *
 * When the config loads, a bad field is refused: `<file> at titles.<field>: <problem>`.
 *
 * @example
 * ```ts
 * import { defineConfig } from "@jr2/orchestrator";
 *
 * export default defineConfig({ titles: { model: "anthropic/claude-haiku-5-5" } });
 * ```
 */
export type TitlesConfig = {
  /** The model, as `<provider>/<modelId>`, as an Agent names one. `jr2 up` checks it as it checks the
   * model of an Agent, so it must be able to call a tool. A literal; required. */
  model: string;
};

const TITLES_HINT = 'titles is { model: "<provider>/<modelId>" } (ADR-0031)';

const TRACES_HINT = 'traces is { endpoint: "http://<host>:4318" }, a literal URL (ADR-0087)';

/** The ports to which `fetch` refuses to connect (the "bad ports" of the WHATWG Fetch standard). An
 * endpoint on one of them would fail each POST for the life of the process. */
const FETCH_BAD_PORTS: ReadonlySet<number> = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** `traces`' SHAPE (ADR-0087): `endpoint` an `http:` or `https:` URL with no user info, no query, no
 * fragment and no port that `fetch` refuses. An endpoint that is absent or empty is refused: in the pod, a value that reads
 * `process.env` is empty. */
export function checkTraces(traces: unknown, where: string): void {
  if (typeof traces !== "object" || traces === null || Array.isArray(traces)) {
    throw new Error(`${where} at traces: expected an object — ${TRACES_HINT}`);
  }
  for (const key of Object.keys(traces)) {
    if (key !== "endpoint") throw new Error(`${where} at traces.${key}: not a field — ${TRACES_HINT}`);
  }
  const { endpoint } = traces as { endpoint?: unknown };
  if (typeof endpoint !== "string" || endpoint === "") {
    throw new Error(
      `${where} at traces.endpoint: expected a URL, got ${endpoint === "" ? '""' : typeof endpoint} — the ` +
        `Orchestrator reads this file in its pod with no .env, so write the endpoint as a literal — ${TRACES_HINT}`,
    );
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`${where} at traces.endpoint: ${JSON.stringify(endpoint)} is not a URL — ${TRACES_HINT}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${where} at traces.endpoint: ${JSON.stringify(endpoint)} is not an http: or https: URL`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(
      `${where} at traces.endpoint: the URL has a user or a password; jr2 sends no credential to the endpoint`,
    );
  }
  if (url.search !== "" || url.hash !== "" || endpoint.includes("?") || endpoint.includes("#")) {
    throw new Error(`${where} at traces.endpoint: ${JSON.stringify(endpoint)} has a query or a fragment`);
  }
  if (url.port !== "" && FETCH_BAD_PORTS.has(Number(url.port))) {
    throw new Error(
      `${where} at traces.endpoint: port ${url.port} is a port to which fetch never connects (a "bad port" of ` +
        `the Fetch standard); give the collector another port, such as 4318`,
    );
  }
}

/** The labels of the ServiceMonitors that `jr2 up` writes (ADR-0087), or undefined when the config
 * asks for none. */
export function serviceMonitorLabels(metrics: MetricsConfig | undefined): Readonly<Record<string, string>> | undefined {
  const sm = metrics?.serviceMonitor;
  if (sm === undefined || sm === false) return undefined;
  return sm === true ? {} : sm.labels;
}

/** How long an ended run is kept, in milliseconds: `runs.retain`, or the default. The config load
 * refuses a bad value, so here a bad one reads as the default. */
export function retainMs(runs: RunsConfig | undefined): number {
  const ms = runs?.retain === undefined ? undefined : periodMs(runs.retain);
  return ms !== undefined && ms >= RUNS_RETAIN_MIN_MS ? ms : periodMs(RUNS_RETAIN_DEFAULT)!;
}

/**
 * The shape of `jr2.config.ts`: the deployment facts of an Instance, which a Machine cannot carry.
 * It holds the Instance's name, its secrets, how the cluster authenticates to Repos, what the
 * Harness can reach, where Sandboxes run, and where images go. It names no Repo, no model and no
 * Sandbox Image: a Machine names those itself.
 *
 * Every field is optional, and an Instance can run with no `jr2.config.ts`. Write the file as
 * `export default defineConfig({ … })`. When the config loads, a file with no default export is
 * refused: `` <file> has no default export (use `export default defineConfig({…})`) ``. The load also
 * checks the shape of each field it can; each refusal names the field. `jr2 up` checks the rest.
 *
 * @see docs/reference/config.md
 * @see docs/get-started/connect-a-model.md
 * @see docs/concepts/secrets-and-trust.md
 * @see docs/reference/decisions/0050-what-code-names-config-declares-what-the-cli-names-discovery-finds.md
 */
export type JR2Config = {
  // The instance's identity (ADR-0019).
  /** The Instance's name. Its Kubernetes namespace is this name (`-n` overrides it), and
   * `jr2 up` labels every object that it owns with it. Default: the name of the Instance folder. */
  name?: string;
  // One list for both sides (ADR-0068). Naming is the placement; `hosts` is a Held secret's
  // binding, never its placement: an entry nothing names goes nowhere.
  /** Every secret of the Instance, in one list. A secret goes where something names it. A Held
   * secret goes where a `workspace()` lists it under `secrets` or an Agent's provider reads it. An
   * Effect secret goes where an Effect names it with `secret("name")`. Its `hosts` is a Held
   * secret's binding, never its placement: an entry that nothing names goes nowhere. A model API
   * key goes here, never in `harness.env`. See {@link SecretEntry}. Each entry is checked when the
   * config loads: `<file> at secrets[<i>]<path>: <problem>`, followed by the shape of an entry. */
  secrets?: readonly SecretEntry[];
  // NOT a list of Repos (ADR-0051): a Machine names those itself, through its `workspace()`'s Repo
  // Slots, and whether the instance has a data plane at all is read off the registered Machines.
  /** How the cluster authenticates to Repos, and the match that a per-run url must pass. It is not
   * a list of Repos: a Machine names its Repos in the Repo Slots of its `workspace()`. See
   * {@link GitConfig}. */
  git?: GitConfig;
  /** What the Harness can reach: a custom model provider, gateways for catalog providers, env
   * vars, and CAs. See {@link HarnessConfig}. */
  harness?: HarnessConfig;
  // The Instance's default Egress list (ADR-0084). A `workspace()` that states its own replaces it
  // for that Workspace. The Instance Custodian has no Sandbox, so it has no Egress list.
  /** The Egress list, what a Sandbox may reach: {@link EgressEntry}. A `workspace()` can replace
   * it. A host that jr2 itself calls needs no entry. */
  egress?: readonly EgressEntry[];
  // Applied by `jr2 up` alone (ADR-0019); the Orchestrator never reads the folder, and the Assembly has none of it.
  /** The folder of the Instance manifests, relative to the Instance folder, or `false` for none. `jr2 up` applies each
   * object of its `*.yaml`, `*.yml` and `*.json` files to the Instance's namespace, and reads no subfolder. They are the
   * objects that the Instance needs there and that jr2 does not make, such as an `ExternalSecret` or an `HTTPRoute`. When
   * a file is gone, `jr2 up` deletes its object. Clusters differ, so the value can read `process.env`:
   * `manifests: process.env.MANIFESTS ?? "manifests"`. A folder that this field names must exist. `jr2 up` and
   * `jr2 check` refuse a `Secret`, because its value would be in git, an object of jr2's own, and an object that states
   * a namespace other than the Instance's. `jr2 up` also refuses a kind that the cluster does not have, and an object of
   * the whole cluster. Default: `"manifests"`, when the folder exists. */
  manifests?: string | false;
  // See `SandboxPlacement` (ADR-0052) and `SandboxConfig` (ADR-0060).
  /** Which nodes are Sandbox nodes, and the Size of a Workspace that states none. Default: a
   * Sandbox runs wherever an ordinary pod runs, at the kit's Size. See {@link SandboxConfig}. */
  sandbox?: SandboxConfig;
  // See `PriorityClasses` (ADR-0060).
  /** Existing PriorityClasses to use in place of the two that `jr2 up` creates. See
   * {@link PriorityClasses}. */
  priorityClasses?: PriorityClasses;
  // See `CallersConfig` (ADR-0078).
  /** The Callers that act on the Instance with a credential of their own, and what each may do.
   * Default: none; only the Instance token acts. See {@link CallersConfig}. */
  callers?: CallersConfig;
  // An allowlist, never a pattern (ADR-0078): the Console needs no entry.
  /** The origins from which a browser app may call the Instance's HTTP API, such as
   * `https://ops.example.com`. Each entry is an origin alone: a scheme, a host and an optional port,
   * with no path. Default: none. The Console is served from the Orchestrator's own origin, so it
   * needs no entry. The config load refuses an entry that is not an origin:
   * `<file> at cors[<i>]: <entry> is not an origin — scheme://host[:port], with no path`. */
  cors?: readonly string[];
  // A Hook is a Caller with `answer` alone (ADR-0078); its door is `POST /hooks/:name` (ADR-0011).
  /** The Hooks of the Instance, by name: each one is a door, `POST /hooks/<name>`, for one outside
   * service. A Hook's value comes from its kind's constructor, which the config imports:
   * `github({ secret: secret("GH_HOOK") })`, `gitlab({ secret: secret("GL_HOOK"), may })`,
   * `discord({ publicKey: "…" })`. `may.answer` names the Workflows whose Gates the Hook may answer,
   * every Workflow by default. A Hook never starts a run. A name has the rule of a Caller token's
   * name. When the config loads, a bad entry is refused: `<file> at hooks.<name>: <problem>`.
   * Default: none. */
  hooks?: Readonly<Record<string, Hook>>;
  // Reach for tools (ADR-0079): a name of the author's, so an Agent's definition and an Effect name
  // a server without its url or its secret.
  /** The MCP servers, by a name of yours: `[a-z][a-z0-9-]*`, not `jr2`. A remote server has a
   * `url` (`https://` with a secret), a `secret` (a name of the `secrets` list; with no `hosts`, it
   * is bound to the url's host) and a `timeout` (default `"60s"`). A stdio server has a `command`
   * of the Sandbox Image, its `args` and a `timeout`. An Agent names a server in its `mcp` list.
   * Default: none. See {@link McpServer}. */
  mcp?: Readonly<Record<string, McpServer>>;
  // The history (ADR-0065): how long an ended run is kept, and the volume that keeps it.
  /** How long ended runs are kept, and the volume size. Default: `{ retain: "30d", volume: "5Gi" }`. */
  runs?: RunsConfig;
  // The pods of Scripts and Queries (ADR-0052, ADR-0090).
  /** How many ready script pods jr2 holds, and the two bounds on query pods. Default:
   * `{ readyScriptPods: 1, maxQueryPods: 16, queryPodStartsPerSecond: 2 }`. See {@link FunctionsConfig}. */
  functions?: FunctionsConfig;
  // The metrics port is always on (ADR-0087); this key only asks `jr2 up` for the ServiceMonitors.
  /** The ServiceMonitors that `jr2 up` writes for a Prometheus Operator. Default: none. The
   * Orchestrator serves its metrics on port 9464 with or without them. See {@link MetricsConfig}. */
  metrics?: MetricsConfig;
  // A literal, not env: the Orchestrator reads it in its pod, where `.env` is absent (ADR-0087).
  /** The OTLP/HTTP receiver to which the Orchestrator sends the spans of each run. Default: none;
   * the Orchestrator sends no span. See {@link TracesConfig}. */
  traces?: TracesConfig;
  // The one model that the Instance itself names, and not an Agent's definition (ADR-0018, ADR-0031).
  /** The model that writes the title of each run that got none at its start. Default: none; such a
   * run shows its ID. See {@link TitlesConfig}. */
  titles?: TitlesConfig;
  // Deployment-varying — resolve from env (ADR-0019).
  /** The image registry prefix to which `jr2 up` pushes the images that it builds, such as
   * `registry.example.com/team`. It changes between deployments, so read it from `process.env`
   * (`.env`). Default: none; `jr2 up` loads the images into the kind cluster. On another cluster, it
   * refuses to build an image:
   * `` context <context> is not a kind cluster and no `registry` is configured ``. */
  registry?: string;
  // Deployment-varying — resolve from env. Seeding that mirror is a deliberate, instance-less act
  // (`jr2 kit push`), never a side effect of `jr2 up` (ADR-0044).
  //
  // Separate from `registry` on purpose: `registry` addresses images THIS converge builds,
  // `kitRegistry` addresses artifacts the kit already published. One key for both would make every
  // private-registry user mirror the Kit images they could have pulled from the home.
  /** The registry from which this cluster pulls the published Kit images: a mirror for a cluster
   * that is self-hosted, air-gapped, or mirror-only. Default: none; the cluster pulls from the
   * canonical home, `ghcr.io/snapwich/jr2-harness:<version>` and the others. Set, the cluster pulls
   * the same tags from `<kitRegistry>/jr2-harness:<version>`. Fill the mirror with
   * `jr2 kit push <registry>`; `jr2 up` never pushes to it. Read it from `process.env` (`.env`). */
  kitRegistry?: string;
  // Deployment-varying — resolve from env (ADR-0045). Present → ABSOLUTE: derivation is skipped
  // (still intersected, so an unpublished platform is a named error, never a silent build).
  //
  // The escape hatch for the two cases derivation cannot see: a pool that autoscales from zero (no
  // nodes to read yet), and a polluted set (an amd64 GPU pool beside arm64 workers, where the
  // derived pair would cost a needless qemu cross-build). Not additive or subtractive.
  /** The platforms for which `jr2 up` builds its images, as docker platform strings, such as
   * `["linux/arm64"]`. Default: the platforms of the cluster's schedulable nodes that the kit
   * releases images for. `jr2 up` reports a node platform that it skips.
   *
   * Set it when the nodes cannot tell. One case is a node group that scales up from zero. Another
   * is a set of nodes that need no image, such as an amd64 GPU group beside arm64 nodes. When you
   * set it, it replaces the default. It adds to nothing and removes from nothing. The kit releases
   * images for `linux/amd64` and `linux/arm64` only, so `jr2 up` refuses any other:
   * `` `platforms` names <platforms> — the kit releases images for linux/amd64, linux/arm64 and nothing else ``. */
  platforms?: readonly string[];
  // Kit development territory (ADR-0019).
  /** Settings of the operator layer, for kit development. */
  operator?: {
    /** `false`: `jr2 up` does not converge the operator, and you run its controller yourself.
     *
     * Your operator runs as the ServiceAccount `jr2-controller-manager` of `jr2-system`, which the
     * packaged manifest `manifests/operator.yaml` names. Its ClusterRole writes pods and ConfigMaps
     * in each namespace, so the admission policy `jr2-operator-boundary`, with its binding, holds
     * those writes to the namespaces of the jr2 Instances. `jr2 cluster init` applies both. `jr2 up`
     * reads both before its first write and refuses, and says to run `jr2 cluster init`, when one
     * is absent or is not the one that the Instance's Kit applies: after an upgrade of the Kit, the
     * cluster's admin runs `jr2 cluster init` again. The Deployment of the packaged manifest runs
     * under the PriorityClass `jr2-control`, which `jr2 up` makes unless `priorityClasses.control`
     * names another.
     *
     * When a Machine composes a Sandbox, your operator signs each pair's capability at the Repo
     * cache with an Ed25519 key. Then the cluster's admin makes two objects in `jr2-system`: the
     * Secret `jr2-capability-key` with the key `private.pem`, the PKCS #8 PEM of the private key,
     * which your operator mounts; and the ConfigMap `jr2-capability-key` with the key `public`,
     * the base64 of the 32 bytes of the public key. `jr2 up` reads only the ConfigMap and writes
     * the public key into the Repo cache's config, so it needs no right on the Secrets of
     * `jr2-system`. When the ConfigMap is absent, or its `public` is not the base64 of 32 bytes,
     * `jr2 up` refuses and names the ConfigMap. With `true`, `jr2 up` makes the Secret when it is
     * absent, and at each converge it applies the ConfigMap from the Secret's public key.
     *
     * With `false`, `jr2 up` makes no pod and writes no object in `jr2-system`, and it runs no Trial
     * of a Proof (ADR-0089). Only the Trial of the Fence in the Instance's namespace runs: it gates that
     * converge and gives no Proof. `jr2 up` reads three ConfigMaps in `jr2-system`: `jr2-capability-key`; the
     * cluster's record `jr2-cluster`, which names the RuntimeClasses for Sandboxes and each lower
     * Level that the admin accepted; and `jr2-kata-nodes`, with the facts of each node (KVM, vsock
     * and the size of `/dev/shm`). It reads the Proofs on the nodes, writes none, and refuses when no
     * Sandbox node has the Proofs that a Workspace needs. So the cluster's admin runs
     * `jr2 cluster init` first, and `jr2 cluster prove` again after a change of the nodes. With
     * `true`, at each converge `jr2 up` reads each Sandbox node with a short pod in `jr2-system`,
     * runs the Trials there and in namespaces that it makes for a Trial and deletes, and writes the Proofs on the nodes, so
     * its user needs `patch` on nodes, and `impersonate` on the ServiceAccount
     * `jr2-controller-manager` of `jr2-system`. One more read names `jr2-system`:
     * after each converge, the sweep of images lists the pods of each namespace, so it needs
     * `list` on pods in all namespaces, and it keeps each image that a pod of `jr2-system` runs.
     * With no such right, the sweep is skipped with a warning, and the converge stands.
     *
     * Default: `true`. */
    manage?: boolean;
  };
};

// Identity passthrough that checks a config object against `JR2Config` where it is written —
// excess keys included, at every depth, which is why the parameter is the type and not a generic
// bound by it.
/**
 * Declare the config of an Instance: the default export of `jr2.config.ts`. It gives back the
 * object that you pass. Its only work is to check that object against {@link JR2Config} where you
 * write it, at every depth, a misspelled key included. `jr2 up` typechecks the file before it
 * converges.
 *
 * @param c - The Instance's config. See {@link JR2Config} for every field.
 * @returns The same object.
 *
 * @example
 * ```ts
 * import { defineConfig } from "@jr2/orchestrator";
 *
 * export default defineConfig({
 *   name: "my-instance",
 *   secrets: [{ name: "ANTHROPIC_API_KEY", value: process.env.ANTHROPIC_API_KEY }],
 *   git: { credentials: [{ match: "github.com/you/", token: "GITHUB_TOKEN" }] },
 * });
 * ```
 *
 * @see docs/reference/config.md
 * @see docs/get-started/create-an-instance.md
 * @see docs/reference/decisions/0050-what-code-names-config-declares-what-the-cli-names-discovery-finds.md
 */
export function defineConfig(c: JR2Config): JR2Config {
  return c;
}

/** `titles`' SHAPE (ADR-0031): one model, as `<provider>/<modelId>`. */
export function checkTitles(titles: unknown, where: string): void {
  if (typeof titles !== "object" || titles === null || Array.isArray(titles)) {
    throw new Error(`${where} at titles: expected an object — ${TITLES_HINT}`);
  }
  for (const key of Object.keys(titles)) {
    if (key !== "model") throw new Error(`${where} at titles.${key}: not a field — ${TITLES_HINT}`);
  }
  const { model } = titles as { model?: unknown };
  if (typeof model !== "string" || !/^[^/\s]+\/\S+$/.test(model)) {
    throw new Error(
      `${where} at titles.model: ${JSON.stringify(model)} is not a <provider>/<modelId> — the Orchestrator reads this ` +
        `file in its pod with no .env, so write the model as a literal — ${TITLES_HINT}`,
    );
  }
}

/**
 * Load an instance's `jr2.config.ts` (default export). Absent file → undefined (an instance
 * can boot configless); a file that fails to IMPORT throws — a broken config must be loud,
 * never silently treated as "no config". The shape checks live here, on the path the host CLI
 * and the in-cluster Orchestrator share: `git.credentials`, `secrets` and `harness.catalog` are
 * checked at runtime, because an instance is zero-build and nothing typechecks this file before
 * Node strips its types and imports it. SHAPE only: a secret's
 * `value` reads `.env`, which the in-cluster evaluation does not have, so an absent value is not
 * this function's to refuse — `jr2 up` checks presence and every held-secret rule host-side
 * (`heldSecretsOf`, ADR-0059).
 */
export async function loadConfig(dir: string): Promise<JR2Config | undefined> {
  const file = join(dir, "jr2.config.ts");
  if (!existsSync(file)) return undefined;
  const mod = (await import(pathToFileURL(file).href)) as { default?: JR2Config };
  if (!mod.default) throw new Error(`${file} has no default export (use \`export default defineConfig({…})\`)`);
  if (mod.default.secrets !== undefined) checkSecrets(mod.default.secrets, file);
  if (mod.default.git !== undefined) checkGit(mod.default.git, mod.default.secrets ?? [], file);
  if (mod.default.harness !== undefined) checkHarness(mod.default.harness, mod.default.secrets ?? [], file);
  if (mod.default.sandbox !== undefined) checkSandbox(mod.default.sandbox, file);
  if (mod.default.priorityClasses !== undefined) checkPriorityClasses(mod.default.priorityClasses, file);
  if (mod.default.callers !== undefined) checkCallers(mod.default.callers, file);
  if (mod.default.manifests !== undefined) checkManifests(mod.default.manifests, file);
  if (mod.default.cors !== undefined) checkCors(mod.default.cors, file);
  if (mod.default.hooks !== undefined) checkHooks(mod.default.hooks, file);
  if (mod.default.mcp !== undefined) checkMcp(mod.default.mcp, mod.default.secrets ?? [], file);
  if (mod.default.runs !== undefined) checkRuns(mod.default.runs, file);
  if (mod.default.functions !== undefined) {
    checkFunctions(mod.default.functions, Object.keys(mod.default.sandbox?.nodeClasses ?? {}), file);
  }
  if (mod.default.egress !== undefined) checkEgress(mod.default.egress, file);
  if (mod.default.metrics !== undefined) checkMetrics(mod.default.metrics, file);
  if (mod.default.traces !== undefined) checkTraces(mod.default.traces, file);
  if (mod.default.titles !== undefined) checkTitles(mod.default.titles, file);
  return mod.default;
}

/** `manifests`' SHAPE (ADR-0019): a folder that is not the Instance folder itself, or `false`. In-cluster there is no
 * folder, so its presence is for `jr2 up` and `jr2 check` to see. */
function checkManifests(manifests: unknown, where: string): void {
  if (manifests === false) return;
  if (typeof manifests === "string" && resolve("/instance", manifests) !== "/instance") return;
  throw new Error(
    `${where} at manifests: ${JSON.stringify(manifests)} is not a folder in the Instance folder, such as "manifests", ` +
      "or false for none (ADR-0019)",
  );
}

/** `egress`' SHAPE (ADR-0084): a list. Its entries are not checked here: in-cluster an entry that
 * reads `.env` (the address of a local model) is `""` or `undefined`, because `.env` is absent, so
 * `jr2 up` and `jr2 check` refuse a bad entry host-side (`parseEgressList`, `secretPlacementsOf`). */
function checkEgress(egress: unknown, where: string): void {
  if (!Array.isArray(egress)) {
    throw new Error(`${where} at egress must be a list — egress: ["api.github.com", "*.npmjs.org"] (ADR-0084)`);
  }
}

const RUNS_HINT = 'runs is { retain?, volume? }, such as { retain: "30d", volume: "5Gi" } (ADR-0065)';
const RETAIN_FORM = /^\d+(\.\d+)?[mhdw]$/;
// A unit is required: a bare number is bytes to Kubernetes, so "5" for "5Gi" is a claim of 5 bytes.
const VOLUME_FORM = /^\d+(\.\d+)?(Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)$/;

/** `runs`' SHAPE (ADR-0065): `retain` a duration of at least 1h, `volume` a storage quantity. */
export function checkRuns(runs: unknown, where: string): void {
  if (typeof runs !== "object" || runs === null || Array.isArray(runs)) {
    throw new Error(`${where} at runs: expected an object — ${RUNS_HINT}`);
  }
  for (const key of Object.keys(runs)) {
    if (key !== "retain" && key !== "volume") throw new Error(`${where} at runs.${key}: not a field — ${RUNS_HINT}`);
  }
  const { retain, volume } = runs as { retain?: unknown; volume?: unknown };
  if (retain !== undefined) {
    const ms = typeof retain === "string" && RETAIN_FORM.test(retain) ? periodMs(retain) : undefined;
    if (ms === undefined) {
      throw new Error(
        `${where} at runs.retain: ${JSON.stringify(retain)} is not a duration — a number and m, h, d or w, such as "30d" (ADR-0065)`,
      );
    }
    if (ms < RUNS_RETAIN_MIN_MS) {
      throw new Error(
        `${where} at runs.retain: ${JSON.stringify(retain)} is shorter than 1h — jr2 keeps an ended run for at least 1h (ADR-0065)`,
      );
    }
  }
  if (
    volume !== undefined &&
    (typeof volume !== "string" || !VOLUME_FORM.test(volume) || !(Number.parseFloat(volume) > 0))
  ) {
    throw new Error(
      `${where} at runs.volume: ${JSON.stringify(volume)} is not a storage quantity — a number and a unit, such as "5Gi" or "500Mi" (ADR-0065)`,
    );
  }
}

/** A list item of a scope other than `answer`: a Workflow name. An item that names Gates is refused
 * with the reason: only `answer` acts on one Gate, and the other scopes act on a whole run. */
const workflowItem = (scope: Scope) =>
  z.unknown().superRefine((item, ctx) => {
    if (typeof item === "string" && item !== "") return;
    ctx.addIssue({
      code: "custom",
      message:
        typeof item === "object" && item !== null && "gates" in item
          ? `only "answer" can name single Gates; "${scope}" names whole Workflows, because it acts on a whole run`
          : "a Workflow name is a string that is not empty",
    });
  });
const ScopeGrantShape = (scope: Scope) => z.union([z.literal("all"), z.array(workflowItem(scope)).min(1)]);
const GateGrantShape = z
  .object({
    workflow: z.string().min(1, "a Workflow name is a string that is not empty"),
    gates: z
      .array(z.string().min(1, "a Gate name is a string that is not empty"))
      .min(1, "gates names at least one Gate"),
  })
  .strict();
const AnswerGrantShape = z.union([z.literal("all"), z.array(z.union([z.string().min(1), GateGrantShape])).min(1)]);
const ScopesShape = z
  .object({
    start: ScopeGrantShape("start").optional(),
    answer: AnswerGrantShape.optional(),
    cancel: ScopeGrantShape("cancel").optional(),
    read: ScopeGrantShape("read").optional(),
    steer: ScopeGrantShape("steer").optional(),
  })
  .strict();
const CallersShape = z
  .object({
    tokens: z
      .record(
        z
          .string()
          .regex(
            /^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/,
            "a token name is lowercase letters, digits and -, at most 40, starts with a letter and ends with a letter or digit",
          )
          .refine((name) => name !== "instance", "the name instance is the Instance token's"),
        z.object({ may: ScopesShape }).strict(),
      )
      .optional(),
    issuers: z
      .array(
        z
          .object({
            issuer: z.string().refine(isHttpUrl, "the issuer is an http or https URL"),
            audience: z.string().min(1),
            jwks: z.string().refine(isHttpUrl, "jwks is an http or https URL").optional(),
            claims: z
              .object({
                name: z.string().min(1).optional(),
                shown: z.string().min(1).optional(),
                groups: z.string().min(1).optional(),
              })
              .strict()
              .optional(),
            groups: z.record(z.string().min(1), ScopesShape),
            login: z.boolean().optional(),
          })
          .strict(),
      )
      .refine(
        (list) => new Set(list.map((i) => i.issuer)).size === list.length,
        "two issuers have one issuer URL; each issuer is one entry",
      )
      .optional(),
  })
  .strict();

/** Whether `text` is an http or https URL. */
function isHttpUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** `callers`' SHAPE (ADR-0078), the `checkGit` style: a bad entry names its path. */
function checkCallers(callers: unknown, where: string): void {
  const parsed = CallersShape.safeParse(callers);
  if (parsed.success) return;
  const issue = parsed.error.issues[0];
  const at = ["", ...(issue?.path ?? [])].map(String).join(".");
  // A bad token NAME is an issue about the key, whose own issues say why.
  const inner = issue?.code === "invalid_key" ? issue.issues[0]?.message : undefined;
  throw new Error(`${where} at callers${at}: ${inner ?? issue?.message ?? "invalid"} — ${CALLERS_HINT}`);
}

const CALLERS_HINT =
  "callers is { tokens?: { <name>: { may: <scopes> } }, issuers?: [{ issuer, audience, jwks?, " +
  "claims?: { name?, shown?, groups? }, groups: { <value>: <scopes> }, login? }] }, where <scopes> is " +
  '{ start?, answer?, cancel?, read?, steer? }, each scope "all" or a list of Workflow names, and an answer ' +
  "item may be { workflow, gates: [<Gate name>] } (ADR-0078)";

/** The name of a Hook (ADR-0078): the last segment of `POST /hooks/:name`, the rule of a Caller
 * token's name. */
export const HOOK_NAME = /^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/;

/** `hooks`' SHAPE (ADR-0078): each entry is a Hook that a kind's constructor made, under a name of
 * the Caller name's form, and one kind id is one kind (`kindsById`). */
function checkHooks(hooks: unknown, where: string): void {
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    throw new Error(`${where} at hooks: expected { <name>: <Hook> }, such as { forge: github({ secret }) } (ADR-0078)`);
  }
  const kinds = [];
  for (const [name, hook] of Object.entries(hooks)) {
    if (!HOOK_NAME.test(name)) {
      throw new Error(
        `${where} at hooks.${name}: a Hook's name is lowercase letters, digits and -, at most 40, starts with a ` +
          "letter and ends with a letter or digit (ADR-0078)",
      );
    }
    if (!isHook(hook)) {
      throw new Error(
        `${where} at hooks.${name}: not a Hook — make it with its kind, such as github({ secret: secret("GH_HOOK") }) (ADR-0078)`,
      );
    }
    kinds.push(hookParts(hook).kind);
  }
  try {
    kindsById(kinds);
  } catch (err) {
    throw new Error(`${where} at hooks: ${err instanceof Error ? err.message : String(err)} (ADR-0078)`);
  }
}

/** `cors`' SHAPE (ADR-0078): a list of origins, each one exactly what a browser sends as `Origin`. */
function checkCors(cors: unknown, where: string): void {
  if (!Array.isArray(cors)) throw new Error(`${where} at cors: expected an array of origins (ADR-0078)`);
  for (const [i, entry] of cors.entries()) {
    if (typeof entry !== "string" || !isOrigin(entry)) {
      throw new Error(
        `${where} at cors[${i}]: ${JSON.stringify(entry)} is not an origin — scheme://host[:port], with no path (ADR-0078)`,
      );
    }
  }
}

/** Whether `text` is an origin as a browser sends it: `URL` gives back the same text as its origin. */
function isOrigin(text: string): boolean {
  try {
    const url = new URL(text);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === text;
  } catch {
    return false;
  }
}

/** An MCP server's name (ADR-0079): the `<server>` of `mcp__<server>__<tool>`. It has no `_`, so
 * the prefix of a tool name is never ambiguous. */
export const MCP_SERVER_NAME = /^[a-z][a-z0-9-]*$/;

/** The default `timeout` of one MCP call (ADR-0079). */
export const MCP_DEFAULT_TIMEOUT_MS = 60_000;

/** One MCP server's `timeout` in milliseconds, or undefined when it is not a duration of 1 ms or
 * more (a shorter one rounds to 0 ms, which no Harness can wait). */
export function mcpTimeoutMs(timeout: string | undefined): number | undefined {
  if (timeout === undefined) return MCP_DEFAULT_TIMEOUT_MS;
  const m = /^(\d+(?:\.\d+)?)(s|m|h)$/.exec(timeout);
  const n = m ? Number(m[1]) : NaN;
  if (!(n > 0)) return undefined;
  const ms = Math.round(m![2] === "h" ? n * 3_600_000 : m![2] === "m" ? n * 60_000 : n * 1000);
  return ms >= 1 ? ms : undefined;
}

/** Is this MCP server a stdio one (`command`), not a remote one (`url`)? */
export function isStdioServer(server: McpServer): server is McpStdioServer {
  return "command" in server;
}

const McpTimeoutShape = z
  .string()
  .refine((t) => mcpTimeoutMs(t) !== undefined, 'a timeout is a positive duration, such as "90s", "5m" or "1h"');
const McpServerShape = z.union([
  z.object({ url: z.string(), secret: z.string().min(1).optional(), timeout: McpTimeoutShape.optional() }).strict(),
  z
    .object({
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      timeout: McpTimeoutShape.optional(),
    })
    .strict(),
]);

const MCP_HINT =
  "an entry is <name>: { url, secret?, timeout? } for a remote server, or <name>: { command, args?, timeout? } for a stdio server (ADR-0079)";

/** `mcp`'s SHAPE (ADR-0079), the `checkGit` style: a bad entry names its path. The url is not
 * checked here: in-cluster it reads `.env`, which is absent, so `jr2 up` checks it host-side. */
function checkMcp(mcp: unknown, secrets: readonly SecretEntry[], where: string): void {
  if (typeof mcp !== "object" || mcp === null || Array.isArray(mcp)) {
    throw new Error(`${where} at mcp: expected an object keyed by server name — ${MCP_HINT}`);
  }
  for (const [name, server] of Object.entries(mcp)) {
    if (name === "jr2") {
      throw new Error(
        `${where} at mcp.jr2: the server name jr2 is reserved — the Menu's tools are named mcp__jr2__<event>; ` +
          "give the server another name (ADR-0079)",
      );
    }
    if (!MCP_SERVER_NAME.test(name)) {
      throw new Error(
        `${where} at mcp.${name}: a server name is lowercase letters, digits and -, and starts with a letter ` +
          "([a-z][a-z0-9-]*) — it is the <server> of the tool names mcp__<server>__<tool> (ADR-0079)",
      );
    }
    const parsed = McpServerShape.safeParse(server);
    if (!parsed.success) {
      // A union's issue says only "invalid input": name the branch the entry meant.
      const meant = typeof server === "object" && server !== null && "command" in server ? 1 : 0;
      const issues = parsed.error.issues[0];
      const inner = issues?.code === "invalid_union" ? (issues.errors[meant]?.[0] ?? issues.errors[0]?.[0]) : issues;
      const at = ["", ...(inner?.path ?? [])].map(String).join(".");
      throw new Error(`${where} at mcp.${name}${at}: ${inner?.message ?? "invalid"} — ${MCP_HINT}`);
    }
    const secret = (server as { secret?: string }).secret;
    if (secret !== undefined) checkNamed(secret, secrets, `${where} at mcp.${name}.secret`, "ADR-0079");
  }
}

/** A field that names an entry of `secrets` (ADR-0068): a name that the list does not hold is refused,
 * with the line to add. Names only: in-cluster, a `value` that reads `.env` is absent. */
function checkNamed(name: string, secrets: readonly SecretEntry[], at: string, adr: string): void {
  if (secrets.some((s) => s.name === name)) return;
  const variable = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? `process.env.${name}` : `process.env["${name}"]`;
  throw new Error(
    `${at}: ${JSON.stringify(name)} is not an entry of secrets — add it: ` +
      `secrets: [{ name: ${JSON.stringify(name)}, value: ${variable} }], or with ` +
      `valueFrom: { secretKeyRef: { name, key } } in place of value (${adr})`,
  );
}

const NonEmpty = z.string().min(1);
/** A token names an entry of `secrets`: a reference there is the entry's own to state. */
const TokenName = z
  .string({
    error:
      'token names an entry of secrets: write token: "<NAME>", and give that entry the value or ' +
      "valueFrom: { secretKeyRef: { name, key } }",
  })
  .min(1);
/** A Kubernetes Secret of the user's. A plain string names an entry of `secrets`, so it is refused here. */
const SecretRefShape = z
  .object(
    { secretRef: z.object({ name: NonEmpty }).strict() },
    {
      error: (issue) =>
        typeof issue.input === "string"
          ? `a key is a Kubernetes Secret, written { secretRef: { name: ${JSON.stringify(issue.input)} } }; a plain ` +
            "string names an entry of secrets"
          : "a key is a Kubernetes Secret, written { secretRef: { name } }",
    },
  )
  .strict();
const Credential = z
  .object({
    match: NonEmpty,
    token: TokenName.optional(),
    sshKey: SecretRefShape.optional(),
    push: z.union([z.object({ sshKey: SecretRefShape }).strict(), z.object({ token: TokenName }).strict()]).optional(),
    sign: z
      .union([
        z.object({ sshKey: SecretRefShape, name: NonEmpty, email: NonEmpty }).strict(),
        z.object({ gpgKey: SecretRefShape, name: NonEmpty, email: NonEmpty }).strict(),
      ])
      .optional(),
    committer: z.object({ name: NonEmpty, email: NonEmpty }).strict().optional(),
  })
  .strict();

/** `git.credentials`' SHAPE, checked at load — by index and field, so a bad entry names itself
 * (`git.credentials[1].token`) rather than surfacing as a Secret that never matches — and that each
 * `token` names an entry of `secrets`. */
function checkGit(git: unknown, secrets: readonly SecretEntry[], where: string): void {
  if (typeof git !== "object" || git === null || Array.isArray(git))
    throw new Error(`${where} at git: expected an object — ${GIT_HINT}`);
  const { credentials } = git as { credentials?: unknown };
  if (credentials === undefined) return;
  if (!Array.isArray(credentials)) throw new Error(`${where} at git.credentials: expected an array — ${GIT_HINT}`);
  for (const [i, entry] of credentials.entries()) {
    const parsed = Credential.safeParse(entry);
    if (!parsed.success) {
      const { path, message } = credentialFault(entry, parsed.error.issues[0]);
      const at = ["", ...path].map(String).join(".");
      throw new Error(`${where} at git.credentials[${i}]${at}: ${message} — ${GIT_HINT}`);
    }
    const { token, push } = parsed.data;
    if (token !== undefined) checkNamed(token, secrets, `${where} at git.credentials[${i}].token`, "ADR-0051");
    if (push !== undefined && "token" in push) {
      checkNamed(push.token, secrets, `${where} at git.credentials[${i}].push.token`, "ADR-0051");
    }
  }
}

/** What is wrong with an entry. A union's issue says only "invalid input", so for `push` and `sign` the
 * fault is that of the branch whose field the entry wrote. */
function credentialFault(
  entry: unknown,
  issue: z.core.$ZodIssue | undefined,
): { path: readonly PropertyKey[]; message: string } {
  const path = issue?.path ?? [];
  if (issue?.code !== "invalid_union") return { path, message: issue?.message ?? "invalid" };
  const written = (entry as Record<string, unknown>)[String(path[0])];
  const second = path[0] === "push" ? "token" : "gpgKey";
  const meant = typeof written === "object" && written !== null && second in written ? 1 : 0;
  const inner = issue.errors[meant]?.[0];
  return { path: [...path, ...(inner?.path ?? [])], message: inner?.message ?? issue.message };
}

const GIT_HINT =
  "an entry is { match, token?, sshKey?, push?: { sshKey } | { token }, sign?: { sshKey | gpgKey, name, email }, " +
  "committer?: { name, email } }; a token names an entry of secrets, and a key is { secretRef: { name } } (ADR-0051)";

const OptionalText = z.string().optional();
const SecretShape = z
  .object({
    name: NonEmpty,
    // `.env` values are absent in-cluster, so `undefined` must pass here — presence is `jr2 up`'s.
    value: OptionalText,
    valueFrom: z
      .object({ secretKeyRef: z.object({ name: NonEmpty, key: NonEmpty }).strict() })
      .strict()
      .optional(),
    hosts: z.array(z.string()).optional(),
    headers: z.array(z.string()).optional(),
    paths: z.array(z.string()).optional(),
    scheme: z.string().optional(),
  })
  .strict();
const CatalogReachShape = z.object({ baseUrl: z.string() }).strict();

/** `secrets`' SHAPE (ADR-0059's entry, ADR-0068's list) — by index and field, the `checkGit` style,
 * so a bad entry names itself (`secrets[1].hosts`). */
function checkSecrets(secrets: unknown, where: string): void {
  if (!Array.isArray(secrets)) throw new Error(`${where} at secrets: expected an array — ${SECRET_HINT}`);
  for (const [i, entry] of secrets.entries()) {
    const parsed = SecretShape.safeParse(entry);
    if (parsed.success) continue;
    const issue = parsed.error.issues[0];
    const at = ["", ...(issue?.path ?? [])].map(String).join(".");
    throw new Error(`${where} at secrets[${i}]${at}: ${issue?.message ?? "invalid"} — ${SECRET_HINT}`);
  }
}

/** `harness.catalog`'s SHAPE (ADR-0059) — by provider id and field, the `checkGit` style — the name in
 * `harness.provider.secret`, and the `rates` of each model of `harness.provider.models` (`checkRates`). */
function checkHarness(harness: unknown, secrets: readonly SecretEntry[], where: string): void {
  if (typeof harness !== "object" || harness === null || Array.isArray(harness)) {
    throw new Error(`${where} at harness: expected an object`);
  }
  const { catalog, provider } = harness as { catalog?: unknown; provider?: unknown };
  const models = isObject(provider) ? provider.models : undefined;
  if (isObject(provider)) {
    // A value here would be read by nothing, and each call would go out with no key.
    if ("apiKey" in provider) {
      throw new Error(
        `${where} at harness.provider.apiKey: not a field — name the key's entry of secrets: ` +
          'secret: "<NAME>", with secrets: [{ name: "<NAME>", value: process.env.<NAME> }] (ADR-0059)',
      );
    }
    if (provider.secret !== undefined) {
      const at = `${where} at harness.provider.secret`;
      if (typeof provider.secret !== "string" || provider.secret === "") {
        throw new Error(`${at}: expected the name of an entry of secrets, such as "VLLM_API_KEY" (ADR-0059)`);
      }
      checkNamed(provider.secret, secrets, at, "ADR-0059");
    }
  }
  if (isObject(models)) {
    for (const [id, model] of Object.entries(models)) {
      if (isObject(model) && model.rates !== undefined)
        checkRates(model.rates, `${where} at harness.provider.models.${id}.rates`);
    }
  }
  if (catalog !== undefined) {
    if (typeof catalog !== "object" || catalog === null || Array.isArray(catalog)) {
      throw new Error(`${where} at harness.catalog: expected an object keyed by catalog provider id — ${CATALOG_HINT}`);
    }
    for (const [id, reach] of Object.entries(catalog)) {
      const parsed = CatalogReachShape.safeParse(reach);
      if (parsed.success) continue;
      const issue = parsed.error.issues[0];
      const at = ["", ...(issue?.path ?? [])].map(String).join(".");
      throw new Error(`${where} at harness.catalog.${id}${at}: ${issue?.message ?? "invalid"} — ${CATALOG_HINT}`);
    }
  }
}

const SECRET_HINT =
  "an entry is { name, value? | valueFrom?: { secretKeyRef: { name, key } }, hosts?, headers?, paths?, scheme? } (ADR-0059, ADR-0068)";
const CATALOG_HINT = "an entry is <provider id>: { baseUrl } (ADR-0059)";

const RATE_FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;
const RATES_HINT = "rates is { input, output, cacheRead?, cacheWrite? }, in US dollars for each million tokens";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One model's `rates` (`ModelRates`): an object of the four fields only, with `input` and
 * `output`, and each rate a finite number of 0 or more. `at` is the path of `rates`. */
function checkRates(rates: unknown, at: string): void {
  if (!isObject(rates)) throw new Error(`${at}: expected an object — ${RATES_HINT}`);
  for (const key of Object.keys(rates)) {
    if (!(RATE_FIELDS as readonly string[]).includes(key)) throw new Error(`${at}.${key}: not a rate — ${RATES_HINT}`);
  }
  for (const field of RATE_FIELDS) {
    const rate = rates[field];
    if (rate === undefined && (field === "cacheRead" || field === "cacheWrite")) continue;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) {
      throw new Error(`${at}.${field}: expected a finite number of 0 or more — ${RATES_HINT}`);
    }
  }
}

/** `sandbox.nodeClasses` (ADR-0052) and `sandbox.resources` (ADR-0060) SHAPE, checked at load by field. A config that
 * still has `sandbox.vsock` is refused: a Level is a fact of the cluster, and only its admin lowers one (ADR-0089). */
function checkSandbox(sandbox: unknown, where: string): void {
  if (typeof sandbox !== "object" || sandbox === null || Array.isArray(sandbox)) {
    throw new Error(
      `${where} at sandbox: expected an object — { nodeSelector?, tolerations?, nodeClasses?, resources?, env?, ` +
        "envFrom? }",
    );
  }
  const { nodeClasses, resources, vsock } = sandbox as { nodeClasses?: unknown; resources?: unknown; vsock?: unknown };
  if (nodeClasses !== undefined) checkNodeClasses(nodeClasses, `${where} at sandbox.nodeClasses`);
  if (resources !== undefined) assertSize(`${where} at sandbox.resources`, resources);
  if (vsock !== undefined) {
    throw new Error(
      `${where} at sandbox.vsock is not accepted: no key of an Instance lowers what a Sandbox requires of its cluster ` +
        "(ADR-0089). Remove the key. Each Sandbox needs the full Level of `node-reach`. When the cluster cannot prove " +
        "it, the cluster's admin accepts a lower Level for the whole cluster: `jr2 cluster accept node-reach " +
        "no-listeners`, or `jr2 cluster accept node-reach open`",
    );
  }
}

const FUNCTIONS_HINT =
  "functions is { readyScriptPods?, maxQueryPods?, queryPodStartsPerSecond? }, such as { maxQueryPods: 16 } (ADR-0090)";

/** `functions`' SHAPE (ADR-0052, ADR-0090): whole numbers. The number of ready script pods can be 0, and the two bounds
 * on query pods are 1 or more: with 0, each Query would wait and never run. `nodeClasses`: the names that
 * `sandbox.nodeClasses` has. */
export function checkFunctions(functions: unknown, nodeClasses: readonly string[], where: string): void {
  const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const at = `${where} at functions`;
  const whole = (value: unknown, least: 0 | 1, key: string): void => {
    if (value === undefined || (Number.isSafeInteger(value) && (value as number) >= least)) return;
    throw new Error(`${at}.${key}: ${JSON.stringify(value)} is not a whole number of ${least} or more (ADR-0090)`);
  };
  if (!isMap(functions)) throw new Error(`${at}: expected an object — ${FUNCTIONS_HINT}`);
  for (const key of Object.keys(functions)) {
    if (key !== "readyScriptPods" && key !== "maxQueryPods" && key !== "queryPodStartsPerSecond") {
      throw new Error(`${at}.${key}: not a field — ${FUNCTIONS_HINT}`);
    }
  }
  whole(functions["maxQueryPods"], 1, "maxQueryPods");
  whole(functions["queryPodStartsPerSecond"], 1, "queryPodStartsPerSecond");
  const ready = functions["readyScriptPods"];
  const size = (value: unknown, key: string): void => {
    whole(value, 0, key);
    if (value === undefined || (value as number) <= MAX_READY_SCRIPT_PODS) return;
    throw new Error(`${at}.${key}: ${value} is above ${MAX_READY_SCRIPT_PODS}, the most of one selection (ADR-0052)`);
  };
  if (!isMap(ready)) return size(ready, "readyScriptPods");
  const shape = "readyScriptPods is a number or { default?, nodeClasses? } (ADR-0052)";
  for (const key of Object.keys(ready)) {
    if (key !== "default" && key !== "nodeClasses") {
      throw new Error(`${at}.readyScriptPods.${key}: not a field — ${shape}`);
    }
  }
  size(ready["default"], "readyScriptPods.default");
  const sizes = ready["nodeClasses"];
  if (sizes === undefined) return;
  if (!isMap(sizes)) throw new Error(`${at}.readyScriptPods.nodeClasses: expected a map of names — ${shape}`);
  for (const [name, value] of Object.entries(sizes)) {
    if (!nodeClasses.includes(name)) {
      throw new Error(
        `${at}.readyScriptPods.nodeClasses.${name}: sandbox.nodeClasses has no Node class of this name (ADR-0052)`,
      );
    }
    size(value, `readyScriptPods.nodeClasses.${name}`);
  }
}

/** `sandbox.nodeClasses` (ADR-0052): a map of names to sets of nodes. A class is placement and nothing else, so a
 * `resources` there is refused with the place that a Size has. */
function checkNodeClasses(classes: unknown, at: string): void {
  const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const shape = "a Node class is { nodeSelector?, tolerations? }";
  if (!isMap(classes)) throw new Error(`${at}: expected a map of names — ${shape} (ADR-0052)`);
  for (const [name, value] of Object.entries(classes)) {
    if (!name) throw new Error(`${at}: a Node class has an empty name (ADR-0052)`);
    if (!isMap(value)) throw new Error(`${at}.${name}: expected an object — ${shape} (ADR-0052)`);
    for (const key of Object.keys(value)) {
      if (key === "nodeSelector" || key === "tolerations") continue;
      const hint =
        key === "resources"
          ? "; a Size is the Machine's, with workspace(body, { resources }) or customize(machine, { resources }) (ADR-0060)"
          : "";
      throw new Error(`${at}.${name}.${key} is not accepted — ${shape} and nothing else${hint} (ADR-0052)`);
    }
  }
}

const PriorityClassesShape = z.object({ control: NonEmpty.optional(), sandbox: NonEmpty.optional() }).strict();

/** `priorityClasses`' SHAPE (ADR-0060): two optional class names, nothing else. */
function checkPriorityClasses(classes: unknown, where: string): void {
  const parsed = PriorityClassesShape.safeParse(classes);
  if (parsed.success) return;
  const issue = parsed.error.issues[0];
  const at = ["", ...(issue?.path ?? [])].map(String).join(".");
  throw new Error(
    `${where} at priorityClasses${at}: ${issue?.message ?? "invalid"} — { control?, sandbox? }, each the name of ` +
      "an existing PriorityClass (ADR-0060)",
  );
}
