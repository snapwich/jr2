// The Instance check (ADR-0050): the typecheck and the Machine walk, which `jr2 up` and `jr2 check`
// both run through this one function, so the two commands cannot give different answers. It reads
// the Instance folder alone: no kube context, no cluster, no docker, no install. Each refusal is an
// `activity` line that starts with `refusing:`, and the function then returns `undefined`. A module
// that throws when it loads (a refusal of `createMachine`, `defineEvent` or `workspace()`) throws
// out of `loadWorkflows`, and the CLI's dispatch prints it as one `error:` line, for each command.
//
// The order is the order of `jr2 up`: the compiler first, because a wrong name is a type error since
// ADR-0049; then the walk, which holds the refusals that the compiler cannot make (an Open part, a
// Chart file, a dispatch, an Effect secret, a Size). The Assembly is not staged here: staging installs
// the Instance's production dependencies from its lockfile, and its refusals are about that install,
// so they stay with `jr2 up`.

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  CHART_FILE,
  chartFileRefusals,
  CUSTOM_PROVIDER_APIS,
  dispatchRefusals,
  doorRefusals,
  gateLookWarnings,
  gateScopeChecks,
  guestHarnessRefusals,
  guestHarnessSpecOf,
  type GuestHarnessSpec,
  scheduleRefusals,
  standingPoolLines,
  standingPoolRefusals,
  loadCharts,
  loadWorkflows,
  machineBodies,
  mcpRefusals,
  mcpUrlRefusals,
  nodeClassRefusals,
  functionRefusals,
  functionViews,
  openPartRefusals,
  partsOf,
  placementWalkOf,
  withTitles,
  refuseEffectSecrets,
  resolveSize,
  seatLine,
  serializeMachine,
  splitSize,
  targetText,
  type JR2Config,
  type PlacementWalk,
  type ResolvedSize,
  type CarriedEffect,
  type CarriedSize,
} from "@jr2/orchestrator/internal";
import { convergedConfigRefusals } from "./converged.ts";
import { readManifests, type InstanceManifests } from "./instance-manifests.ts";
import { activity, type Io } from "../output.ts";
import { functionLines, readyScriptPodsLine } from "./function-lines.ts";
import { dialedNamesOf, shortServiceNameWarnings } from "./service-names.ts";
import { tscTypecheck } from "./typecheck.ts";

/** What the walk found, for the layers of `jr2 up` that come after it. */
export type CheckedInstance = {
  /** The registered Workflows, loaded as the Orchestrator loads them. */
  workflows: Awaited<ReturnType<typeof loadWorkflows>>;
  /** The parts that the registered Machines carry. */
  carried: ReturnType<typeof partsOf>;
  /** The placement walk: what names each secret, and where each Custodian goes. */
  placementWalk: PlacementWalk;
  /** The Size of each `workspace()`, resolved and split as the provision does it. */
  sizes: Array<{ workflow: string; size: ResolvedSize; carried: CarriedSize }>;
  /** Each `workspace()` with Docker access (ADR-0085), in walk order: its Workflow and the `customize()` route to its
   * Machine. */
  docker: Array<{
    workflow: string;
    path: readonly string[] | undefined;
    /** True when the `workspace()` has a User Container (ADR-0005): `jr2 up` warns of it. */
    userContainer?: true;
  }>;
  /** The Chart files under `workflows/`, as `<wrapper>/<name>`. */
  chartFiles: string[];
  /** Each Agent with a guest harness (ADR-0086), in walk order, once for each Workflow, slot and route:
   * `jr2 up` names each one, preflights its models and writes `guestModel` into `proxy`'s facts. Its
   * model is bound and its Workspace is not `"none"`: the walk refused each other one. */
  guests: CheckedGuest[];
  /** The Instance manifests (ADR-0019), read and not yet asked of a cluster. */
  manifests: InstanceManifests;
};

/** One Agent with a guest harness, as the check found it. */
export type CheckedGuest = {
  workflow: string;
  slot: string;
  path: readonly string[] | undefined;
  model: string;
  guestHarness: GuestHarnessSpec;
};

/**
 * Run the typecheck and the Machine walk of the Instance at `root`, and read its Instance manifests for `namespace`.
 * Returns what they found, or `undefined` after a `refusing:` line. A module that fails to load throws.
 */
export async function checkInstance(
  io: Io,
  root: string,
  config: JR2Config,
  namespace: string,
): Promise<CheckedInstance | undefined> {
  // --- typecheck (ADR-0050): the compiler agrees the folder is coherent, before anything is spent -
  // A REFUSAL, not a warning. `jr2 up` runs it before the namespace apply and before the builds:
  // the names a Machine carries (an Agent slot, a composed Machine, a Repo Slot, a `customize()` of
  // any of them) are typed since ADR-0049/0051, so the answer here is the same answer the author's
  // editor gives — and a converge that shipped a Machine the compiler rejects would surface it as
  // an invoke-time failure mid-run, minutes and three image builds later.
  activity(io, "typecheck: tsc --noEmit (the instance's own compiler)");
  const checked = await (io.typecheck ?? tscTypecheck)(root);
  if (!checked.ok) {
    activity(io, "refusing: this instance does not typecheck — nothing was built and nothing was applied");
    for (const line of checked.output.split("\n")) activity(io, `  ${line}`);
    return undefined;
  }
  // A custom provider's wire protocol, from the Harness's own list (`CUSTOM_PROVIDER_APIS`): the
  // Harness refuses any other at boot, and a check pod would only crash on it (ADR-0018).
  const api = config.harness?.provider?.api;
  if (api !== undefined && !CUSTOM_PROVIDER_APIS.includes(api)) {
    activity(
      io,
      `refusing: harness.provider.api is "${api}" — the Harness speaks: ${CUSTOM_PROVIDER_APIS.join(", ")} (ADR-0018)`,
    );
    return undefined;
  }

  // --- the Machine walk (ADR-0049, ADR-0051) -----------------------------------------------------
  // A Machine carries its parts, so the check LOADS the instance's registered Workflows — the
  // same discovery and module contract the Orchestrator boots with — and walks them. The walk
  // returns what `jr2 up` uses after the check: the Agent definitions whose models are preflighted
  // (ADR-0018), any `workspace: "none"`, for which `jr2 up` converges the Instance Harness
  // (ADR-0031), as it does for the model of `titles`, every `file:` docker context a `workspace()` names, which `jr2 up` builds
  // (ADR-0037), every bound Repo, whose ssh key `jr2 up` asks for and whose resource the
  // Orchestrator creates at boot (ADR-0051), and whether any Machine composes a Sandbox at all —
  // the data-plane switch. The walk comes right after the gate, and `jr2 up` runs the check before
  // ownership, because the walk holds REFUSALS the compiler cannot make: a part left Open on a
  // registered Machine — a Repo Slot with no url, an Agent with no model (ADR-0054) — and a zod
  // `input` on a Machine that `jr2Setup` did not make, which no door reads (ADR-0033). Nothing
  // about Agents is published, because the definition rides each Turn.
  const workflows = await loadWorkflows(root);
  const carried = withTitles(partsOf(workflows.map((w) => w.machine)), config);
  const { agents } = carried;
  // The Machine is named by where it sits under the registered root — the slot chain a
  // `customize()` walks — and the fix line nests the same way, so it pastes into
  // `workflows/<name>.ts` with the imported Machine and the url filled in.
  // Every Open part is refused in ONE listing, in walk order within each kind: a composer fixing a
  // packaged Machine fixes all of them in the same edit, and a converge that refused the Repo Slot,
  // then the Agent one run later, would cost them two rounds to learn one thing. The listing is the
  // door's own (ADR-0069): the Orchestrator refuses a publish with the same lines, so the host walk
  // and the door's walk cannot drift.
  // A zod `input` that no door reads (ADR-0033) is in the same listing, first: the door refuses it
  // with the same line.
  // A standing Pool that is not the top Machine of its Workflow (ADR-0017) is in the listing too.
  // A `workspace()` whose Node class the config does not map (ADR-0052) is in the listing too.
  // A Schedule whose `maxLate` is not shorter than `runs.retain` (ADR-0017) is in the listing too.
  // A Script with no Workspace or no Repo Slot where it needs one, and a function that no address leads to (ADR-0090),
  // are in the listing too.
  // An Agent's `mcp` list against the config's `mcp` block (ADR-0079) is in the same listing: a
  // server name the block does not declare is refused as an Open part is, with its customize() line,
  // and the door refuses the same lines. The urls are the host's alone (`.env`).
  // An Agent's guest harness (ADR-0086) is in the listing too: on a "none" Agent, or with a model
  // that is not on Anthropic Messages (`GUEST_CATALOG`, pi's catalog at the Harness's pin), or a
  // model of `extraModels` on another provider. The door refuses the same lines; the model that
  // `"cheaper"` gives is the provider preflight's (`jr2 up`) and the Harness's to find.
  const open = [
    ...doorRefusals(workflows),
    ...standingPoolRefusals(workflows),
    ...openPartRefusals(workflows),
    ...functionRefusals(workflows),
    ...nodeClassRefusals(workflows, config),
    ...scheduleRefusals(workflows, config),
    ...mcpRefusals(workflows, config),
    ...mcpUrlRefusals(config),
    ...guestHarnessRefusals(workflows, config),
  ];
  if (open.length) {
    for (const line of open) activity(io, `refusing: ${line}`);
    return undefined;
  }
  // Each Chart file is admitted HERE by the door's own check (ADR-0070), so a Chart file the
  // Orchestrator would refuse is refused at the same command as `tsc`'s errors, before any
  // cluster work, with the lines the publish would answer.
  const charts = await loadCharts(root, workflows, (line) => activity(io, `warning: ${line}`));
  const chartRefusals = chartFileRefusals(charts, workflows);
  if (chartRefusals.length) {
    for (const line of chartRefusals) activity(io, `refusing: ${line}`);
    return undefined;
  }
  // Each `answer` item that names single Gates (ADR-0078) names Gates that the Workflow's Machines or
  // its Chart files have: the door's own check, so a typo fails here and not at the first answer. A
  // name that only a runtime Chart can have is a warning, because the host cannot see those Charts.
  const gateScopes = gateScopeChecks(workflows, config, charts);
  for (const line of gateScopes.warnings) activity(io, `warning: ${line}`);
  if (gateScopes.errors.length) {
    for (const line of gateScopes.errors) activity(io, `refusing: ${line}`);
    return undefined;
  }
  // What each same-Instance dispatch names resolves in this Assembly, and its slot schema matches
  // the callee's door (ADR-0071): the door's own check, so the publish would refuse the same lines.
  // The host cannot see the Orchestrator's volume, so a named Chart that is no Chart file here is a
  // warning, which the door decides.
  const dispatched = dispatchRefusals(workflows, charts);
  for (const line of dispatched.warnings) activity(io, `warning: ${line}`);
  if (dispatched.errors.length) {
    for (const line of dispatched.errors) activity(io, `refusing: ${line}`);
    return undefined;
  }
  // A hooked Gate that a lost delivery can stop (ADR-0011, ADR-0054): no look and no `after` on its
  // state, or a look that a package left Open and nobody bound. A warning, never a refusal: a person
  // can still answer the Gate with `jr2 send`.
  for (const line of gateLookWarnings(workflows)) activity(io, `warning: ${line}`);
  // Each standing Pool (ADR-0017): the chain from each Hook that reaches it to its callee, and a
  // warning when two of them dispatch to one Workflow, whose caps then add.
  const standing = standingPoolLines(workflows, config.hooks);
  for (const chain of standing.chains) activity(io, `standing: ${chain}`);
  for (const line of standing.warnings) activity(io, `warning: ${line}`);
  // What each registered Machine runs outside itself (ADR-0067, ADR-0068): every Effect slot, with
  // the plain data it carries — a command's argv and its timeout; an http
  // Effect's method, its fixed target and the secrets it names — read, never run.
  for (const w of workflows) {
    const effects = partsOf([w.machine]).effects;
    if (!effects.length) continue;
    activity(io, `effects: workflow "${w.name}" — what it runs outside itself (ADR-0067)`);
    for (const e of effects) {
      const where = e.path?.length ? ` (on ${e.path.map((k) => `"${k}"`).join(" → ")})` : "";
      if (e.kind === "http") {
        const names = e.secrets.length ? `, secrets ${e.secrets.map((n) => `"${n}"`).join(", ")}` : "";
        // Its body decides where it runs (ADR-0067, ADR-0068): a Worktree file needs the Effector of its Workspace's
        // Custodian.
        const where2 = e.file ? "in the Workspace's Effector, a Worktree file as its body" : "in the Instance Effector";
        activity(
          io,
          `  ${e.name}${where}: http ${e.method} ${e.target ? targetText({ target: e.target }) : "<open>"} — ${e.timeoutMs / 1000}s, ` +
            `${where2}${names}${e.idempotent ? ", idempotent" : ""}`,
        );
        continue;
      }
      if (e.kind === "dispatch") {
        // Where it runs is read from the target (ADR-0071): none is this Orchestrator, in-process.
        const to = e.target ? targetText({ target: e.target }) : e.open ? "<open>" : "this Orchestrator";
        const names = e.secrets.length ? `, token ${e.secrets.map((n) => `"${n}"`).join(", ")}` : "";
        const where2 = e.placement === "instance" ? "in the Instance Effector" : "in the Orchestrator's own process";
        activity(
          io,
          `  ${e.name}${where}: dispatch ${e.workflow}${e.wait ? " wait" : ""} → ${to} — ${e.timeoutMs / 1000}s, ` +
            `${where2}${names}`,
        );
        continue;
      }
      if (e.kind === "mcp") {
        // The server's url and secret are the config's (ADR-0079): the line names the server, and
        // its timeout is the server's unless the Effect sets one.
        const asks =
          e.op === "call" ? `call ${e.server ?? "<open>"}/${e.tool ?? "<open>"}` : `${e.op} ${e.server ?? "<open>"}`;
        const timeout = e.timeoutMs > 0 ? `${e.timeoutMs / 1000}s` : "the server's timeout";
        activity(
          io,
          `  ${e.name}${where}: mcp ${asks} — ${timeout}, in the Instance Effector${e.idempotent ? ", idempotent" : ""}`,
        );
        continue;
      }
      if (e.kind === "push") {
        const opts = (["pin", "sign", "squash", "force"] as const).filter((k) => e[k]);
        const slot = e.slot !== undefined ? `, in Repo Slot "${e.slot}"` : "";
        activity(
          io,
          `  ${e.name}${where}: push${opts.length ? ` (${opts.join(", ")})` : ""} — ${e.timeoutMs / 1000}s, ` +
            `in the Workspace's Effector${slot}`,
        );
        continue;
      }
      // Below, with the Workspace of a Script and the calls of a Query.
      if (e.kind === "script" || e.kind === "query") continue;
      if (e.cut) {
        // A cut is a kit program: its argv is the kit's business, and its one choice is `expect`. The Harness runs its
        // git in the Sandbox, through the guest agent (ADR-0075).
        const expect = e.cut.expect ? ` (expect ${e.cut.expect})` : "";
        activity(io, `  ${e.name}${where}: worktree${expect} — ${e.timeoutMs / 1000}s, in the Sandbox`);
        continue;
      }
      const names = e.secrets?.length ? `, secrets ${e.secrets.map((n) => `"${n}"`).join(", ")}` : "";
      const seat = e.placement === "sandbox" ? commandPodText(e) : "the Sandbox";
      activity(
        io,
        `  ${e.name}${where}: ${e.kind} ${JSON.stringify(e.argv)} — ${e.timeoutMs / 1000}s, in ${seat}${names}`,
      );
    }
    for (const line of functionLines(functionViews([w], config))) activity(io, `  ${line}`);
  }
  const ready = readyScriptPodsLine(workflows, config);
  if (ready !== undefined) activity(io, ready);
  // A short name of a cluster Service in what an Effector dials (ADR-0068, ADR-0071, ADR-0079): the
  // dial guard looks a name up with no search list (ADR-0084), so the call gets no answer. A warning,
  // never a refusal: the cluster's DNS can serve the name as it is.
  for (const line of shortServiceNameWarnings(dialedNamesOf(workflows, config))) activity(io, `warning: ${line}`);
  // Each state that can fail the run (ADR-0073): every state that invokes a `fail()` slot, in the
  // registered Machine and in each Machine it composes, read, never run — so an author sees which
  // ends of a Workflow are `failed` and not `done` before a run.
  for (const w of workflows) {
    const failures = partsOf([w.machine]).failures;
    if (!failures.length) continue;
    activity(io, `failures: workflow "${w.name}" — the states that fail the run (ADR-0073)`);
    for (const f of failures) {
      const where = f.path?.length ? ` (on ${f.path.map((k) => `"${k}"`).join(" → ")})` : "";
      activity(io, `  ${f.state}${where}: invokes ${f.slot}`);
    }
  }
  // An Effect that names a secret the `secrets` list does not hold, and a literal Effect secret too
  // short to scrub (ADR-0068), are refused HERE, off the walk and the config alone — before anything is
  // built or applied (ADR-0050, ADR-0068). `jr2 up` places a secret read from the user's Secret
  // after the check, once it reaches the cluster.
  // What names each secret, read off the walk (ADR-0059, ADR-0068): every Effect, every Workspace's
  // pod — its `workspace()`'s `secrets` and the models of the Agents whose Turns run there — and the
  // models of the `"none"` Agents the Instance Harness hosts, and the model of `titles` (ADR-0031).
  // An Open body that allows "none" needs the Instance Harness, holding a key for each model it
  // allows (ADR-0070), as a "none" Agent does. The door's walk says both, so `jr2 up` and the
  // publish door place the same set.
  const placementWalk = placementWalkOf(workflows, config);
  refuseEffectSecrets(config, placementWalk);
  // The refusals of the converged facts that read no cluster (an Egress entry, the host of a Held secret or of a bound
  // Repo, a Workspace's id, a command's secret, ADR-0053, ADR-0068, ADR-0084): here, so that a refused converge builds
  // and applies nothing.
  const factRefusals = convergedConfigRefusals(config, placementWalk);
  if (factRefusals.length) {
    for (const line of factRefusals) activity(io, `refusing: ${line}`);
    return undefined;
  }
  // Who may send what, per state (ADR-0015): the audience rule's answer for each registered
  // Machine and every Machine it composes, as its doc carries it — so an author reads who holds a
  // pick before a run finds out. Then what the build found legal and suspect: a warning, never a
  // refusal (the refusals threw when the Machine loaded).
  for (const w of workflows) {
    const bodies = machineBodies(serializeMachine(w.name, w.machine));
    const seats = bodies.flatMap((body) => body.seats.map(seatLine));
    if (seats.length) {
      activity(io, `seats: workflow "${w.name}" — who may send what, per state (ADR-0015)`);
      for (const line of seats) activity(io, `  ${line}`);
    }
    for (const body of bodies) {
      for (const warning of body.warnings) activity(io, `warning: workflow "${w.name}": ${warning}  (ADR-0015)`);
    }
  }
  // The Size (ADR-0060): every `workspace()` a registered Machine composes, resolved down its chain
  // (the Machine's, then `sandbox.resources`, then the kit's) and split inside the pod, exactly as
  // the provision will. A split that leaves the `sandbox` container below its floor is refused HERE, naming the
  // Machine and the number to change, rather than at the first provision of a run. The check
  // returns the resolved Sizes, and `jr2 up` uses them for its Sandbox-node warning.
  const sizes: CheckedInstance["sizes"] = [];
  const docker: CheckedInstance["docker"] = [];
  for (const w of workflows) {
    for (const carried of partsOf([w.machine]).sizes) {
      const { path, resources, user, userContainer, dockerResources } = carried;
      if (carried.docker) {
        docker.push({ workflow: w.name, path, ...(userContainer ? { userContainer } : {}) });
        activity(io, `docker: workflow "${w.name}"${onMachine(path)}: Docker access (ADR-0085)`);
      }
      try {
        const size = resolveSize(resources, config.sandbox?.resources);
        splitSize(size, user, dockerResources);
        sizes.push({ workflow: w.name, size, carried });
      } catch (e) {
        const where = onMachine(path);
        const fix =
          path === undefined
            ? ""
            : `; a composer retunes it where the Machine is registered: export const machine = ${sizeLine(path)}`;
        activity(io, `refusing: workflow "${w.name}"${where}: ${(e as Error).message}${fix}`);
        return undefined;
      }
    }
  }
  const agentNames = [...new Set(agents.map((a) => a.name))].join(", ") || "(none)";
  activity(io, `agents: ${agentNames} (carried by ${workflows.length} workflow machine(s))`);
  // Each Chart wrapper (ADR-0070): what its Open body lends a Chart, how many models a Chart's own
  // Agents may name (`jr2 up` places a key for each), and the Chart files the Assembly carries for
  // it. The walk reads the Open body's declaration, so the keys and the Instance Harness a Chart
  // could need are placed before any run.
  const chartFiles = await chartFilesIn(root);
  for (const w of workflows) {
    const bodies = partsOf([w.machine]).openBodies.filter((b) => b.path !== undefined && b.path.length === 0);
    if (!bodies.length) continue;
    const lends = [
      ...new Set(
        bodies.flatMap(({ declaration: { lends } }) => [
          ...(lends.agents ?? []),
          ...(lends.effects ?? []),
          ...(lends.machines ?? []),
          ...(lends.guards ?? []),
          ...(lends.actions ?? []),
          ...(lends.delays ?? []),
        ]),
      ),
    ];
    const models = new Set(bodies.flatMap((b) => b.declaration.allows.models));
    const files = chartFiles.filter((n) => n.startsWith(`${w.name}/`)).length;
    activity(
      io,
      `chart wrapper "${w.name}": lends ${lends.join(", ") || "nothing"}; allows ${models.size} model(s); ${files} Chart file(s)`,
    );
  }
  const guests: CheckedGuest[] = [];
  for (const w of workflows) {
    for (const g of partsOf([w.machine]).guestAgents) {
      if (typeof g.model !== "string") continue;
      const guestHarness = guestHarnessSpecOf(g.guestHarness)!;
      const key = JSON.stringify([w.name, g.path ?? null, g.slot, g.model, guestHarness]);
      if (guests.some((h) => JSON.stringify([h.workflow, h.path ?? null, h.slot, h.model, h.guestHarness]) === key)) {
        continue;
      }
      guests.push({ workflow: w.name, slot: g.slot, path: g.path, model: g.model, guestHarness });
    }
  }
  // --- the Instance manifests (ADR-0019): what needs no cluster to see, after the walk ------------------------------
  const manifests = await readManifests(root, config, namespace);
  if ("refusals" in manifests) {
    for (const why of manifests.refusals) activity(io, `refusing: ${why} (ADR-0019)`);
    return undefined;
  }
  if (manifests.objects.length > 0) {
    activity(io, `manifests: ${manifests.folder}: ${manifests.objects.map((o) => `${o.kind} ${o.name}`).join(", ")}`);
  }
  return { workflows, carried, placementWalk, sizes, docker, chartFiles, guests, manifests };
}

/** The seat of a `command` that runs in a Command pod (ADR-0068), as the walk's line states it: what the pod runs
 * on, and that it holds no secret when the command names none. The line itself names each secret. */
export function commandPodText(
  effect: Pick<Extract<CarriedEffect, { kind: "command" }>, "secrets" | "pin" | "files" | "worktree">,
): string {
  const files = effect.files?.length ? `, files ${effect.files.map((to) => `"${to}"`).join(", ")}` : "";
  return (
    `a Command pod${effect.pin ? ", pinned" : ""}${effect.worktree === false ? ", with no Worktree" : ""}${files}` +
    `${effect.secrets?.length ? "" : ", no secret"}`
  );
}

/** Where a composed Machine is under its registered root, for a line that names it. */
export function onMachine(path: readonly string[] | undefined): string {
  return path !== undefined && path.length
    ? ` (on the Machine composed as ${path.map((k) => `"${k}"`).join(" → ")})`
    : "";
}

/**
 * The `customize` line that retunes a composed Machine's Size (ADR-0060), nested through `actors`
 * the way `customize()` accepts — the Size twin of `customizeLine`, so the refusal pastes.
 */
function sizeLine(path: readonly string[]): string {
  const binds = '{ resources: { limits: { memory: "<memory>" } } }';
  return `customize(<import>, ${path.reduceRight((parts, key) => `{ actors: { ${key}: ${parts} } }`, binds)})`;
}

/**
 * The Chart files under an Assembly root (ADR-0070), as Workflow names `<wrapper>/<name>`: each
 * `workflows/<wrapper>/<name>.chart.toml`, one level below the flat `workflows/*.ts`, in a directory
 * named after its wrapper. The layout the Orchestrator's discovery reads (charts.ts); a directory
 * whose name starts with `_` or `.` is not a wrapper's.
 */
export async function chartFilesIn(root: string): Promise<string[]> {
  const out: string[] = [];
  const dir = join(root, "workflows");
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
    const files = await readdir(join(dir, entry.name)).catch(() => [] as string[]);
    for (const f of files) if (f.endsWith(CHART_FILE)) out.push(`${entry.name}/${f.slice(0, -CHART_FILE.length)}`);
  }
  return out.sort();
}
