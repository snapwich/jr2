// Where each secret of the `secrets` list goes (ADR-0068, ADR-0059): placement is READ, never
// declared, and naming is placement on both sides. A pod gets the secrets something in it names:
//
//   - a Workspace's pod: the Held secrets its `workspace()` lists under `secrets: [...]`, and the
//     model keys of the Agents whose Turns run there — a model key is claimed by the PROVIDER;
//   - the Instance Harness: the model keys of the `"none"` Agents it hosts, and the secrets of the
//     remote MCP servers they name (ADR-0079), and nothing else (they cannot execute code, ADR-0031,
//     so nothing else is theirs to use);
//   - a Workspace's pod also holds the secret of each MCP server an Agent there names (ADR-0079):
//     "a Custodian holds what its pod's Agents name";
//   - an Effector: what its Effects name with `secret("name")` — the Instance Effector what its
//     `http` Effects name and the token of each `dispatch` with a target (ADR-0071; a dispatch with
//     no target runs in the Orchestrator's own process and names nothing); a Workspace's Sandbox Effector what its file-body `http`s and
//     credentialed `command`s name. Of these, the Custodian holds each bearer, Basic or header secret
//     of a file-body `http` for it: the secret is a binding of the Workspace's held manifest, toward
//     the Effect's target, and the Effector's file holds its Stand-in. The push credential its
//     `push`es spend is not placed here: the provision names the entry the slot's url matches on the
//     Sandbox, by reference, and binds its token in the Custodian (git-push.ts, ADR-0051);
//   - the Instance Effector also holds the secret of each Hook with a `mac` verifier, and its fence
//     takes each host that a Hook's kind declares in `posts`, with no secret (ADR-0068, ADR-0078);
//   - the Orchestrator gets only the sha-256 digest of the secret of each Hook with a `token`
//     verifier, in `jr2-hook-digests`, and never the value (ADR-0078).
//
// Each Harness pod's Egress list is read here too (ADR-0084), from the same walk: its own or the
// Instance's `egress`, the hosts its Sandbox Effector sends a secret to, and its SSH Repos. A host
// that jr2 reaches from the pod with no secret and that the list does not permit is refused here,
// with the entry to add. The hosts of its Held secrets join the list in `egressRulesOf`.
//
// `hosts`, `headers` and `paths` are an entry's BINDING — where a Custodian may put the value — and
// never its placement. Both is both, and `jr2 up` reports it per pod; an entry nothing names goes
// nowhere, and `jr2 up` warns.
//
// Pure and host-side, like `heldSecretsOf`: only `jr2 up` has the `.env` values. It refuses a name
// the list does not hold, and an Effect secret shorter than 8 characters (ADR-0068): the Effector
// replaces every match of a secret in what it returns, and a short one would match ordinary text.

import { createHash } from "node:crypto";
import { isIP } from "node:net";
import {
  effectorBindingName,
  leafStem,
  parseTarget,
  providerClaims,
  sourceOf,
  workspaceHeldPod,
  PROVIDER_KEY_NAME,
  type HeldBinding,
  type HeldLookups,
} from "./held-secrets.ts";
import { isStdioServer, mcpTimeoutMs, type JR2Config, type McpRemoteServer } from "./config.ts";
import { hookParts } from "./hook-kinds/door.ts";
import { needsASlot } from "./effect.ts";
import { declaredPushKinds, pushRefusal } from "./git-push.ts";
import { INSTANCE_HARNESS_HELD_POD } from "./names.ts";
import { MODEL_KEYS } from "./model-keys.ts";
import {
  egressWarnings,
  fenceRangesOf,
  httpHostOf,
  missingEntry,
  parseEgressList,
  permits,
  sshHostOf,
  type EgressItem,
  type HostPort,
  type RequiredHost,
} from "./egress.ts";
import { routeText, TOKEN_SCHEMES, type CarriedEffect, type WorkspacePod } from "./parts.ts";

/** The shortest Effect secret jr2 accepts (ADR-0068) — the Effector refuses a shorter file at start. */
export const EFFECT_SECRET_MIN_LENGTH = 8;

/** One Effect secret in one placement: a literal `jr2 up` writes, or a key of the user's Secret. */
export type EffectSecret = { name: string; source: HeldBinding["source"] };

/** One target an Effect placed in an Effector may call, with the secrets it names there. */
export type EffectorTargetConfig = { scheme: "http" | "https"; host: string; port: number; secrets: string[] };

/** One MCP server an `mcp` Effect placed in the Instance Effector calls (ADR-0079): `effector.json`'s
 * `mcp` entry — its url, the name of its secret, and its `timeout` in milliseconds. Never a value. */
export type EffectorMcpServer = { url: string; secret?: string; timeoutMs: number };

/** What one Effector placement holds and allows — what `jr2 up` converges from. */
export type EffectorPlan = {
  placement: "instance";
  /** Every Effect secret placed there, in list order. */
  secrets: EffectSecret[];
  /** The literal values, by name — host-side only, for the placement's Secret. */
  values: Record<string, string>;
  /** `effector.json`'s targets: one per distinct (target, secrets) an Effect placed there names. */
  targets: EffectorTargetConfig[];
  /** `effector.json`'s `mcp`: each server an `mcp` Effect placed there names, by its name in the
   * `mcp` block (ADR-0079). Empty when there is none. */
  mcp: Record<string, EffectorMcpServer>;
  /** The longest timeout among the Effects placed there, in milliseconds. */
  longestTimeoutMs: number;
  /** The Effects placed there, as `<workflow>/<slot>`. */
  effects: string[];
  /** The Hooks it serves (ADR-0068): each one with a `mac` verifier, or whose kind declares
   * `posts`, by name. */
  hooks: string[];
};

/** The secret of a Hook with a `token` verifier (ADR-0078): `jr2 up` writes the sha-256 digest of
 * its value into `jr2-hook-digests`, from the literal or from the key of the user's Secret. */
export type HookTokenSecret = { name: string } & ({ value: string } | { secret: string; key: string });

/** One registered Machine's Effect, as `jr2 up` walked it. */
export type PlacedEffect = { workflow: string; effect: CarriedEffect };

/** One registered Machine's Workspace, as `jr2 up` walked it. */
export type PlacedWorkspace = { workflow: string; pod: WorkspacePod };

/** What the registered Machines name, as the walk read it. */
export type PlacementWalk = {
  effects: readonly PlacedEffect[];
  workspaces: readonly PlacedWorkspace[];
  /** The models of the `"none"` Agents, and the MCP servers they name (ADR-0079) — present when
   * the Instance Harness is converged. */
  instanceHarness?: { models: readonly string[]; servers?: readonly string[] };
};

/** One Harness pod's Held secrets: what its Custodian holds. */
export type HeldPodPlan = {
  /** The pod key its held objects are keyed by (`INSTANCE_HARNESS_HELD_POD`, `workspaceHeldPod`). */
  pod: string;
  /** For a human: `the Instance Harness`, `Workspace of workflow "task" → "review"`. */
  label: string;
  /** The names it holds, in list order; the custom provider's key last. */
  names: string[];
  /** Of `names`, those a provider claims (the rest the `workspace()` lists, or an MCP server). */
  byProvider: string[];
  /** Of `names`, the secrets of the MCP servers its Agents name (ADR-0079), each with those
   * servers. Absent when there is none. */
  byServer?: Record<string, string[]>;
  /** What its Egress list is made of (ADR-0084), beside the hosts its Held secrets are bound to,
   * which `heldSecretsOf` resolves: `egressRulesOf` joins the two. */
  egress: PodEgress;
  /** The secrets the Custodian holds for its Sandbox Effector (ADR-0068), as bindings of its held
   * manifest, and the literal values among them by binding name. Absent when there is none. */
  effector?: { bindings: HeldBinding[]; values: Record<string, string> };
};

/**
 * One Harness pod's Egress list before its Held secrets are resolved (ADR-0084):
 *
 * - `list`: the entries it may reach. A Workspace's own `egress`, else the Instance's. The Instance
 *   Harness has no entry of the author's: it gets the Instance's entries for the hosts that `jr2 up`
 *   requires, narrowed to each one.
 * - `effector`: the hosts to which its Sandbox Effector sends a secret: each `http` Effect's target
 *   that names one, and the host of each HTTPS push. Each is an Intercepted host and needs no entry.
 * - `repos`: the host and port of each SSH Repo that its Workspace binds, a Tunneled host.
 */
export type PodEgress = { list: EgressItem[]; effector: HostPort[]; repos: HostPort[] };

/** The Egress parts of a pod in the door's walk, which does not derive them (`refuseEffectSecrets`). */
const NO_EGRESS: PodEgress = { list: [], effector: [], repos: [] };
/** The config path of the Instance's Egress list, as a refusal and a warning name it. */
const INSTANCE_EGRESS_AT = "jr2.config.ts at egress";

/** One push of a Workspace (ADR-0067, ADR-0051): its Repo Slot, whether it signs, and — for a slot the
 * Machine binds to a url — that url and the `git.credentials` entry it matches. A slot the run or a
 * `customize()` binds has no url here: the provision matches it. `signingKey` is true when its
 * Sandbox Effector can hold a signing key for it, signed or not: the provision projects the whole
 * push Secret of the entry, its signing key with it. That is so when the entry it matches carries a
 * `sign` field, or, for a slot that the provision matches, when an entry of the list carries one. */
export type SandboxPush = {
  slot: string;
  sign: boolean;
  squash?: true;
  url?: string;
  match?: string;
  signingKey?: true;
};

/** A Workspace's Sandbox Effector (ADR-0068): what `jr2 up` writes for it. */
export type SandboxEffectorPlan = {
  placement: "sandbox";
  /** The pod key its objects are keyed by (`workspaceHeldPod`). */
  pod: string;
  label: string;
  /** The `workspace()`'s `effector: { image }`, as written; absent → the Sandbox Image. */
  image?: string;
  /** The `workspace()`'s Sandbox Image, as written; absent → `images/default`, then the stock
   * Harness. What the Effector runs in when it names no image of its own. */
  sandboxImage?: string;
  /** Every Effect secret its Effects name that it holds as a value, in list order: a credentialed
   * command's, and one in a url's path. */
  secrets: EffectSecret[];
  /** The literal values of `secrets`, by name — host-side only. */
  values: Record<string, string>;
  /** Every Effect secret that rides a header of its file-body `http`s (a bearer, a Basic password, a
   * header secret), in list order: the Custodian holds its value toward the Effect's target, and its
   * file holds its Stand-in (ADR-0068). `binding` is its name in the held manifest. */
  custodian: Array<{ name: string; binding: HeldBinding }>;
  /** The literal values of `custodian`, by binding name — host-side only, for the pod's
   * `jr2-held-secrets-<pod>`. */
  custodianValues: Record<string, string>;
  /** The targets its file-body `http`s name, with their secrets. */
  targets: EffectorTargetConfig[];
  /** Its pushes, by Repo Slot: what the provision resolves to an entry's push Secret. */
  pushes: SandboxPush[];
  /** Whether it holds a credentialed `command`: a node whose kernel cannot confine the child
   * (Landlock) stops the Effector's start, and the provision fails (ADR-0068). */
  commands: boolean;
  /** Its Effects, as `<workflow>/<slot>`. */
  effects: string[];
};

export type SecretPlacements = {
  /** Every Harness pod the walk found — each Workspace, then the Instance Harness — with what its
   * Custodian holds. A pod that holds nothing is here too: its Custodian still runs. */
  held: HeldPodPlan[];
  /** Every name some pod holds — what `heldSecretsOf` normalizes. */
  claimed: Set<string>;
  /** The Instance Effector, when an Effect is placed there or a Hook needs it; absent otherwise. */
  instance?: EffectorPlan;
  /** Each Workspace whose body places an Effect in its Sandbox Effector. */
  sandbox: SandboxEffectorPlan[];
  /** The secrets of the `token` Hooks, in list order: only their digests reach the Orchestrator. */
  hookTokens: HookTokenSecret[];
  /** One line per secret, then one per pod: where each goes, what each holds. */
  report: string[];
  warnings: string[];
};

/**
 * The refusals that need only the config and the walk, never the cluster: a name listed twice, a
 * name an Effect or a `workspace()` names that the list does not hold, a literal Effect secret
 * shorter than 8 characters, and a host that a pod reaches with no secret and that its Egress list
 * does not permit (ADR-0084). `jr2 up` and `jr2 check` run it right after the walk, before anything
 * is built or applied.
 *
 * The Orchestrator's door runs it with `egress: false`. The door loads `jr2.config.ts` with no
 * `.env`, so a key that the host reads from `.env` (a provider's `apiKey`) is absent there, and the
 * provider's host would read as one with no secret. The Egress refusals are the host's alone, as
 * the urls of the `mcp` block are.
 */
export function refuseEffectSecrets(config: JR2Config, walk: PlacementWalk, opts: { egress?: boolean } = {}): void {
  const { entries, namedBy } = namesOf(config, walk);
  heldPodsOf(config, walk, new Set(entries.map((e) => e.name)), opts.egress ?? true);
  for (const e of entries) {
    // An empty value is refused later with the list's own rule (`sourceOf`): it is an unset variable.
    if (namedBy.has(e.name) && e.value) shortRefusal(e, e.value.length);
  }
  for (const ws of walk.workspaces) {
    refuseWithNoSlot(ws);
    pushesOf(config, ws);
    custodianHeldOf(ws);
  }
}

/**
 * A Workspace with no Repo Slot (ADR-0051) has no branch and no commit, so the two Sandbox Effector kinds that
 * run on a commit of a slot's branch have none: a `push`, and a `command` with an Effect secret
 * (ADR-0067). A `worktree()` has no clone to cut from (ADR-0075). Refused here, before anything is
 * built, as the invoke would refuse them mid-run. A file-body `http` reads `/work` and stays.
 */
function refuseWithNoSlot(ws: PlacedWorkspace): void {
  if (!ws.pod.noSlot) return;
  for (const effect of ws.pod.effects) {
    // Every `command` placed in a Sandbox Effector names a secret: the others run beside the Agent.
    const why = needsASlot(effect.kind);
    if (why === undefined) continue;
    throw new Error(
      `workflow "${ws.workflow}": ${effect.kind} "${effect.name}" runs in ${workspaceLabel(ws)}, which has no Repo ` +
        `Slot: ${why} (ADR-0051)`,
    );
  }
  const [cut] = ws.pod.cuts ?? [];
  if (cut !== undefined) {
    throw new Error(
      `workflow "${ws.workflow}": worktree "${cut}" runs in ${workspaceLabel(ws)}, which has no Repo Slot: ` +
        `${needsASlot("worktree")} (ADR-0075)`,
    );
  }
}

/**
 * Read where each secret goes, or throw the first refusal. `walk` is what the registered Machines
 * name; `lookups.secretKeys` is R10's read of the user's Secrets, and `lookups.valueLength` the
 * length of a `valueFrom` Effect secret's value there, which is refused when short as a literal is.
 */
export function secretPlacementsOf(
  config: JR2Config,
  walk: PlacementWalk,
  lookups: Pick<HeldLookups, "secretKeys" | "valueLength"> = {},
): SecretPlacements {
  const { entries, namedBy, instancePlaced, hooks, tokenHooks } = namesOf(config, walk);
  const { pods, redundant } = heldPodsOf(config, walk, new Set(entries.map((e) => e.name)), true);
  const claimed = new Set(pods.flatMap((p) => p.names));

  const report: string[] = [];
  const warnings: string[] = [];
  const secrets: EffectSecret[] = [];
  const values: Record<string, string> = {};
  const hookTokens: HookTokenSecret[] = [];
  for (const e of entries) {
    const named = namedBy.get(e.name) ?? [];
    if (named.length > 0) {
      const source = sourceOf(e, lookups);
      if (source.kind === "literal") {
        const value = e.value as string;
        shortRefusal(e, value.length);
        values[e.name] = value;
      } else {
        // The user's Secret holds the value; `jr2 up` measures it there, and this check reads its length.
        const length = lookups.valueLength?.(source.secret, source.key);
        if (length !== undefined) shortRefusal(e, length);
      }
      secrets.push({ name: e.name, source });
    }
    const heldIn = pods.filter((p) => p.names.includes(e.name)).map((p) => p.label);
    const effectIn = [...new Set(named.map((n) => n.where))].map(
      (where) =>
        `an Effect secret in ${where} (${[...new Set(named.filter((n) => n.where === where).map((n) => n.label))].join(
          ", ",
        )})`,
    );
    const where = [...(heldIn.length ? [`Held in ${heldIn.join(", ")}`] : []), ...effectIn];
    // A `token` Hook names its secret: the Orchestrator gets its digest, never its value (ADR-0078).
    const byToken = tokenHooks.get(e.name);
    if (byToken !== undefined) {
      const source = sourceOf(e, lookups);
      hookTokens.push(
        source.kind === "literal"
          ? { name: e.name, value: e.value as string }
          : { name: e.name, secret: source.secret, key: source.key },
      );
      where.push(`a digest in the Orchestrator (${byToken.map((h) => `hook ${h}`).join(", ")})`);
    }
    if (where.length === 0) {
      warnings.push(
        `${e.at} (${e.name}) is named by nothing; goes nowhere — no workspace() lists it, no Agent's provider ` +
          "reads it, and no Effect or Hook names it (ADR-0059, ADR-0068)",
      );
      continue;
    }
    report.push(`secret ${e.name}: ${where.join(" and ")}`);
  }
  const custom = config.harness?.provider;
  if (custom?.apiKey && !claimed.has(PROVIDER_KEY_NAME)) {
    warnings.push(
      `harness.provider.apiKey is named by nothing; goes nowhere — no Agent names a "${custom.id}/…" model (ADR-0059)`,
    );
  }
  for (const p of pods) {
    const holds = p.names.map((n) =>
      p.byProvider.includes(n)
        ? `${n} (provider)`
        : p.byServer?.[n] !== undefined
          ? `${n} (mcp ${p.byServer[n]!.join(", ")})`
          : n,
    );
    report.push(`${p.label}: Custodian holds ${holds.length ? holds.join(", ") : "nothing"}`);
  }
  for (const { label, name } of redundant) {
    report.push(`${label}: secrets lists ${name}, which its Agents' provider claims already — redundant`);
  }
  warnings.push(...egressWarningsOf(pods, config));

  const instanceSecrets = new Set([
    ...instancePlaced.flatMap((p) => effectSecretsOf(config, p.effect)),
    ...hooks.flatMap((h) => (h.secret === undefined ? [] : [h.secret])),
  ]);
  const instance =
    instancePlaced.length === 0 && hooks.length === 0
      ? undefined
      : effectorPlan(
          instancePlaced,
          hooks,
          secrets.filter((s) => instanceSecrets.has(s.name)),
          values,
          config,
        );
  if (instance) {
    report.push(
      `the Instance Effector: holds ${instance.secrets.length ? instance.secrets.map((s) => s.name).join(", ") : "nothing"}`,
    );
  }
  const sandbox: SandboxEffectorPlan[] = [];
  for (const ws of walk.workspaces) {
    if (ws.pod.effects.length === 0) continue;
    const plan = sandboxPlanOf(config, ws, secrets, values);
    // Two plans of one pod key would give a Workspace's Effector another's secrets (ADR-0059).
    if (sandbox.some((p) => p.pod === plan.pod)) throw sharedPodKey(plan.pod, plan.label);
    sandbox.push(plan);
    // The Custodian of the Workspace's pod holds the Effector's header secrets (ADR-0068).
    const held = pods.find((p) => p.pod === plan.pod);
    if (held !== undefined && plan.custodian.length > 0) {
      held.effector = { bindings: plan.custodian.map((c) => c.binding), values: plan.custodianValues };
    }
    const holds = plan.secrets.map((s) => s.name);
    const forIt = plan.custodian.map((c) => c.name);
    // Exact for a slot the Machine binds; for one the run or a customize() binds, the entry is
    // the one its url matches at provision (ADR-0051).
    const pushes = plan.pushes.map(
      (p) =>
        `Repo Slot "${p.slot}" with ` +
        (p.match !== undefined
          ? `git.credentials "${p.match}"`
          : "the git.credentials entry its url matches at provision"),
    );
    report.push(
      `${plan.label}: Sandbox Effector (image ${plan.image ?? "the Sandbox Image"}) holds ` +
        `${holds.length ? holds.join(", ") : "no Effect secret"}` +
        `${forIt.length ? `; the Custodian holds ${forIt.join(", ")} for it` : ""}` +
        `${pushes.length ? `; pushes ${pushes.join(", ")}` : ""}`,
    );
  }
  return { held: pods, claimed, ...(instance ? { instance } : {}), sandbox, hookTokens, report, warnings };
}

/** A Workspace's Sandbox Effector: the secrets its Effects name, the targets its file-body https call, its
 * pushes by Repo Slot, and whether it holds a credentialed command. */
function sandboxPlanOf(
  config: JR2Config,
  ws: PlacedWorkspace,
  secrets: EffectSecret[],
  values: Record<string, string>,
): SandboxEffectorPlan {
  const named = new Set(ws.pod.effects.flatMap((e) => e.secrets ?? []));
  const custodian = custodianHeldOf(ws);
  const own = secrets.filter((s) => named.has(s.name) && !custodian.has(s.name));
  const bindings: Array<{ name: string; binding: HeldBinding }> = [];
  const custodianValues: Record<string, string> = {};
  for (const s of secrets) {
    const held = custodian.get(s.name);
    if (held === undefined) continue;
    const binding: HeldBinding = {
      name: effectorBindingName(s.name),
      source: s.source,
      hosts: held.hosts.map((h) => ({ ...h, leaf: leafStem(h.host, h.port) })),
      headers: held.headers,
      holder: "effector",
      ...(held.basic ? { basic: true as const } : {}),
    };
    bindings.push({ name: s.name, binding });
    if (s.source.kind === "literal" && values[s.name] !== undefined) custodianValues[binding.name] = values[s.name]!;
  }
  const targets: EffectorTargetConfig[] = [];
  for (const effect of ws.pod.effects) {
    if (effect.kind !== "http") continue;
    // An Open url has no target, so it allows nothing: `jr2 up` refuses it before this (ADR-0054).
    if (effect.target === undefined) continue;
    const t = { ...effect.target, secrets: [...effect.secrets].sort() };
    const same = (x: EffectorTargetConfig) =>
      x.scheme === t.scheme && x.host === t.host && x.port === t.port && x.secrets.join() === t.secrets.join();
    if (!targets.some(same)) targets.push(t);
  }
  refuseWithNoSlot(ws);
  const pushes = pushesOf(config, ws);
  const commands = ws.pod.effects.some((e) => e.kind === "command" && (e.secrets?.length ?? 0) > 0);
  return {
    placement: "sandbox",
    pod: workspaceHeldPod({ workflow: ws.workflow, route: ws.pod.route }),
    label: workspaceLabel(ws),
    ...(ws.pod.effector ? { image: ws.pod.effector.image } : {}),
    ...(ws.pod.image !== undefined ? { sandboxImage: ws.pod.image } : {}),
    secrets: own,
    values: Object.fromEntries(Object.entries(values).filter(([name]) => own.some((s) => s.name === name))),
    custodian: bindings,
    custodianValues,
    targets,
    pushes,
    commands,
    effects: ws.pod.effects.map((e) => `${ws.workflow}/${e.name}`),
  };
}

/** The token schemes as a refusal names them: `"Bearer", "Token", … or "SSWS"`. */
const schemeList = `${TOKEN_SCHEMES.slice(0, -1)
  .map((t) => `"${t}"`)
  .join(", ")} or "${TOKEN_SCHEMES.at(-1)}"`;

/** The longest binding name the Custodian's control process takes (an env name, ADR-0059). */
const BINDING_NAME_MAX = 128;

type CustodianHeld = { hosts: Array<{ host: string; port: number }>; headers: string[]; basic: boolean };

/**
 * The secrets that ride a header of the Workspace's file-body `http`s (ADR-0068), by name: the
 * targets and headers the Custodian binds each to, and whether it rides Basic. Throws, with the fix,
 * on a form the Custodian cannot swap (ADR-0059: the Stand-in alone, a scheme of `TOKEN_SCHEMES` and the Stand-in, or
 * a Basic pair whose password is the Stand-in), on a target whose scheme does not agree with its
 * port (the Custodian reads plain HTTP on port 80 alone, ADR-0084), on a secret that the Effector
 * must also hold as a value (in a url's path, or in a credentialed command's env: its file holds one
 * of the two), and on a name too long for a binding.
 */
function custodianHeldOf(ws: PlacedWorkspace): Map<string, CustodianHeld> {
  const out = new Map<string, CustodianHeld>();
  const asValue = new Map<string, string>();
  for (const effect of ws.pod.effects) {
    if (effect.kind === "command") for (const s of effect.secrets ?? []) asValue.set(s, `the command "${effect.name}"`);
    if (effect.kind === "http") for (const s of effect.urlSecrets ?? []) asValue.set(s, `the url of "${effect.name}"`);
  }
  for (const effect of ws.pod.effects) {
    if (effect.kind !== "http" || effect.target === undefined) continue;
    const t = effect.target;
    for (const h of effect.headerSecrets ?? []) {
      const at = `workflow "${ws.workflow}": the http Effect "${effect.name}" runs in ${workspaceLabel(ws)}`;
      if (h.form === "other") {
        throw new Error(
          `${at}, and its ${h.header} header holds secret("${h.secret}") in a form the Custodian cannot swap: ` +
            "the Custodian holds a Sandbox Effector's header secret, and swaps its Stand-in when the header is the " +
            `secret alone, a scheme, one space and the secret, where the scheme is ${schemeList} in any case, or a ` +
            "Basic pair whose user is text and whose password is the secret (ADR-0068, ADR-0059)",
        );
      }
      if ((t.scheme === "http") !== (t.port === 80)) {
        throw new Error(
          `${at}, and its ${h.header} header holds secret("${h.secret}"), which the Custodian holds, toward ` +
            `${t.scheme}://${t.host}:${t.port}: the Custodian reads plain HTTP on port 80 alone and ends TLS on each ` +
            "other port of a host it holds a secret for, so this call cannot work. Use https on a port other than 80, " +
            "or http on port 80 (ADR-0068, ADR-0084)",
        );
      }
      const also = h.url ? `the url of "${effect.name}"` : asValue.get(h.secret);
      if (also !== undefined) {
        throw new Error(
          `${at}, and secret("${h.secret}") rides its ${h.header} header, where the Custodian holds it, and ${also}, ` +
            "where the Sandbox Effector holds its value: one file cannot hold both. Name two secrets (ADR-0068)",
        );
      }
      if (effectorBindingName(h.secret).length > BINDING_NAME_MAX) {
        throw new Error(
          `${at}, and the name of secret("${h.secret}") is too long for the Custodian, which holds it: the binding ` +
            `name "effector_" + the name, where each character other than a letter or a digit takes three, may have ` +
            `at most ${BINDING_NAME_MAX} characters. Use a shorter name (ADR-0068)`,
        );
      }
      const known = out.get(h.secret) ?? { hosts: [], headers: [], basic: false };
      if (!known.hosts.some((x) => x.host === t.host && x.port === t.port))
        known.hosts.push({ host: t.host, port: t.port });
      if (!known.headers.includes(h.header)) known.headers.push(h.header);
      known.basic ||= h.form === "basic";
      out.set(h.secret, known);
    }
  }
  return out;
}

/**
 * Each push of a Workspace, by Repo Slot (ADR-0051), or the refusal with the fix — for a
 * slot the Machine binds to a url, whose entry `jr2 up` can see: a url no entry matches, a local
 * path or `git://`, an `http://` url (a push credential goes over https or ssh only), an entry that
 * holds no credential the url's scheme can spend (anonymous admits a clone, never a push), and
 * `sign: true` on an entry with no `sign` field. A slot the run or a `customize()` binds is checked
 * the same way at provision, against the url it then has.
 */
function pushesOf(config: JR2Config, ws: PlacedWorkspace): SandboxPush[] {
  const out: SandboxPush[] = [];
  const slots = Object.keys(ws.pod.bindings);
  const list = config.git?.credentials ?? [];
  const signingKey = (signs: boolean) => (signs ? ({ signingKey: true } as const) : {});
  for (const effect of ws.pod.effects) {
    if (effect.kind !== "push") continue;
    const slot = effect.slot ?? (slots.length === 1 ? slots[0] : undefined);
    if (slot === undefined) continue;
    const sign = effect.sign === true;
    // An unsigned squash needs the entry's committer (ADR-0067); a signed one has the signer's.
    const squash = effect.squash === true && !sign ? ({ squash: true } as const) : {};
    const same = (p: SandboxPush) => p.slot === slot && p.sign === sign && (p.squash === true) === "squash" in squash;
    const url = ws.pod.bindings[slot];
    if (url === undefined) {
      if (!out.some(same)) out.push({ slot, sign, ...squash, ...signingKey(list.some((e) => e.sign !== undefined)) });
      continue;
    }
    const at = `workflow "${ws.workflow}": push "${effect.name}" pushes Repo Slot "${slot}" (${url})`;
    const checked = pushRefusal(
      { at, url, sign, squash: "squash" in squash },
      list,
      declaredPushKinds,
      (entry) => entry.sign !== undefined,
    );
    if ("refusal" in checked) throw new Error(checked.refusal);
    if (!out.some(same)) {
      out.push({
        slot,
        sign,
        ...squash,
        url,
        match: checked.entry.match,
        ...signingKey(checked.entry.sign !== undefined),
      });
    }
  }
  return out;
}

function effectorPlan(
  placed: InstancePlaced[],
  hooks: InstanceHook[],
  secrets: EffectSecret[],
  values: Record<string, string>,
  config: JR2Config,
): EffectorPlan {
  const targets: EffectorTargetConfig[] = [];
  const add = (t: EffectorTargetConfig): void => {
    const same = (x: EffectorTargetConfig) =>
      x.scheme === t.scheme && x.host === t.host && x.port === t.port && x.secrets.join() === t.secrets.join();
    if (!targets.some(same)) targets.push(t);
  };
  const mcp: Record<string, EffectorMcpServer> = {};
  const timeouts: number[] = [];
  for (const { effect } of placed) {
    if (effect.kind === "mcp") {
      // The server's url and secret are the config's (ADR-0079). An Open server, and one the block
      // does not declare as a remote server, are refused before this (`mcpRefusals`).
      const server = remoteServerOf(config, effect.server);
      if (server === undefined) continue;
      const timeoutMs = mcpTimeoutMs(server.timeout) ?? 0;
      mcp[effect.server!] = { url: server.url, ...(server.secret ? { secret: server.secret } : {}), timeoutMs };
      add({ ...originOf(server.url), secrets: server.secret ? [server.secret] : [] });
      timeouts.push(effect.timeoutMs > 0 ? effect.timeoutMs : timeoutMs);
      continue;
    }
    if (effect.kind === "http") timeouts.push(effect.timeoutMs);
    // An Open url or an Open dispatch target has no target, so it allows nothing: `jr2 up` refuses
    // it before this (ADR-0054). A dispatch's target is its origin, its one secret the token
    // (ADR-0071).
    if (effect.target === undefined) continue;
    add({ ...effect.target, secrets: [...effect.secrets].sort() });
  }
  // A Hook's follow-up is one `http` call with no secret, to a host its kind declares (ADR-0068).
  for (const hook of hooks) for (const post of hook.posts) add({ ...post, secrets: [] });
  return {
    placement: "instance",
    secrets,
    values,
    targets,
    mcp,
    // The grace a rollout gives a replica covers the http and mcp Effects alone (ADR-0071): a
    // dispatch is idempotent by construction, so a `wait` a rollout cuts is sent again under its
    // key and its poll resumes, and a wait of hours never stretches the Effector's grace. An mcp
    // Effect with no timeout of its own waits for its server's (ADR-0079).
    longestTimeoutMs: Math.max(0, ...timeouts),
    effects: placed.map((p) => `${p.workflow}/${p.effect.name}`),
    hooks: hooks.map((h) => h.name),
  };
}

/** A Hook the Instance Effector serves (ADR-0068): its `mac` secret's name, when its verifier is
 * `mac`, and the targets of its kind's `posts`. */
type InstanceHook = { name: string; secret?: string; posts: Array<Omit<EffectorTargetConfig, "secrets">> };

/**
 * The Hooks the Instance Effector serves (ADR-0068, ADR-0078): each one with a `mac` verifier, whose
 * secret only that Effector holds, and each one whose kind declares `posts`, whose follow-up it
 * sends. A `token` Hook's secret is a digest in the Orchestrator, and an `ed25519` Hook holds a
 * public key: neither needs the Effector unless its kind posts.
 */
function instanceHooksOf(config: JR2Config): InstanceHook[] {
  const out: InstanceHook[] = [];
  for (const [name, hook] of Object.entries(config.hooks ?? {})) {
    const { kind, credential } = hookParts(hook);
    const secret = "mac" in kind.verify && "secret" in credential ? credential.secret.secret : undefined;
    const posts = (kind.posts ?? []).map((prefix) => {
      const url = new URL(prefix);
      return { scheme: "https" as const, host: url.hostname, port: url.port === "" ? 443 : Number(url.port) };
    });
    if (secret === undefined && posts.length === 0) continue;
    out.push({ name, ...(secret !== undefined ? { secret } : {}), posts });
  }
  return out;
}

/** The Hooks with a `token` verifier, by the name of the secret each names (ADR-0078). */
function tokenHooksOf(config: JR2Config): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [name, hook] of Object.entries(config.hooks ?? {})) {
    const { kind, credential } = hookParts(hook);
    if (!("token" in kind.verify) || !("secret" in credential)) continue;
    const secret = credential.secret.secret;
    out.set(secret, [...(out.get(secret) ?? []), name]);
  }
  return out;
}

/** An Effect the Instance Effector runs: an http one with no Worktree file, a dispatch with a
 * target, or an mcp one (ADR-0068, ADR-0071, ADR-0079). */
type InstancePlaced = { workflow: string; effect: Extract<CarriedEffect, { kind: "http" | "dispatch" | "mcp" }> };

/** The remote server of the `mcp` block that an `mcp` Effect names, or undefined: an Open server,
 * one the block does not declare, or a stdio one (ADR-0079). */
function remoteServerOf(config: JR2Config, name: string | undefined): McpRemoteServer | undefined {
  if (name === undefined || !Object.hasOwn(config.mcp ?? {}, name)) return undefined;
  const server = config.mcp![name]!;
  return isStdioServer(server) ? undefined : server;
}

/** The secrets an Effect names, as the placement reads them: its own, or for an `mcp` Effect its
 * server's, from the config (ADR-0079). */
function effectSecretsOf(config: JR2Config, effect: CarriedEffect): string[] {
  if (effect.kind !== "mcp") return [...(effect.secrets ?? [])];
  const secret = remoteServerOf(config, effect.server)?.secret;
  return secret === undefined ? [] : [secret];
}

/** An MCP server url's origin as the Effector's fence reads it: scheme, host, port. `jr2 up` has
 * checked the url (`mcpUrlRefusals`), so it parses. */
function originOf(url: string): { scheme: "http" | "https"; host: string; port: number } {
  const u = new URL(url);
  const scheme = u.protocol === "http:" ? "http" : "https";
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return { scheme, host, port: u.port ? Number(u.port) : scheme === "http" ? 80 : 443 };
}

/** A Workspace as a human reads it: its workflow and the placement route to it, an inline hop as
 * `invoked inline in state <id>`. */
function workspaceLabel({ workflow, pod }: PlacedWorkspace): string {
  return `Workspace of workflow "${workflow}"${routeText(pod.route)}`;
}

/**
 * The refusal of two Workspaces that share a pod key (ADR-0059). A placement route skips a
 * wrapper's body, so a `workspace()` reached through another `workspace()`'s body — its body, or a
 * `pool()` that is its body — has the outer one's route and its pod key: their Held and Effect
 * secrets could not be kept apart, so `jr2 up` stops on the Machine, with or without a secret. Under
 * a key of a plain Machine's `actors` the inner one has a route of its own.
 */
function sharedPodKey(pod: string, label: string): Error {
  return new Error(
    `jr2: two Workspaces share the pod key ${pod} (${label}): one is reached through the other's body — ` +
      "workspace(workspace(...)) or workspace(pool(workspace(...))) — and a wrapper's body adds no hop to a " +
      "placement route, so jr2 up cannot keep their secrets apart. Compose the inner workspace() under a key " +
      "of a plain Machine's actors (actors: { <name>: workspace(...) }) and make that Machine the outer " +
      "workspace()'s body (ADR-0059)",
  );
}

/**
 * Each Harness pod and the Held secrets it gets: a Workspace's `secrets` plus its Agents' providers'
 * claims, the Instance Harness's `"none"` Agents' claims. A `workspace()` that lists a name the list
 * does not hold is refused with the line to add. Two pods of one key are refused
 * ({@link sharedPodKey}). With `egress` false, each pod's Egress list is empty and its refusals do
 * not run: the door's walk, which has no `.env` (`refuseEffectSecrets`).
 */
function heldPodsOf(
  config: JR2Config,
  walk: PlacementWalk,
  listed: ReadonlySet<string>,
  egress: boolean,
): { pods: HeldPodPlan[]; redundant: Array<{ label: string; name: string }> } {
  const order = (config.secrets ?? []).map((s) => s.name);
  const ordered = (names: Iterable<string>): string[] => {
    const set = new Set(names);
    return [...order.filter((n) => set.has(n)), ...(set.has(PROVIDER_KEY_NAME) ? [PROVIDER_KEY_NAME] : [])];
  };
  const pods: HeldPodPlan[] = [];
  const redundant: Array<{ label: string; name: string }> = [];
  const ranges = fenceRangesOf(config.fence);
  // Parsed here, host-side, and not at the config load: in-cluster an entry that reads `.env` is
  // empty (ADR-0084). The door (`egress` false) does not parse it.
  const instanceList = egress ? parseEgressList(INSTANCE_EGRESS_AT, config.egress ?? [], ranges) : [];
  // The secret of each remote MCP server that the pod's Agents name (ADR-0079), with the servers:
  // the Agent claims it by naming the server, as it claims a model key by naming a model. A name
  // the `mcp` block does not declare is refused by the walk's own check (`mcpRefusals`), not here.
  const serverClaims = (servers: Iterable<string>): Record<string, string[]> => {
    const out: Record<string, string[]> = {};
    for (const server of new Set(servers)) {
      const declared = config.mcp?.[server];
      const secret = declared && !isStdioServer(declared) ? declared.secret : undefined;
      if (secret === undefined) continue;
      out[secret] = [...(out[secret] ?? []), server].sort();
    }
    return out;
  };
  for (const ws of walk.workspaces) {
    const label = workspaceLabel(ws);
    for (const name of ws.pod.secrets) {
      if (listed.has(name)) continue;
      throw new Error(
        `workflow "${ws.workflow}": a workspace() lists secrets: ["${name}"], which the \`secrets\` list does not ` +
          `hold — add it: secrets: [{ name: "${name}", value: process.env.${envish(name)}, hosts: ["<host>"] }] (ADR-0059)`,
      );
    }
    const byProvider = providerClaims(config, ws.pod.models);
    for (const name of ws.pod.secrets) if (byProvider.includes(name)) redundant.push({ label, name });
    const byServer = serverClaims((ws.pod.mcp ?? []).map((m) => m.entry.server));
    const names = ordered([...ws.pod.secrets, ...byProvider, ...Object.keys(byServer)]);
    const plan: HeldPodPlan = {
      pod: workspaceHeldPod({ workflow: ws.workflow, route: ws.pod.route }),
      label,
      names,
      byProvider: ordered(byProvider),
      ...(Object.keys(byServer).length ? { byServer } : {}),
      egress: egress ? workspaceEgressOf(config, ws, label, names, instanceList, ranges) : NO_EGRESS,
    };
    if (pods.some((p) => p.pod === plan.pod)) throw sharedPodKey(plan.pod, label);
    pods.push(plan);
  }
  if (walk.instanceHarness) {
    const byProvider = ordered(providerClaims(config, walk.instanceHarness.models));
    const byServer = serverClaims(walk.instanceHarness.servers ?? []);
    const names = ordered([...byProvider, ...Object.keys(byServer)]);
    const label = "the Instance Harness";
    // No entry of the author's (ADR-0084): only the hosts it must reach with no secret, each
    // narrowed from the Instance's entry that permits it.
    const required = egress
      ? requiredHostsOf(config, walk.instanceHarness.models, walk.instanceHarness.servers ?? [], names)
      : [];
    const refusal = missingEntry(
      label,
      required,
      instanceList,
      "the Instance's egress (jr2.config.ts)",
      ranges,
      boundHostsOf(config, names),
    );
    if (refusal) throw new Error(refusal);
    const list: EgressItem[] = required.map((r) => {
      const entry = instanceList.find((i) => permits(i, r.host, r.port))!;
      const exact = entry.match === "name" || entry.match === "address";
      const match = isIP(r.host) === 0 ? ("name" as const) : ("address" as const);
      return { at: entry.at, host: r.host, match, ports: [r.port], intercept: exact && entry.intercept };
    });
    pods.push({
      pod: INSTANCE_HARNESS_HELD_POD,
      label,
      names,
      byProvider,
      ...(Object.keys(byServer).length ? { byServer } : {}),
      egress: { list, effector: [], repos: [] },
    });
  }
  return { pods, redundant };
}

/**
 * A Workspace's Egress list before its Held secrets are resolved (ADR-0084), or the refusal of a
 * host that it must reach with no secret and that the list does not permit. Its own `egress`
 * replaces the Instance's whole; it is checked here against the Instance's `fence`.
 */
function workspaceEgressOf(
  config: JR2Config,
  ws: PlacedWorkspace,
  label: string,
  names: readonly string[],
  instanceList: readonly EgressItem[],
  ranges: ReturnType<typeof fenceRangesOf>,
): PodEgress {
  const own = ws.pod.egress;
  const list =
    own === undefined
      ? [...instanceList]
      : parseEgressList(`workflow "${ws.workflow}": workspace() egress`, own, ranges);
  const required = requiredHostsOf(
    config,
    ws.pod.models,
    (ws.pod.mcp ?? []).map((m) => m.entry.server),
    names,
  );
  const effector: HostPort[] = [];
  const add = (into: HostPort[], h: HostPort) => {
    if (!into.some((x) => x.host === h.host && x.port === h.port)) into.push(h);
  };
  const slots = Object.keys(ws.pod.bindings);
  for (const effect of ws.pod.effects) {
    if (effect.kind === "http" && effect.target !== undefined) {
      const target = { host: effect.target.host, port: effect.target.port };
      // A target whose Effect names a secret in a header or its auth is a bound host of the Sandbox
      // Effector: the Custodian holds that secret. A secret in the url's path stays in the Effector
      // (ADR-0068), so a target with no other secret is a host jr2 uses with none, and needs an entry.
      const inUrl = effect.urlSecrets ?? [];
      if (effect.secrets.some((s) => !inUrl.includes(s))) add(effector, target);
      else {
        const what = inUrl.length ? "a secret in its url alone" : "no secret";
        required.push({ ...target, what: `the http Effect "${effect.name}" (${what})` });
      }
    }
    if (effect.kind === "push") {
      const slot = effect.slot ?? (slots.length === 1 ? slots[0] : undefined);
      const url = slot === undefined ? undefined : ws.pod.bindings[slot];
      const https = url !== undefined && /^https:\/\//i.test(url) ? httpHostOf(url) : undefined;
      if (https) add(effector, https);
    }
  }
  const refusal = missingEntry(
    label,
    required,
    list,
    own === undefined
      ? "the Instance's egress (jr2.config.ts)"
      : "its workspace()'s egress, which replaces the Instance's,",
    ranges,
    boundHostsOf(config, names),
  );
  if (refusal) throw new Error(refusal);
  // Each SSH Repo it binds, on the port of its url (22 by default), with no entry: the push of its
  // Sandbox Effector over SSH is a Tunneled host, and the push key stays in the Effector (ADR-0068,
  // ADR-0084). A slot the run or a `customize()` binds has no url here.
  const repos: HostPort[] = [];
  for (const url of Object.values(ws.pod.bindings)) {
    const ssh = url === undefined ? undefined : sshHostOf(url);
    if (ssh) add(repos, ssh);
  }
  return { list, effector, repos };
}

/** The hosts that the `hosts` of each Held secret in `names` states, for the text of a refusal. An
 * entry that does not parse is left out: the rules of the list refuse it (`heldSecretsOf`). */
function boundHostsOf(config: JR2Config, names: readonly string[]): HostPort[] {
  const out: HostPort[] = [];
  for (const e of config.secrets ?? []) {
    if (!names.includes(e.name)) continue;
    for (const entry of e.hosts ?? []) {
      try {
        out.push(parseTarget(`${e.name}.hosts`, entry));
      } catch {
        // Refused later, by its own rule.
      }
    }
  }
  return out;
}

/**
 * The hosts that jr2 itself reaches from a pod with no secret (ADR-0084): the custom provider's
 * endpoint when it has no `apiKey`, a `harness.catalog` endpoint when the pod holds no key of that
 * provider, for a provider that an Agent there names; and the url of each remote MCP server with no
 * `secret` that an Agent there names. Each needs an entry.
 */
function requiredHostsOf(
  config: JR2Config,
  models: readonly string[],
  servers: readonly string[],
  names: readonly string[],
): RequiredHost[] {
  const out: RequiredHost[] = [];
  const providers = new Set(models.map((m) => m.split("/")[0] ?? ""));
  const custom = config.harness?.provider;
  if (custom && providers.has(custom.id) && !custom.apiKey) {
    const h = httpHostOf(custom.baseUrl);
    if (h) out.push({ ...h, what: `the "${custom.id}/…" models (harness.provider.baseUrl, with no apiKey)` });
  }
  for (const [id, reach] of Object.entries(config.harness?.catalog ?? {})) {
    if (!providers.has(id) || names.some((n) => MODEL_KEYS[n]?.providers.includes(id))) continue;
    const h = httpHostOf(reach.baseUrl);
    if (h) out.push({ ...h, what: `the "${id}/…" models (harness.catalog.${id}.baseUrl, with no key held)` });
  }
  for (const server of [...new Set(servers)].sort()) {
    const declared = config.mcp?.[server];
    if (declared === undefined || isStdioServer(declared) || declared.secret !== undefined) continue;
    const h = httpHostOf(declared.url);
    if (h) out.push({ ...h, what: `the MCP server "${server}" (mcp.${server}.url, with no secret)` });
  }
  return out;
}

/** The warnings of each `"*"` and `*.` entry (ADR-0084): the Instance's list, then each
 * `workspace()`'s own. */
function egressWarningsOf(pods: readonly HeldPodPlan[], config: JR2Config): string[] {
  const out = egressWarnings(parseEgressList(INSTANCE_EGRESS_AT, config.egress ?? [], fenceRangesOf(config.fence)));
  for (const p of pods) {
    const own = p.egress.list.filter((i) => !i.at.startsWith(`${INSTANCE_EGRESS_AT}[`));
    for (const w of egressWarnings(own)) if (!out.includes(w)) out.push(w);
  }
  return out;
}

/** The list by name, refused when a name is listed twice; which Effects name which secret, refused
 * when an Effect names one the list does not hold. */
function namesOf(config: JR2Config, walk: PlacementWalk) {
  const entries = (config.secrets ?? []).map((entry, i) => ({ at: `secrets[${i}]`, ...entry }));
  const byName = new Map<string, (typeof entries)[number]>();
  for (const e of entries) {
    if (byName.has(e.name)) {
      throw new Error(`${e.at}.name ${e.name} is listed twice — one name, one secret (ADR-0068)`);
    }
    byName.set(e.name, e);
  }
  // Every Effect that names a secret names it, whatever its kind: an `http` one and a `dispatch`'s
  // token in the Instance Effector, a file-body `http` and a credentialed `command` in their
  // Workspace's Sandbox Effector. A dispatch with no target is placed "orchestrator" and names none
  // (ADR-0071).
  const namedBy = new Map<string, Array<{ label: string; where: string }>>();
  const instancePlaced = walk.effects.filter(
    (p): p is InstancePlaced =>
      (p.effect.kind === "http" || p.effect.kind === "dispatch" || p.effect.kind === "mcp") &&
      p.effect.placement === "instance",
  );
  // Keyed by the Effect's placement route and slot name, as workspacePodsOf keys a pod's Effects:
  // two slots of one name in one workflow — one in a workspace(), one outside it — are two Effects,
  // and so is one Machine's slot reached by two routes (ADR-0068).
  const keyOf = (workflow: string, effect: CarriedEffect) => JSON.stringify([workflow, effect.route, effect.name]);
  const sandboxOf = new Map<string, string>();
  for (const ws of walk.workspaces) {
    for (const e of ws.pod.effects)
      sandboxOf.set(keyOf(ws.workflow, e), `the Sandbox Effector of ${workspaceLabel(ws)}`);
  }
  // A Worktree file body needs a Worktree (ADR-0068): one no workspace() invokes has none to read.
  for (const { workflow, effect } of walk.effects) {
    if (effect.kind !== "http" || !effect.file || sandboxOf.has(keyOf(workflow, effect))) continue;
    throw new Error(
      `workflow "${workflow}": the http Effect "${effect.name}" sends a Worktree file as its body, and no ` +
        "workspace() invokes it — outside a Workspace there is no Worktree to read; invoke it from a " +
        "workspace()'s body, or send a json or text body (ADR-0068)",
    );
  }
  // A Hook with a `mac` verifier names its secret as an Effect names one, and it is placed in the
  // Instance Effector alone (ADR-0068).
  const hooks = instanceHooksOf(config);
  const tokenHooks = tokenHooksOf(config);
  for (const [secret, names] of tokenHooks) {
    if (byName.has(secret)) continue;
    throw new Error(
      `hooks.${names[0]} names secret("${secret}"), which the \`secrets\` list does not hold — add it: ` +
        `secrets: [{ name: "${secret}", value: process.env.${envish(secret)} }] (ADR-0078)`,
    );
  }
  for (const hook of hooks) {
    if (hook.secret === undefined) continue;
    if (!byName.has(hook.secret)) {
      throw new Error(
        `hooks.${hook.name} names secret("${hook.secret}"), which the \`secrets\` list does not hold — add it: ` +
          `secrets: [{ name: "${hook.secret}", value: process.env.${envish(hook.secret)} }] (ADR-0068)`,
      );
    }
    namedBy.set(hook.secret, [
      ...(namedBy.get(hook.secret) ?? []),
      { label: `hook ${hook.name}`, where: "the Instance Effector" },
    ]);
  }
  for (const { workflow, effect } of walk.effects) {
    const label = `${workflow}/${effect.name}`;
    const where =
      effect.placement === "instance"
        ? "the Instance Effector"
        : (sandboxOf.get(keyOf(workflow, effect)) ?? "the Sandbox Effector of the Workspace that invokes it");
    for (const name of effectSecretsOf(config, effect)) {
      if (!byName.has(name)) {
        // An mcp Effect never writes secret(): the server it calls, in the `mcp` block, names it.
        const names =
          effect.kind === "mcp"
            ? `calls the MCP server "${effect.server}", whose secret "${name}"`
            : `names secret("${name}"), which`;
        throw new Error(
          `workflow "${workflow}": the ${effect.kind} Effect "${effect.name}" ${names} the ` +
            `\`secrets\` list does not hold — add it: secrets: [{ name: "${name}", value: process.env.${envish(name)} }] (ADR-0068)`,
        );
      }
      namedBy.set(name, [...(namedBy.get(name) ?? []), { label, where }]);
    }
  }
  return { entries, namedBy, instancePlaced, hooks, tokenHooks };
}

/** An Effect secret shorter than 8 characters is refused, and the refusal says why. */
/**
 * The length of a value a Kubernetes Secret holds (its `data`, base64), measured as the Effector
 * measures the file it mounts: in bytes, with one trailing "\n" and then one "\r" taken off. Only the
 * length leaves; `jr2 up` keeps no value of the user's Secret (ADR-0068).
 */
export function storedValueLength(base64: string): number {
  return storedBytes(base64).length;
}

/**
 * The sha-256, in hex, of a value a Kubernetes Secret holds, trimmed as `storedValueLength` trims
 * it: what `jr2-hook-digests` holds for a `token` Hook whose secret is a key of the user's Secret
 * (ADR-0078). Only the digest leaves.
 */
export function storedValueSha256(base64: string): string {
  return createHash("sha256").update(storedBytes(base64)).digest("hex");
}

function storedBytes(base64: string): Buffer {
  let bytes = Buffer.from(base64, "base64");
  if (bytes.at(-1) === 0x0a) bytes = bytes.subarray(0, -1);
  if (bytes.at(-1) === 0x0d) bytes = bytes.subarray(0, -1);
  return bytes;
}

function shortRefusal(e: { at: string; name: string }, length: number): void {
  if (length >= EFFECT_SECRET_MIN_LENGTH) return;
  throw new Error(
    `${e.at} (${e.name}) is an Effect secret shorter than ${EFFECT_SECRET_MIN_LENGTH} characters — the ` +
      "Effector replaces every match of a secret in what it returns, and a value this short would match " +
      "ordinary text. Use the whole credential; the value itself is not shown (ADR-0068)",
  );
}

/** A name as the env var a `.env` line would most likely hold it under — for the fix line only. */
function envish(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
}
