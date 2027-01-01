// The converged ConfigMap (ADR-0001, ADR-0069): the facts of one Assembly that the operator composes
// each pair from. `jr2 up` writes it one time, as the immutable ConfigMap `jr2-converged-<assembly
// hash>`, from the walk of the registered Machines and from what this converge computed. The
// operator reads it by the Workspace object's two ids (the Assembly and the Workspace's id), so a
// Workspace object names no image, no Secret, no Size and no host.
//
// The format is the operator's: `packages/operator/internal/workspace/converged.go` and `facts.go` are the
// contract, and the Go reader refuses an unknown field. The golden file
// `packages/operator/testdata/converged.cli.json` is what this module writes for one rich fixture Instance:
// a test here fails when the writer's output differs from the file, and a Go test parses the file
// and composes each pod of it. So the writer and the reader cannot drift apart unseen.
//
// What is in the ConfigMap: names, bindings, hosts and refs. Never a value, a key or a Stand-in's
// value, and no RuntimeClass and no Level for a Sandbox: those are facts of the cluster (ADR-0089). The one fact of a node
// here is `placement.leftOut`, the nodes that `jr2 up` left out for the Sizes of this Instance on one RuntimeClass
// (ADR-0085). The values go into the Secrets of `secretsOf`, one Secret for each container that holds a value
// (ADR-0059, ADR-0068): `jr2-held-secrets-<key>` for `proxy`, `jr2-effector-<key>` for the `effector` container. The Harness gets no Secret (ADR-0005).
//
// Pure, so that each fact and each refusal is tested with no cluster.

import { isIP } from "node:net";
import {
  assemblyCommandId,
  assemblyWorkspaceId,
  claimedNamesOf,
  heldHostRefusal,
  HARNESS_ENV_SECRET,
  SANDBOX_ENV_SECRET,
  containerEnvOf,
  gitCredentialSecrets,
  heldSecretsSecret,
  isStdioServer,
  functionBounds,
  matchCredential,
  MODEL_KEYS,
  repoHostFault,
  repoIdentity,
  type CarriedEffect,
  type CarriedScript,
  type CarriedSize,
  parseEgressList,
  type EgressEntry as ConfigEgressEntry,
  type EgressItem,
  type ContainerEnvEntry,
  type EnvFromKeys,
  type GitClone,
  type GitPush,
  type HeldManifest,
  type JR2Config,
  type PlacementWalk,
  type ResolvedSize,
  type SandboxEffectorPlan,
  type SecretPlacements,
  type WorkspacePod,
} from "@jr2/orchestrator/internal";

import { placementOf } from "./nodes.ts";

/** The start of the name of a converged ConfigMap. */
export const CONVERGED_PREFIX = "jr2-converged-";
/** The one key of a converged ConfigMap. */
export const CONVERGED_KEY = "converged.json";
/** The version of the content that this writer writes, and the operator reads. */
export const CONVERGED_VERSION = 4;
/** The label of a converged ConfigMap: its Assembly's hash, so `jr2 up` finds the ones that it keeps. */
export const LABEL_CONVERGED = "jr2.dev/converged";
/** The bound of the content: a ConfigMap holds at most 1 MiB (`MaxConverged` of the operator). */
export const MAX_CONVERGED = 1 << 20;

/** The most commands of one Workspace that run in a Command pod. The operator refuses the whole ConfigMap
 * above it (packages/operator/testdata/command-bounds.json). */
export const MAX_POD_COMMANDS = 64;
/** The longest deadline of a Command pod, in seconds: 7 days. The operator refuses the whole ConfigMap above it
 * (packages/operator/testdata/command-bounds.json). */
export const MAX_COMMAND_DEADLINE_SECONDS = 7 * 24 * 3600;
/** How long a Command pod can outlive the timeout of its command, in seconds (`commandDeadlineSeconds`). */
const COMMAND_DEADLINE_MARGIN_SECONDS = 300;

/** The name of the converged ConfigMap of an Assembly. */
export const convergedName = (assembly: string): string => `${CONVERGED_PREFIX}${assembly}`;

/** The Secret of the literal Effect secrets of one Effector placement (ADR-0068): `jr2-effector-<key>`. */
export const effectorSecretName = (key: string): string => `jr2-effector-${key}`;

/** The label of a Secret that this module writes: the placement key that it is for, so a converge
 * deletes the one that no kept Assembly names (ADR-0059, ADR-0068). */
export const LABEL_PLACEMENT_SECRET = "jr2.dev/placement-secret";

/** The ports of a Custodian that no Egress entry may name (ADR-0084): the resolver and the
 * Custodian's own listeners. `proxy` refuses them too (`ReservedPorts` of packages/custodian/internal/proxy). */
export const CUSTODIAN_PORTS: readonly number[] = [
  53, 7443, 7444, 8079, 8080, 8081, 8082, 8083, 8443, 8444, 9080, 9081,
];

// --- the format (packages/operator/internal/workspace/converged.go, facts.go) -------------------------------

export type KitImage = { image: string; probe: string[] };
export type EnvVar = { name: string; value: string };
export type SecretFile = { name: string; secret: string; key: string };
export type Split = { cpu?: string; memory?: string };

export type EgressFact = { host: string; port?: number; intercept?: boolean; raw?: boolean };
export type HeldFact = {
  name: string;
  secret: string;
  key: string;
  hosts?: string[];
  headers?: string[];
  paths?: string[];
  basic?: boolean;
  scheme?: string;
  sandbox?: boolean;
};
export type ProxyTarget = { id: string; url: string; secrets?: string[] };
export type BoundRepo = { slot: string; url: string; base?: string };
export type EffectorTarget = { scheme: "http" | "https"; host: string; port: number; secrets?: string[] };
/** What the Command pod of one `command`, or of one pinned Script, runs with (ADR-0068, ADR-0090). `secrets`: what that
 * command names, in its options `secrets` or in the `text` of a file. Absent for a command with only a `pin` or `files`, and
 * for each Script: its pod gets no secret. */
export type CommandFacts = {
  /** The slot of the Effect: the operator's words name it. */
  slot: string;
  /** A pinned Script. */
  script?: true;
  image: string;
  fallbackUser?: boolean;
  env?: EnvVar[];
  secrets?: SecretFile[];
  deadlineSeconds: number;
};

/** Where the pods of one selection run (ADR-0052): the Node class's labels and taints, or the Instance's own. */
export type PlacementFacts = {
  nodeSelector?: Record<string, string>;
  tolerations?: unknown[];
  /** By RuntimeClass, the nodes that `jr2 up` left out for this Instance: the operator keeps each Sandbox off them. */
  leftOut?: Record<string, string[]>;
};

/** What the pods of the Assembly's functions are made from (ADR-0090). */
export type FunctionFacts = {
  /** The Orchestrator's Kit image: that of each script pod and each query pod (ADR-0069). */
  image: string;
  /** Each selection that a Workspace with a Script has, one time each, with the size of its pool (ADR-0052). A Function
   * object of the pool names the selection by its Node class, and with none it is the Instance's own. Absent: no Workflow
   * has a Script. */
  readyScriptPods?: Array<{ nodeClass?: string; size: number; placement: PlacementFacts }>;
};

export type WorkspaceFacts = {
  image: string;
  size: { cpu: string; memory: string };
  /** Where the Sandbox, the Command pods and the script pods run. The name of the Node class stays here: for a Workspace the
   * operator reads labels and taints only. */
  placement: PlacementFacts;
  workGroup?: number;
  fallbackUser?: boolean;
  env?: EnvVar[];
  user?: { image: string; split?: Split };
  docker?: { split?: Split };
  proxy: {
    egress?: EgressFact[];
    held?: HeldFact[];
    targets?: ProxyTarget[];
    repos?: BoundRepo[];
    /** `proxy` serves `model.jr2.internal` to the Sandbox (ADR-0086): an Agent of the Instance has a guest harness. */
    guestModel?: boolean;
  };
  harness: { heldSecrets?: string[]; grantedSecrets?: string[]; projectContext?: "worktree" | "workspace" };
  secrets: { effector?: SecretFile[]; push?: string[] };
  effector: { targets?: EffectorTarget[] };
  /** By the id of the `command` or the pinned Script in its Workspace (`assemblyCommandId`: its route and its slot). */
  commands?: Record<string, CommandFacts>;
};

export type Converged = {
  version: typeof CONVERGED_VERSION;
  assembly: string;
  kit: {
    harness: KitImage;
    proxy: KitImage;
    effector: KitImage;
    guest: { image: string; install: string[]; probe: string[] };
    dockerd?: KitImage;
  };
  orchestrator: { address: string; podLabels: Record<string, string> };
  priorityClass: string;
  trust?: string;
  gitCredentials?: Array<{
    match: string;
    /** The entry's push folder, `jr2-git-push-<hash of match>`, and its files: one key of one Secret each. */
    push?: { name: string; files: SecretFile[] };
    /** The key of your Secret that holds the clone token, when its entry of `secrets` has a `valueFrom`. */
    token?: { secret: string; key: string };
    /** Your Secrets that the entry names with a `secretRef`. */
    secrets?: string[];
  }>;
  clusterCidrs: string[];
  harnessConfig?: Record<string, unknown>;
  /** `harness.env` and each key of `harness.envFrom` as an entry of its own (`containerEnvOf`), for the
   * `harness` container of each Custodian alone (ADR-0059, ADR-0076). A literal value is a key of
   * `jr2-harness-env`, never here. No `envFrom`: a key added to a source after `jr2 up` reaches no pod. */
  harnessEnv?: { env: ContainerEnvEntry[] };
  /** `sandbox.env` and each key of `sandbox.envFrom` as an entry of its own (`containerEnvOf`), for the
   * `sandbox` container of each Sandbox alone (ADR-0059, ADR-0076). A literal value is a key of
   * `jr2-sandbox-env`, never here. */
  sandboxEnv?: { env: ContainerEnvEntry[] };
  /** Absent: no Workflow has a Script or a Query, and the operator makes no pod of a function. */
  functions?: FunctionFacts;
  workspaces: Record<string, WorkspaceFacts>;
};

// --- the input ----------------------------------------------------------------------------------

/**
 * One Sandbox Image, resolved (ADR-0037): the ref, whether the image declares no user, and, for a
 * built image, its recorded `USER` (`""` when it declares none). A ref was never inspected, so it has
 * no `user`.
 */
export type ResolvedImageRef = { ref: string; fallbackUser: boolean; user?: string };

/** The highest UID and GID that a pod spec takes (`runAsUser`, `runAsGroup`): 2^31 - 1. */
const MAX_ID = 2147483647;

/**
 * Why a built User Container image may not run, or undefined (ADR-0005): that seat does not run as
 * root, and the operator states `runAsNonRoot` on it with no `runAsUser`. So an image with no
 * `USER`, a `USER` of uid 0, or a `USER` name (the kubelet reads no `/etc/passwd`, so it cannot
 * prove a name non-root) would stop at the kubelet with no word to the run. The optional `:gid`
 * takes the same rules: group 0 is root's group, which reads and writes what root's group may, and
 * a group name is one that the kubelet cannot resolve. Each number is in `1..2147483647`, the range
 * that a pod spec takes.
 */
export function userContainerRefusal(user: string): string | undefined {
  if (user === "") return "declares no USER, so it runs as root";
  const parts = user.split(":");
  const [uid, gid] = parts as [string, string | undefined];
  if (parts.length > 2 || gid === "") return `has USER ${user}, which is not uid or uid:gid`;
  const isRoot = (id: string) => id === "root" || (/^\d+$/.test(id) && Number(id) === 0);
  if (isRoot(uid)) return `has USER ${user}, and USER ${user} runs as root`;
  if (!/^\d+$/.test(uid)) {
    return `has USER ${user}, and USER ${user} is a name: the kubelet cannot prove a name non-root, so give its number`;
  }
  if (Number(uid) > MAX_ID) return `has USER ${user}, whose uid is above ${MAX_ID}, the most that a pod spec takes`;
  if (gid === undefined) return undefined;
  if (isRoot(gid)) return `has USER ${user}, and its group ${gid} is root's group`;
  if (!/^\d+$/.test(gid)) {
    return `has USER ${user}, and its group ${gid} is a name: the kubelet cannot resolve a name, so give its number`;
  }
  if (Number(gid) > MAX_ID) return `has USER ${user}, whose gid is above ${MAX_ID}, the most that a pod spec takes`;
  return undefined;
}

/** One Workspace as the walk read it: its Size, resolved, and its carried parts. */
export type WalkedSize = { workflow: string; size: ResolvedSize; carried: CarriedSize };

/** One Secret that `jr2 up` writes for one container: its name, its placement key, and its data
 * (the values). Never in a ConfigMap and never in a log line. */
export type ContainerSecret = {
  name: string;
  placement: string;
  container: "proxy" | "effector";
  data: Record<string, string>;
};

/** What the converged ConfigMap is made of. Each field is trusted: the person who wrote
 * `jr2.config.ts` chose it, or `jr2 up` computed it. */
export type ConvergedInput = {
  assembly: string;
  config: JR2Config;
  walk: PlacementWalk;
  sizes: readonly WalkedSize[];
  /** Where each secret goes (`secretPlacementsOf`): each Custodian's names, and each Effector's plan. */
  placements: Pick<SecretPlacements, "sandbox" | "held">;
  /** By RuntimeClass, the nodes that `jr2 up` left out for this Instance (`InstanceRequirements.leftOutNodes`). */
  leftOut?: Readonly<Record<string, readonly string[]>>;
  /** The Held secrets, normalized (`heldSecretsOf`): each one's binding, and the literal values by name. */
  heldManifest: HeldManifest;
  heldValues: Readonly<Record<string, string>>;
  /** The key names of each `envFrom` source of `harness.envFrom` and `sandbox.envFrom`, as `jr2 up` read
   * them (`containerEnvOf`). */
  envFromKeys: EnvFromKeys;
  kit: {
    harness: string;
    proxy: string;
    effector: string;
    guest: string;
    dockerd?: string;
    /** The image of the pods of functions. */
    orchestrator: string;
  };
  /** The commands of each Kit image's container (`KIT_COMMANDS` of build.ts). */
  commands: {
    harness: { probe: readonly string[] };
    proxy: { probe: readonly string[] };
    effector: { probe: readonly string[] };
    guest: { install: readonly string[]; probe: readonly string[] };
    dockerd: { probe: readonly string[] };
  };
  /** The Sandbox Image that a `workspace()`'s `image` (absent: none named) resolves to. */
  image: (image: string | undefined) => ResolvedImageRef;
  orchestrator: { address: string; podLabels: Record<string, string> };
  priorityClass: string;
  /** The trust ConfigMap `jr2-ca`, when one is written (ADR-0020). */
  trust?: string;
  /** The push folder of each `git.credentials` entry that can push (ADR-0051). Empty when no Machine pushes. */
  gitPushes: readonly GitPush[];
  /** The clone token of each `git.credentials` entry that has one (ADR-0051). */
  gitClones: readonly GitClone[];
  clusterCidrs: readonly string[];
  harnessConfig?: Record<string, unknown>;
  /** The values of the literal Effect secrets of the `secrets` list, by name: host-side only. */
  effectValues: Readonly<Record<string, string>>;
  /** An Agent of the Instance has a guest harness (ADR-0086): the `proxy` of each Sandbox's Custodian serves
   * `model.jr2.internal`, the model host of a guest harness's Turns. Absent: no `proxy` serves it. */
  guestModel?: boolean;
};

/** A refusal of `jr2 up` for the facts of one Workspace: the message names the Workflow and what to
 * change. Thrown before anything is applied. */
export class ConvergedRefusal extends Error {}

// --- the Egress list (ADR-0084) --------------------------------------------------------------------

/**
 * One Workspace's Egress list in `proxy`'s format, or a refusal: each refusal of `parseEgressList`
 * (an address, a range, a URL, an `intercept` that is not an exact name), an entry whose port is a
 * port of the Custodian, and two hosts that speak neither TLS nor HTTP on one port (ADR-0084). The
 * config's form states no protocol, so an exact name on a port other than 443 and 80, with no
 * `intercept`, is the one host of its port that speaks neither TLS nor HTTP (`raw`): two of them on
 * one port are refused, and each is named.
 */
export function egressFactsOf(entries: readonly ConfigEgressEntry[], where: string): EgressFact[] {
  let items: EgressItem[];
  try {
    items = parseEgressList(`${where} at egress`, entries);
  } catch (err) {
    throw new ConvergedRefusal((err as Error).message);
  }
  const out: EgressFact[] = [];
  const raw = new Map<number, string>();
  for (const [i, item] of items.entries()) {
    const at = `${where} at egress[${i}]`;
    const host = item.match === "below" ? `*.${item.host}` : item.host;
    // One port is the entry's own; the two default ports (443 and 80) are an entry with no port.
    const port = item.ports.length === 1 ? item.ports[0] : undefined;
    const intercept = item.intercept;
    if (port !== undefined && CUSTODIAN_PORTS.includes(port)) {
      throw new ConvergedRefusal(
        `${at}: the port ${port} is a port of the Custodian (${CUSTODIAN_PORTS.join(", ")}), so no host of the ` +
          "Egress list can be reached on it (ADR-0084)",
      );
    }
    const wildcard = item.match !== "name";
    const isRaw = !wildcard && !intercept && port !== undefined && port !== 443 && port !== 80;
    if (isRaw) {
      const other = raw.get(port!);
      if (other !== undefined && other !== host) {
        throw new ConvergedRefusal(
          `${where}: the Egress list has two hosts on port ${port} that speak neither TLS nor HTTP, "${other}" and ` +
            `"${host}": a port carries at most one such host, because only TLS and HTTP name their host in their ` +
            "first bytes. Put one of them on another port (ADR-0084)",
        );
      }
      raw.set(port!, host);
    }
    out.push({
      host,
      ...(port !== undefined ? { port } : {}),
      ...(intercept ? { intercept } : {}),
      ...(isRaw ? { raw: true } : {}),
    });
  }
  return out;
}

/**
 * The refusals of the converged facts that need no fact of the cluster (ADR-0068, ADR-0084): an Egress entry that
 * the list refuses (`egressFactsOf`; the Instance's list and each `workspace()`'s own list), a host of a Held secret
 * that `proxy` would refuse (`heldHostRefusal`: an address, for example), the host of a bound Repo that `proxy` would
 * refuse (`boundRepoRefusal`), two Workspaces of one id, a command that names a secret that the `secrets` list does
 * not hold, and commands that pass a bound of the operator (`commandBoundRefusals`). The Instance check runs them, so
 * `jr2 up` refuses before it builds or applies anything, and `jr2 check` gives the same answer. `convergedOf` runs them again, with the cluster's facts.
 */
export function convergedConfigRefusals(config: JR2Config, walk: PlacementWalk): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  const listed = new Set((config.secrets ?? []).map((e) => e.name));
  const refused = (f: () => void) => {
    try {
      f();
    } catch (err) {
      if (!(err instanceof ConvergedRefusal)) throw err;
      out.push(err.message);
    }
  };
  // The Instance's list, one time: `jr2 up` reads it for each Custodian, also when no Workspace reads it.
  refused(() => egressFactsOf(config.egress ?? [], "jr2.config.ts"));
  // The hosts of the Held secrets (ADR-0059): `proxy` refuses an address at its load, so `jr2 up` refuses it here,
  // before anything is built or applied.
  try {
    heldHostRefusal(config, claimedNamesOf(config, walk));
  } catch (err) {
    out.push((err as Error).message);
  }
  for (const ws of walk.workspaces) {
    const id = assemblyWorkspaceId({ workflow: ws.workflow, route: ws.pod.route });
    const where = `workflow "${ws.workflow}"`;
    if (ids.has(id)) {
      out.push(
        `${where}: two Workspaces have the id ${id} — a workspace() reached through another workspace()'s body has the ` +
          "outer one's id; put the inner workspace() under a key of a plain Machine's `actors` (ADR-0059)",
      );
    }
    ids.add(id);
    // The `workspace()`'s own list; the Instance's list is above.
    if (ws.pod.egress) refused(() => egressFactsOf(ws.pod.egress ?? [], where));
    for (const [slot, url] of Object.entries(ws.pod.bindings)) {
      const refusal = url === undefined ? undefined : boundRepoRefusal(where, slot, url);
      if (refusal !== undefined) out.push(refusal);
    }
    for (const effect of ws.pod.effects as readonly CarriedEffect[]) {
      if (effect.kind !== "command") continue;
      for (const name of new Set(effect.secrets ?? [])) {
        if (!listed.has(name)) {
          out.push(
            `${where}: the command "${effect.name}" names the secret "${name}", which the secrets list does not hold (ADR-0068)`,
          );
        }
      }
    }
    out.push(...commandBoundRefusals(where, [...podCommandsOf(ws.pod), ...pinnedScriptsOf(ws.pod)]));
  }
  return out;
}

type PodCommand = Extract<CarriedEffect, { kind: "command" }>;

/** Each `command` of a Workspace that runs in a Command pod (ADR-0068): it names a secret, or has a `pin` or `files`. */
const podCommandsOf = (pod: WorkspacePod): PodCommand[] =>
  pod.effects.filter((e): e is PodCommand => e.kind === "command" && e.placement === "sandbox");

/** Each pinned Script of a Workspace (ADR-0090): its programs run in a Command pod, on the commit of its input. */
const pinnedScriptsOf = (pod: WorkspacePod): CarriedScript[] => (pod.scripts ?? []).filter((script) => script.pin);

/**
 * The pod's own deadline, above the command's timeout, so that the pod ends when no Orchestrator lives to delete it
 * (ADR-0068).
 */
const commandDeadlineSeconds = (timeoutMs: number): number =>
  Math.ceil(timeoutMs / 1000) + COMMAND_DEADLINE_MARGIN_SECONDS;

/**
 * The commands and the pinned Scripts of a Workspace that pass a bound of the operator: too many, or a pod with too long a
 * deadline. The operator refuses the whole converged ConfigMap for one of them, so each Workspace of the Assembly would wait.
 */
function commandBoundRefusals(where: string, commands: ReadonlyArray<PodCommand | CarriedScript>): string[] {
  const out: string[] = [];
  if (commands.length > MAX_POD_COMMANDS) {
    out.push(
      `${where}: the Workspace has ${commands.length} commands and Scripts that run in a Command pod, and the most is ` +
        `${MAX_POD_COMMANDS}. Each command with a secret, a \`pin\` or \`files\` runs in one, and the programs of each ` +
        "Script with a `pin`: put some of them in another workspace(), or run them in the Sandbox (ADR-0068, ADR-0090)",
    );
  }
  for (const { kind, name, timeoutMs } of commands) {
    if (commandDeadlineSeconds(timeoutMs) <= MAX_COMMAND_DEADLINE_SECONDS) continue;
    const most = MAX_COMMAND_DEADLINE_SECONDS - COMMAND_DEADLINE_MARGIN_SECONDS;
    out.push(
      `${where}: the ${kind} "${name}" runs in a Command pod with a timeout of ${Math.ceil(timeoutMs / 1000)} s, and ` +
        `the longest is ${most} s (7 days less 5 minutes). Give it a shorter \`timeout\` (ADR-0068)`,
    );
  }
  return out;
}

/**
 * Why `proxy` would refuse the url that a Machine binds on a Repo Slot, at its load, or undefined (ADR-0051,
 * ADR-0053, ADR-0084). Its url is a local path or a `git://` url: a Sandbox fetches a Repo from the Repo cache, and
 * the cache fetches over https, http and ssh only. Or its host is an address, or it is not a name that `proxy` reads
 * (`repoHostFault`): the host of a Repo is an Intercepted host of the Sandbox, so the Sandbox's resolver answers its
 * name, and `proxy` ends its TLS with a leaf for that name. A url that a run gives is checked at the attach, with
 * the same rule.
 */
export function boundRepoRefusal(where: string, slot: string, url: string): string | undefined {
  let host: string | undefined;
  let scheme: string;
  try {
    ({ host, scheme } = repoIdentity(url));
  } catch {
    return undefined; // The walk refuses a url that names no Repo when the Machine binds it.
  }
  if (scheme === "local" || scheme === "git") {
    const what = scheme === "local" ? "a path on a disk" : "a git:// url";
    return (
      `${where}: Repo Slot "${slot}" binds ${JSON.stringify(url)}, which is ${what}. A Sandbox fetches a Repo from ` +
      "the Repo cache of the Instance, and the cache fetches over https, http and ssh only. Bind an https, http or " +
      "ssh url (ADR-0051, ADR-0053)"
    );
  }
  if (host === undefined) return undefined;
  const fault = repoHostFault(host);
  if (fault === undefined) return undefined;
  const why =
    fault === "address"
      ? "is an address. A Sandbox reaches a Repo by a DNS name only: the Custodian's resolver answers that name, " +
        "and the Custodian serves it with a certificate for that name"
      : "is not a DNS name that the Custodian can serve: labels of letters, digits and -, at most 253 characters " +
        "in all";
  return (
    `${where}: Repo Slot "${slot}" binds ${JSON.stringify(url)}, and its host ${host} ${why}. ` +
    "Bind a url whose host is a DNS name (ADR-0053, ADR-0084)"
  );
}

// --- the facts ----------------------------------------------------------------------------------

/** `host` for port 443, else `host:port`. */
const hostText = (h: { host: string; port: number }): string => (h.port === 443 ? h.host : `${h.host}:${h.port}`);

/** A quantity of cpu in Kubernetes' form: whole cores as a number, else millicores. */
const cpuText = (millis: number): string => (millis % 1000 === 0 ? String(millis / 1000) : `${millis}m`);
/** A quantity of memory in Kubernetes' form: the largest binary unit that divides it. */
function memoryText(bytes: number): string {
  for (const [unit, n] of [
    ["Gi", 2 ** 30],
    ["Mi", 2 ** 20],
    ["Ki", 2 ** 10],
  ] as const) {
    if (bytes % n === 0) return `${bytes / n}${unit}`;
  }
  return String(bytes);
}
function splitOf(s: { limits: { cpu?: string | number; memory?: string | number } } | undefined): Split | undefined {
  if (s === undefined) return undefined;
  const out: Split = {
    ...(s.limits.cpu !== undefined ? { cpu: String(s.limits.cpu) } : {}),
    ...(s.limits.memory !== undefined ? { memory: String(s.limits.memory) } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

/** The provider id of a model specifier: its part before the first `/`. */
const providerOf = (model: string): string => {
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : model;
};

/**
 * The Harness's target of one model provider (ADR-0059): `model-<provider id>`, at the custom
 * provider's `baseUrl`, the `harness.catalog` gateway, or the one host that pi's catalog sends the
 * provider's calls to. Undefined when jr2 knows no URL of the provider (a regional host, such as
 * Bedrock's, with no gateway): a Turn of that provider then fails at `proxy`, with its words.
 */
function modelTarget(config: JR2Config, id: string, held: ReadonlySet<string>): ProxyTarget | undefined {
  const custom = config.harness?.provider;
  if (custom !== undefined && custom.id === id) {
    return {
      id: `model-${id}`,
      url: custom.baseUrl,
      ...(custom.secret !== undefined && held.has(custom.secret) ? { secrets: [custom.secret] } : {}),
    };
  }
  const keys = Object.keys(MODEL_KEYS).filter((n) => MODEL_KEYS[n]!.providers.includes(id));
  const gateway = config.harness?.catalog?.[id]?.baseUrl;
  const host = keys.map((n) => MODEL_KEYS[n]!.host).find((h) => h !== undefined);
  const url = gateway ?? (host !== undefined ? `https://${host}` : undefined);
  if (url === undefined) return undefined;
  const secrets = keys.filter((n) => held.has(n));
  return { id: `model-${id}`, url, ...(secrets.length ? { secrets } : {}) };
}

/** The literal and the referenced Effect secrets of one Effector placement, as files (ADR-0068). */
function effectorFiles(plan: SandboxEffectorPlan | undefined, key: string): SecretFile[] {
  if (plan === undefined) return [];
  const out: SecretFile[] = [];
  const add = (name: string, source: { kind: "literal" } | { kind: "secret"; secret: string; key: string }) => {
    if (out.some((f) => f.name === name)) return;
    out.push(
      source.kind === "literal"
        ? { name, secret: effectorSecretName(key), key: name }
        : { name, secret: source.secret, key: source.key },
    );
  };
  for (const s of plan.secrets) add(s.name, s.source);
  return out;
}

/**
 * The part of one Custodian's `proxy` (ADR-0059): its Held secrets, by name and binding, the
 * Harness's targets (each model provider of its Agents, `model-<id>`, and each remote MCP server,
 * `mcp-<name>`), the names whose Stand-ins the Harness holds, and the Secret of the literal values.
 * For a Workspace's pod and for the Instance Custodian (`instance`) alike.
 */
export function heldPartOf(
  input: Pick<ConvergedInput, "config" | "placements" | "heldManifest" | "heldValues">,
  pod: { pod: string; where: string; granted: readonly string[]; models: readonly string[]; mcp: readonly string[] },
): { held: HeldFact[]; targets: ProxyTarget[]; harnessHeld: string[]; secret?: ContainerSecret } {
  const { config } = input;
  const { pod: id, where } = pod;
  const names = input.placements.held.find((p) => p.pod === id)?.names ?? [];
  const bindings = input.heldManifest.secrets.filter((b) => names.includes(b.name));
  const granted = new Set(pod.granted);
  const held: HeldFact[] = bindings.map((b) => ({
    name: b.name,
    ...(b.source.kind === "literal"
      ? { secret: heldSecretsSecret(id), key: b.name }
      : { secret: b.source.secret, key: b.source.key }),
    ...(b.hosts.length ? { hosts: b.hosts.map(hostText) } : {}),
    ...(b.headers.length ? { headers: [...b.headers] } : {}),
    ...(b.paths?.length ? { paths: [...b.paths] } : {}),
    ...(b.basic ? { basic: true } : {}),
    ...(b.scheme !== undefined ? { scheme: b.scheme } : {}),
    ...(granted.has(b.name) ? { sandbox: true } : {}),
  }));
  const heldNames = new Set(held.map((h) => h.name));
  for (const name of granted) {
    if (!heldNames.has(name)) {
      throw new ConvergedRefusal(
        `${where}: its workspace() grants "${name}", which no Held secret of its Custodian holds (ADR-0059)`,
      );
    }
  }
  const literals = Object.fromEntries(
    bindings.filter((b) => b.source.kind === "literal").map((b) => [b.name, input.heldValues[b.name]] as const),
  );
  for (const [name, value] of Object.entries(literals)) {
    if (value === undefined) throw new Error(`${where}: the literal value of ${name} is not known — a jr2 defect`);
  }
  const targets: ProxyTarget[] = [];
  for (const provider of [...new Set(pod.models.map(providerOf))].sort()) {
    const t = modelTarget(config, provider, heldNames);
    if (t !== undefined) targets.push(t);
  }
  for (const server of [...new Set(pod.mcp)].sort()) {
    const declared = config.mcp?.[server];
    if (declared === undefined || isStdioServer(declared)) continue;
    targets.push({
      id: `mcp-${server}`,
      url: declared.url,
      ...(declared.secret !== undefined && heldNames.has(declared.secret) ? { secrets: [declared.secret] } : {}),
    });
  }
  return {
    held,
    targets,
    harnessHeld: [...new Set(targets.flatMap((t) => t.secrets ?? []))],
    ...(Object.keys(literals).length
      ? {
          secret: {
            name: heldSecretsSecret(id),
            placement: id,
            container: "proxy" as const,
            data: literals as Record<string, string>,
          },
        }
      : {}),
  };
}

/**
 * The converged ConfigMap's content, and the Secret of each container that holds a value. Throws a
 * {@link ConvergedRefusal} for a fact that an ADR refuses, before anything is applied.
 */
export function convergedOf(input: ConvergedInput): { converged: Converged; secrets: ContainerSecret[] } {
  const { config } = input;
  const harnessEnv = containerEnvOf("harness", config.harness, HARNESS_ENV_SECRET, input.envFromKeys);
  const sandboxEnv = containerEnvOf("sandbox", config.sandbox, SANDBOX_ENV_SECRET, input.envFromKeys);
  const workspaces: Record<string, WorkspaceFacts> = {};
  const secrets: ContainerSecret[] = [];
  const credentials = config.git?.credentials ?? [];
  const pushOf = (url: string): string | undefined => {
    let identity: string;
    try {
      identity = repoIdentity(url).identity;
    } catch {
      return undefined;
    }
    const entry = matchCredential(identity, credentials);
    return entry !== undefined ? input.gitPushes.find((p) => p.match === entry.match)?.folder : undefined;
  };

  const leftOut = Object.fromEntries(Object.entries(input.leftOut ?? {}).map(([c, nodes]) => [c, [...nodes]]));
  const placementFacts = (nodeClass: string | undefined): PlacementFacts => {
    const { nodeSelector, tolerations } = placementOf(config.sandbox, nodeClass);
    return {
      ...(nodeSelector ? { nodeSelector: { ...nodeSelector } } : {}),
      ...(tolerations?.length ? { tolerations: [...tolerations] } : {}),
      ...(Object.keys(leftOut).length > 0 ? { leftOut } : {}),
    };
  };
  const readyScriptPods: NonNullable<FunctionFacts["readyScriptPods"]> = [];
  for (const ws of input.walk.workspaces) {
    const id = assemblyWorkspaceId({ workflow: ws.workflow, route: ws.pod.route });
    const where = `workflow "${ws.workflow}"`;
    if (workspaces[id] !== undefined) {
      throw new ConvergedRefusal(
        `${where}: two Workspaces have the id ${id} — a workspace() reached through another workspace()'s body has the ` +
          "outer one's id; put the inner workspace() under a key of a plain Machine's `actors` (ADR-0059)",
      );
    }
    const walked = input.sizes.find(
      (s) => s.workflow === ws.workflow && JSON.stringify(s.carried.route) === JSON.stringify(ws.pod.route),
    );
    if (walked === undefined) throw new Error(`${where}: the walk has no Size for the Workspace ${id} — a jr2 defect`);
    const { carried, size } = walked;

    const {
      held,
      targets,
      harnessHeld,
      secret: proxySecret,
    } = heldPartOf(input, {
      pod: id,
      where,
      granted: ws.pod.secrets,
      models: ws.pod.models,
      mcp: (ws.pod.mcp ?? []).map((m) => m.entry.server),
    });
    if (proxySecret !== undefined) secrets.push(proxySecret);

    // The Egress list (ADR-0084): the `workspace()`'s own, else the Instance's.
    const egress = egressFactsOf(ws.pod.egress ?? config.egress ?? [], ws.pod.egress ? where : "jr2.config.ts");

    // The bound Repos (ADR-0053): each Repo Slot whose url the Machine binds.
    const repos: BoundRepo[] = Object.entries(ws.pod.bindings)
      .filter((e): e is [string, string] => e[1] !== undefined)
      .map(([slot, url]) => {
        const refusal = boundRepoRefusal(where, slot, url);
        if (refusal !== undefined) throw new ConvergedRefusal(refusal);
        return { slot, url };
      });
    const push = [...new Set(repos.map((r) => pushOf(r.url)).filter((s): s is string => s !== undefined))];

    // The Effector (ADR-0068): its Effect secrets as files, its targets, and the commands of its Command
    // pods.
    const plan = input.placements.sandbox.find((p) => p.pod === id);
    const files = effectorFiles(plan, id);
    const effectorLiterals: Record<string, string> = {};
    for (const f of files) {
      if (f.secret !== effectorSecretName(id)) continue;
      const value = plan?.values[f.name] ?? input.effectValues[f.name];
      if (value === undefined)
        throw new Error(`${where}: the literal value of the Effect secret ${f.name} is not known — a jr2 defect`);
      effectorLiterals[f.name] = value;
    }
    if (Object.keys(effectorLiterals).length) {
      secrets.push({ name: effectorSecretName(id), placement: id, container: "effector", data: effectorLiterals });
    }
    const image = input.image(carried.image);
    // One image for each Command pod of the Workspace (ADR-0068): the one it states for them, else its Sandbox Image.
    const commandImage = ws.pod.effector?.image !== undefined ? input.image(ws.pod.effector.image) : image;
    const podCommands = podCommandsOf(ws.pod);
    const pinnedScripts = pinnedScriptsOf(ws.pod);
    const refusal = commandBoundRefusals(where, [...podCommands, ...pinnedScripts])[0];
    if (refusal !== undefined) throw new ConvergedRefusal(refusal);
    const commands: Record<string, CommandFacts> = {};
    for (const effect of podCommands) {
      const named = new Set(effect.secrets ?? []);
      for (const name of named) {
        if (!files.some((f) => f.name === name)) {
          throw new ConvergedRefusal(
            `${where}: the command "${effect.name}" names the secret "${name}", which the secrets list does not hold (ADR-0068)`,
          );
        }
      }
      commands[assemblyCommandId({ route: effect.route, slot: effect.name })] = {
        slot: effect.name,
        image: commandImage.ref,
        ...(commandImage.fallbackUser ? { fallbackUser: true } : {}),
        ...(named.size ? { secrets: files.filter((f) => named.has(f.name)) } : {}),
        deadlineSeconds: commandDeadlineSeconds(effect.timeoutMs),
      };
    }
    for (const script of pinnedScripts) {
      commands[assemblyCommandId({ route: script.route, slot: script.name })] = {
        slot: script.name,
        script: true,
        image: commandImage.ref,
        ...(commandImage.fallbackUser ? { fallbackUser: true } : {}),
        deadlineSeconds: commandDeadlineSeconds(script.timeoutMs),
      };
    }

    const user = carried.userImage !== undefined ? input.image(carried.userImage) : undefined;
    const refused = user?.user !== undefined ? userContainerRefusal(user.user) : undefined;
    if (refused !== undefined) {
      throw new ConvergedRefusal(
        `${where}: the User Container image ${JSON.stringify(carried.userImage)} ${refused}. The User Container ` +
          "does not run as root (ADR-0005): give the image a numeric USER above 0, such as `USER 1000`",
      );
    }
    const placement = placementFacts(carried.nodeClass);
    if (ws.pod.scripts?.length && !readyScriptPods.some((s) => s.nodeClass === carried.nodeClass)) {
      readyScriptPods.push({
        ...(carried.nodeClass !== undefined ? { nodeClass: carried.nodeClass } : {}),
        size: functionBounds(config.functions).readyScriptPods(carried.nodeClass),
        placement,
      });
    }
    workspaces[id] = {
      image: image.ref,
      size: { cpu: cpuText(size.cpu.millis), memory: memoryText(size.memory.bytes) },
      placement,
      ...(carried.workGroup !== undefined ? { workGroup: carried.workGroup } : {}),
      ...(image.fallbackUser ? { fallbackUser: true } : {}),
      // The Stand-in of each Held secret that the `workspace()` grants, as env of the Sandbox (ADR-0059).
      ...(held.some((h) => h.sandbox)
        ? { env: held.filter((h) => h.sandbox).map((h) => ({ name: h.name, value: `jr2-held-${h.name}` })) }
        : {}),
      ...(user !== undefined
        ? { user: { image: user.ref, ...(splitOf(carried.user) ? { split: splitOf(carried.user)! } : {}) } }
        : {}),
      ...(carried.docker !== undefined
        ? { docker: splitOf(carried.dockerResources) ? { split: splitOf(carried.dockerResources)! } : {} }
        : {}),
      proxy: {
        ...(egress.length ? { egress } : {}),
        ...(held.length ? { held } : {}),
        ...(targets.length ? { targets } : {}),
        ...(repos.length ? { repos } : {}),
        ...(input.guestModel ? { guestModel: true } : {}),
      },
      harness: {
        ...(harnessHeld.length ? { heldSecrets: harnessHeld } : {}),
        ...(ws.pod.secrets.length ? { grantedSecrets: [...new Set(ws.pod.secrets)] } : {}),
        ...(carried.projectContext !== undefined ? { projectContext: carried.projectContext } : {}),
      },
      secrets: {
        ...(files.length ? { effector: files } : {}),
        ...(push.length ? { push } : {}),
      },
      effector: {
        ...(plan?.targets.length
          ? {
              targets: plan.targets.map((t) => ({
                scheme: t.scheme,
                host: t.host,
                port: t.port,
                ...(t.secrets.length ? { secrets: [...t.secrets] } : {}),
              })),
            }
          : {}),
      },
      ...(Object.keys(commands).length ? { commands } : {}),
    };
  }

  const docker = Object.values(workspaces).some((w) => w.docker !== undefined);
  if (docker && input.kit.dockerd === undefined)
    throw new Error("a Workspace has Docker access and no dockerd image was resolved — a jr2 defect");
  const converged: Converged = {
    version: CONVERGED_VERSION,
    assembly: input.assembly,
    kit: {
      harness: { image: input.kit.harness, probe: [...input.commands.harness.probe] },
      proxy: { image: input.kit.proxy, probe: [...input.commands.proxy.probe] },
      effector: { image: input.kit.effector, probe: [...input.commands.effector.probe] },
      guest: {
        image: input.kit.guest,
        install: [...input.commands.guest.install],
        probe: [...input.commands.guest.probe],
      },
      ...(docker ? { dockerd: { image: input.kit.dockerd!, probe: [...input.commands.dockerd.probe] } } : {}),
    },
    orchestrator: { address: input.orchestrator.address, podLabels: { ...input.orchestrator.podLabels } },
    priorityClass: input.priorityClass,
    ...(input.trust !== undefined ? { trust: input.trust } : {}),
    ...(credentials.length
      ? {
          gitCredentials: credentials.map((c) => {
            const push = input.gitPushes.find((p) => p.match === c.match);
            const token = input.gitClones.find((t) => t.match === c.match && t.value === undefined);
            return {
              match: c.match,
              ...(push !== undefined
                ? {
                    push: {
                      name: push.folder,
                      files: push.files.map(({ name, secret, key }) => ({ name, secret, key })),
                    },
                  }
                : {}),
              // The user's Secrets that the entry names: the operator refuses each one in each tier of the env too.
              ...(token !== undefined ? { token: { secret: token.secret, key: token.key } } : {}),
              ...(gitCredentialSecrets(c).length ? { secrets: gitCredentialSecrets(c) } : {}),
            };
          }),
        }
      : {}),
    clusterCidrs: [...input.clusterCidrs],
    ...(input.harnessConfig !== undefined ? { harnessConfig: input.harnessConfig } : {}),
    ...(harnessEnv.length ? { harnessEnv: { env: harnessEnv } } : {}),
    ...(sandboxEnv.length ? { sandboxEnv: { env: sandboxEnv } } : {}),
    ...(hasFunction(input.walk)
      ? {
          functions: { image: input.kit.orchestrator, ...(readyScriptPods.length ? { readyScriptPods } : {}) },
        }
      : {}),
    workspaces,
  };
  return { converged, secrets };
}

/** Whether a Workflow has a Script or a Query, so that the operator makes pods of functions (ADR-0090). */
export const hasFunction = (walk: PlacementWalk): boolean =>
  walk.effects.some(({ effect }) => effect.kind === "script" || effect.kind === "query");

/** The content of a converged ConfigMap, as the operator reads it. Throws above its bound. */
export function convergedJson(c: Converged): string {
  const text = JSON.stringify(c);
  if (Buffer.byteLength(text) > MAX_CONVERGED) {
    throw new ConvergedRefusal(
      `the facts of Assembly ${c.assembly} are ${Buffer.byteLength(text)} bytes, above the ${MAX_CONVERGED} that a ConfigMap holds (ADR-0001)`,
    );
  }
  return text;
}

/** The immutable converged ConfigMap of an Assembly (ADR-0001, ADR-0069). */
export function convergedConfigMap(opts: {
  name: string;
  namespace: string;
  converged: Converged;
}): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name: convergedName(opts.converged.assembly),
      namespace: opts.namespace,
      labels: {
        "jr2.dev/instance": opts.name,
        "app.kubernetes.io/managed-by": "jr2",
        [LABEL_CONVERGED]: opts.converged.assembly,
      },
    },
    immutable: true,
    data: { [CONVERGED_KEY]: convergedJson(opts.converged) },
  };
}

/** The Secret of one container (ADR-0059, ADR-0068): labeled with its placement key, so a converge
 * deletes the one that no kept Assembly names. `data` goes base64, never `stringData` (ADR-0059's
 * server-side apply). */
export function containerSecretObject(opts: {
  name: string;
  namespace: string;
  secret: ContainerSecret;
}): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: opts.secret.name,
      namespace: opts.namespace,
      labels: {
        "jr2.dev/instance": opts.name,
        "app.kubernetes.io/managed-by": "jr2",
        [LABEL_PLACEMENT_SECRET]: opts.secret.placement,
      },
    },
    type: "Opaque",
    data: Object.fromEntries(Object.entries(opts.secret.data).map(([k, v]) => [k, Buffer.from(v).toString("base64")])),
  };
}

// --- the cluster's ranges (ADR-0084) -----------------------------------------------------------------

/** The bits of an address of either family, as one number. */
function addressBits(ip: string): { v6: boolean; bits: bigint } | undefined {
  const fam = isIP(ip);
  if (fam === 4) return { v6: false, bits: ip.split(".").reduce((a, o) => (a << 8n) | BigInt(Number(o)), 0n) };
  if (fam !== 6) return undefined;
  const [head, tail] = ip.includes("::") ? ip.split("::") : [ip, undefined];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const words = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  return { v6: true, bits: words.reduce((a, w) => (a << 16n) | BigInt(parseInt(w || "0", 16)), 0n) };
}

function rangeText(v6: boolean, bits: bigint, prefix: number): string {
  if (!v6) return `${[24n, 16n, 8n, 0n].map((s) => (bits >> s) & 255n).join(".")}/${prefix}`;
  const words = [112n, 96n, 80n, 64n, 48n, 32n, 16n, 0n].map((s) => ((bits >> s) & 0xffffn).toString(16));
  return `${words.join(":")}/${prefix}`;
}

/** The smallest range of one family that holds each of `ranges`. */
function coverOf(v6: boolean, ranges: ReadonlyArray<{ bits: bigint; prefix: number }>): string {
  const width = v6 ? 128 : 32;
  let prefix = Math.min(...ranges.map((r) => r.prefix));
  const first = ranges[0]!.bits;
  while (prefix > 0) {
    const shift = BigInt(width - prefix);
    if (ranges.every((r) => r.bits >> shift === first >> shift)) break;
    prefix--;
  }
  const shift = BigInt(width - prefix);
  return rangeText(v6, (first >> shift) << shift, prefix);
}

/** The most ranges that the converged facts carry: the bound of `clusterCidrs` in the CRDs (`maxItems: 16`) and in the
 * operator's check (`checkCIDRs`), so that each dial guard holds a short list. */
export const CLUSTER_CIDRS_MAX = 16;

/**
 * The pod and Service ranges of the cluster (ADR-0084): each node's `podCIDRs`, and each ServiceCIDR
 * object's `cidrs` (networking.k8s.io/v1, Kubernetes 1.33 and later). `proxy` refuses each address in
 * them, and so do the dial guards of the Effector and of the cache. No range is ever cut: the Service ranges come
 * first, and while the list holds more than {@link CLUSTER_CIDRS_MAX} ranges, the group with the most ranges (the
 * pod ranges or the Service ranges of one family) becomes the one smallest range that holds them. A cover can hold
 * more addresses than the cluster has, which refuses more and opens nothing. Each value is the API's, and a value that
 * does not parse is left out. A refusal, with the fix, when either kind of range is not found: a gap in the list is an
 * address of the cluster that a Sandbox could reach.
 */
export function clusterCidrsOf(
  nodes: ReadonlyArray<{ spec?: { podCIDR?: unknown; podCIDRs?: unknown } }>,
  serviceCidrs: ReadonlyArray<{ spec?: { cidrs?: unknown } }>,
): string[] {
  const parse = (list: unknown[]) =>
    list.flatMap((c) => {
      if (typeof c !== "string") return [];
      const [ip, p] = c.split("/");
      const a = ip === undefined ? undefined : addressBits(ip);
      const prefix = Number(p);
      if (a === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > (a.v6 ? 128 : 32)) return [];
      const shift = BigInt((a.v6 ? 128 : 32) - prefix);
      return [{ v6: a.v6, bits: (a.bits >> shift) << shift, prefix }];
    });
  const pods = parse(
    nodes.flatMap((n) => {
      const many = Array.isArray(n.spec?.podCIDRs) ? (n.spec!.podCIDRs as unknown[]) : [];
      return many.length ? many : [n.spec?.podCIDR];
    }),
  );
  const services = parse(
    serviceCidrs.flatMap((s) => (Array.isArray(s.spec?.cidrs) ? (s.spec!.cidrs as unknown[]) : [])),
  );
  if (pods.length === 0) {
    throw new ConvergedRefusal(
      "no node of the cluster states its pod range (spec.podCIDRs), so jr2 cannot keep a Sandbox from the cluster's " +
        "addresses — a cluster whose CNI gives pod addresses from its own pools is not supported yet (ADR-0084)",
    );
  }
  if (services.length === 0) {
    throw new ConvergedRefusal(
      "the cluster has no ServiceCIDR object (networking.k8s.io/v1, Kubernetes 1.33 and later), so jr2 cannot find the " +
        "Service range and cannot keep a Sandbox from it (ADR-0084)",
    );
  }
  // Four groups, the Service ranges first: each family of each kind, each range once.
  const groups = [services, pods].flatMap((kind) =>
    [false, true].flatMap((v6) => {
      const fam = kind.filter((r) => r.v6 === v6);
      if (fam.length === 0) return [];
      const texts = [...new Set(fam.map((r) => rangeText(v6, r.bits, r.prefix)))];
      return [{ v6, fam, texts }];
    }),
  );
  const total = () => new Set(groups.flatMap((g) => g.texts)).size;
  // Each step makes one group one range, so at most four steps; four ranges always fit.
  while (total() > CLUSTER_CIDRS_MAX) {
    const largest = groups.reduce((a, g) => (g.texts.length > a.texts.length ? g : a));
    largest.texts = [coverOf(largest.v6, largest.fam)];
  }
  return [...new Set(groups.flatMap((g) => g.texts))];
}
