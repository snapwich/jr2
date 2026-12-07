// `jr2 up [--yes] [--force] [--skip-provider-preflight] [-n <ns>] [--context <ctx>]` (ADR-0019): idempotently converge the target
// namespace to this instance — every layer, loudly narrated, safe to re-run, and with no change to a node: all that it
// writes is an object of the Kubernetes API. Layers in order: the AGENTS.md block (ADR-0072: a file in the Instance
// folder, not the cluster) → typecheck → the Machine walk → staging the Assembly (ADR-0069) → the Kubernetes floor
// (ADR-0037) → ownership → the state volume → the nodes, and what the cluster has of Kata (read only, ADR-0085) →
// first contact → the namespace → the admission policy of Docker access → the PriorityClasses → image resolution →
// the operator image → the Isolation case (a node read and a trial pod on each Sandbox node; found and printed, never
// installed: `jr2 cluster init` installs Kata, ADR-0085) → the other Kit images → Sandbox Images → Secrets (+
// preflight of referenced Secrets) → [the provider preflight: a seam] → the namespace's NetworkPolicies of the Fence
// (ADR-0084) → the operator with its two CRDs → agent-sandbox and its policy → git ssh keys → apply → rollout →
// [the Repo cache and the Instance Custodian: seams] → the Instance Effector → publishing the Assembly to the running
// Orchestrator (ADR-0069) → a report of live workspaces still on an older image.
//
// The Assembly is staged EARLY and published LAST (ADR-0069). Early, so its refusals (a second copy
// of a Kit package, a Kit version mismatch, a tree that names its staging path) come before any
// cluster spend. Last, because the door's own checks are true only once the cluster work is done:
// the image map holds every `file:` digest, the Secrets exist, and the Orchestrator runs the Kit
// version the Assembly names. A Machine edit therefore rolls nothing: it is a new Assembly, not a
// new pod template. A bound ssh url
// asks where its deploy key comes from (ADR-0047), and a converge that GENERATED one ends by saying
// so — the key is dead until a human registers it.
//
// The typecheck is FIRST and is a gate (ADR-0050): a Machine names its Agents, its composed
// Machines, and its Repo Slots by string, and since ADR-0049 those strings are typed, so a wrong
// name is a compile error rather than an invoke-time failure mid-run. The walk comes SECOND and is
// the one converge-time refusal the compiler cannot make (ADR-0051): a registered Machine whose
// Repo Slot is still open has nothing bound where the run would need a url, and a `workflows/`
// export has no type to hang that on. Nothing is built, and nothing on the cluster is touched,
// before the compiler has agreed the folder is coherent and every slot is bound. The two are one
// function, `checkInstance` (instance-check.ts), which `jr2 check` runs alone with no cluster, so
// an Assistant that may not run `jr2 up` gets the same refusals from the same code.
//
// Images (ADR-0038, as amended by ADR-0045): `jr2 up` builds every image it deploys, and every tag is
// a content address of (its own inputs × the platform set it was built for) — `<hash>-<arch>`, with
// `--platform` passed explicitly on every build. The cluster's schedulable nodes choose that set
// (`platforms` in the config overrides absolutely), so the daemon default and
// `DOCKER_DEFAULT_PLATFORM` steer nothing any more. In a kit CHECKOUT the built set includes the
// Harness, the operator and the Orchestrator (ADR-0069); installed from npm those sources do not resolve and the published
// `<kitversion>` refs are used with no docker at all (they are multi-arch manifest lists, so they
// take no suffix and never had this hole). There is no `images` config block and no env escape
// hatch — nobody gets to point a real cluster at a hand-picked Harness (ADR-0027's no-eject-hatch,
// enforced rather than stated). An installed Instance with no `workspace()` therefore needs no
// docker at all: it builds nothing, and its Workflows ride the Assembly (ADR-0069).
// The converged name→ref map is stamped on the Orchestrator Deployment and diffed on the next run,
// so a steady-state converge spends directory walks and no docker. When that record is silent (a
// fresh namespace), the host daemon's labeled listing answers the BUILD question instead
// (ADR-0041): a tag is a content address, so a host-held ref skips its build — never its delivery.
//
// Content addressing also MAKES garbage — iterating on a Dockerfile while up leaves one full image
// per iteration — so a converge that fully succeeded ends by sweeping every labeled image no live
// root names (ADR-0039). It runs here, and not only at `jr2 down`, because here is where the garbage
// is made: the moment this converge's map replaces the last one is the moment the old generation
// stops being reachable.
//
// Addressing (ADR-0019): cluster = the current kube context (never recorded); namespace =
// `config.name` (identity). Whether this cluster hosts the instance is derived FROM the cluster:
// labeled objects found → converge silently (it's home); nothing → confirm first-time setup
// (`--yes` for CI); objects labeled as a DIFFERENT instance → refuse.

import { createHash, createHmac, randomBytes } from "node:crypto";
import { open, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import {
  callerTokenDigest,
  callerTokenSecret,
  storedValueSha256,
  defaultImageContext,
  heldSecretsOf,
  HELD_CA_SECRET,
  HELD_TLS_SECRET,
  INSTANCE_HARNESS_HELD_POD,
  ORCHESTRATOR_PORT,
  imageContextDigest,
  isSshUrl,
  partsOf,
  loadConfig,
  doorCompat,
  matchCredential,
  packAssembly,
  DOCKERD_UIDS_TEXT,
  SANDBOX_PRIVILEGED_POLICY,
  isDockerdUser,
  LABEL_GIT_PUSH,
  LABEL_GIT_CLONE,
  gitCloneSecretsOf,
  gitPushPlansOf,
  GIT_PUSH_KEYS,
  repoIdentity,
  type GitPushManifest,
  type SandboxEffectorPlan,
  secretPlacementsOf,
  storedValueLength,
  isStdioServer,
  effectorKey,
  targetText,
  formatCpu,
  formatMemory,
  type CarriedEffect,
  type CarriedImage,
  type CarriedRepo,
  type HeldManifest,
  type HeldPodPlan,
  type ImageRefs,
  MODEL_KEYS,
  PROVIDER_KEY_NAME,
  type PlacementWalk,
  type SandboxPlacement,
  type StandingView,
  workspaceHeldPod,
  placementKey,
  HARNESS_LISTENER_PORT,
  gitTokenSecretName,
  type JR2Config,
  memoryBytes,
  cpuMillis,
  egressRulesOf,
  egressText,
  fenceRangesOf,
  uncarriedHosts,
  CA_CONFIGMAP,
} from "@jr2/orchestrator/internal";
import { stageAssembly, stagedCopyOf } from "../assembly.ts";
import { checkFence, fenceRefusal } from "../fence-check.ts";
import {
  EFFECTOR_KEY_FILE,
  HARNESS_KEY_FILE,
  INSTANCE_CUSTODIAN,
  INSTANCE_CUSTODIAN_EFFECTOR_SECRET,
  INSTANCE_CUSTODIAN_HARNESS_SECRET,
  instanceCustodianHost,
  instanceCustodianObjects,
  newCustodianKey,
  rawPublicKeyOf,
} from "../instance-custodian.ts";
import {
  probeLines,
  REPO_CACHE,
  repoCacheConfigMap,
  repoCacheObjects,
  repoCacheProbeArgv,
  type RepoCacheCredential,
} from "../repo-cache.ts";
import {
  clusterCidrsOf,
  containerSecretObject,
  CONVERGED_KEY,
  CONVERGED_PREFIX,
  convergedConfigMap,
  convergedJson,
  convergedName,
  convergedOf,
  ConvergedRefusal,
  heldPartOf,
  LABEL_CONVERGED,
  LABEL_PLACEMENT_SECRET,
  type ConvergedInput,
  type ResolvedImageRef,
} from "../converged.ts";
import { awaitMounts, digestSecretsOf, mountedDigests, staleLine } from "../mount-wait.ts";
import { caFits, issueCa, issueLeaf, leafFits, trustBundles, type Pem } from "@jr2/orchestrator/internal";
import {
  assertEmulation,
  buildSandboxImage,
  choosePlatforms,
  detectKitCheckout,
  gitConfigWarnings,
  isMissingHostImage,
  kitImageBuild,
  kitImageRefs,
  normalizeRef,
  pnpmDockerBuild,
  publishedKitRefs,
  sandboxImageTag,
  KIT_COMMANDS,
  KIT_IMAGE_HOME,
  type BuildPort,
  type KitImageName,
  type KitImageRefs,
} from "../build.ts";
import {
  ANNOTATION_IMAGES,
  compareVersions,
  deployedIsolation,
  effectorDigest,
  storedValueDigest,
  effectorGraceSeconds,
  instanceObjects,
  KIT_POD_SIZES,
  KIT_VERSION,
  LABEL_INSTANCE,
  LABEL_VERSION,
  OPERATOR_DEPLOYMENT,
  OPERATOR_NAMESPACE,
  OPERATOR_SELECTOR,
  operatorManifest,
  priorityClassNames,
  priorityClassObjects,
  STATE_PVC,
  stateVolumePlan,
  trustObject,
  harnessConfigJson,
  LABEL_HELD_POD,
  type HeldObjects,
  type HeldPodObjects,
  namespacePolicies,
  POLICY_CUSTODIAN_FROM_ORCHESTRATOR,
  POLICY_DENY_CUSTODIAN,
  POLICY_DENY_WORKSPACE_CODE,
  POLICY_ORCHESTRATOR,
} from "../deploy.ts";
import {
  agentSandboxManifest,
  agentSandboxQuestion,
  describeAgentSandbox,
  installAgentSandbox,
  planAgentSandbox,
} from "../agent-sandbox-install.ts";
import { applySandboxPolicies } from "../sandbox-policies.ts";
import { rootfulWarnings } from "../docker-access.ts";
import { applyDockerGuard, checkDockerGuard, describeDockerGuard, planDockerGuard } from "../docker-guard.ts";
import { POD_SECURITY_ENFORCE, podSecurityLevel } from "../pod-security.ts";
import {
  convergeKata,
  KATA_RUNTIME_CLASS,
  kataManifest,
  kataPodOverhead,
  planKata,
  sandboxesOffKata,
  type IsolationCase,
} from "../kata-install.ts";
import { syncAgentsMd } from "../agents-md.ts";
import { planCallerTokens } from "../caller-tokens.ts";
import { resolveRoot } from "../instance.ts";
import { resolvePackage } from "../kit-version.ts";
import {
  kubeFloorRefusal,
  podResourcesProbe,
  kubectlAdmin,
  kubectlKube,
  rolloutFailure,
  isMissingResourceType,
  KUBE_FLOOR,
  ORCHESTRATOR_SERVICE,
  type KubeAdmin,
  type KubeObject,
  type PodEnd,
  type RolloutTarget,
} from "../kube.ts";
import { anyNodeHolds, buildNodes, sandboxNodes, withKataNodes, type NodeObject } from "../nodes.ts";
import { activity, chooseOrBail, confirmOrBail, promptLine, readSecretInput, type Io } from "../output.ts";
import { kindCluster, sweepImages } from "../sweep.ts";
import { chartFilesIn, checkInstance, onMachine } from "../instance-check.ts";
import { standingLine } from "./status.ts";
import { parseCommand } from "../command-table.ts";

/** How many times one converge rebuilds a host image a sweep took before it uses it (ADR-0039).
 * A bound, because a tag that is gone again after two rebuilds is not a race to wait out: something
 * on the host removes it as fast as it is built, and docker's own error is the honest report. */
const HOST_REBUILDS = 2;

export async function up(args: string[], io: Io): Promise<number> {
  const { values } = parseCommand("up", args);

  const root = resolveRoot(io.cwd);
  // --- the AGENTS.md block (ADR-0072): before anything can refuse, because it describes the Kit the
  // Instance resolves, not the cluster, so a converge that fails still leaves the index current.
  const kit = resolvePackage("@jr2/orchestrator", root);
  if (kit) await syncAgentsMd(io, root, kit.root, kit.version);

  const config = (await loadConfig(root)) ?? {};
  const name = config.name ?? basename(root);
  const namespace = (values.namespace as string | undefined) ?? name;
  const kube = io.kubeAdmin ?? kubectlAdmin;
  const context = (values.context as string | undefined) ?? (await kube.context());
  if (!context) {
    throw new Error("no kube context — `kind create cluster` (or point kubectl at one), then re-run `jr2 up`");
  }
  const ctx = values.context ? { context: values.context as string } : {};

  activity(io, `jr2 up — instance "${name}" → context ${context} / namespace ${namespace}`);

  // --- the Instance check (ADR-0050): the typecheck and the Machine walk, shared with `jr2 check` -
  // A REFUSAL, not a warning, and it comes before the namespace apply as well as before the builds:
  // the names a Machine carries are typed since ADR-0049/0051, so the compiler's answer is the
  // author's editor's answer; the walk then refuses what the compiler cannot see (an Open part, a
  // Chart file, a dispatch, an Effect secret, a Size). `jr2 check` runs the same function, so an
  // Assistant that may not run `jr2 up` gets the answer of this converge.
  const checked = await checkInstance(io, root, config);
  if (!checked) return 1;
  const { workflows, carried, placementWalk, sizes, docker, chartFiles } = checked;
  const { agents, images: contexts } = carried;

  // --- the Assembly (ADR-0069): staged here, published last ---------------------------------------
  // Staged BEFORE any cluster spend, so its refusals cost nothing: a second copy of a Kit package
  // (ADR-0054's silent-empty-Menus failure), a Kit version other than this CLI's (ADR-0056), a tree
  // that names its own staging path (ADR-0038). Packed at once and the scratch tree removed: the
  // archive is what the door receives, and no later layer reads the tree.
  const build = io.build ?? pnpmDockerBuild;
  activity(io, "assembly: staging");
  const staged = await stageAssembly(build, root);
  let assembly: { hash: string; kitVersion: string; workflows: string[]; tar: Buffer };
  // The scaffolded `images/default` is a PATH CONVENTION, not discovery (ADR-0049/0050): exactly
  // one path is checked, and it is keyed `default` rather than by digest, because that reserved
  // key IS the middle leg of the resolution chain a `workspace()` that names no image lands on.
  const fallback = await defaultImageContext(root);
  // Every `file:` context is keyed by the digest of its STAGED copy (ADR-0037, ADR-0069): the
  // bytes the door checks against the image map and a provision resolves, which the Instance
  // folder's own copy need not equal (staging drops `node_modules`, `.git`, `.env`, `.npmrc` at
  // every depth). The build below still reads the folder; only the key comes from here. A context
  // the Assembly does not carry is refused now, before any cluster spend.
  let contextDigests: Map<string, string>;
  // The Chart files the staged Assembly carries (ADR-0070): Workflows the door registers too.
  let stagedCharts: string[] = [];
  try {
    assembly = {
      hash: staged.hash,
      kitVersion: staged.kitVersion,
      workflows: staged.workflows,
      tar: await packAssembly(staged.dir),
    };
    contextDigests = await stagedContextDigests(staged.dir, root, [
      ...(fallback ? [fallback] : []),
      ...contexts.map((image: CarriedImage) => image.dir),
    ]);
    stagedCharts = await chartFilesIn(staged.dir);
  } finally {
    await staged.dispose();
  }
  // The walk above loaded the Instance folder; the door loads the Assembly (ADR-0069). The two must
  // hold the same Workflows, or a Workflow the walk built and placed for is absent at the door, and
  // `jr2 run` names it unknown after a converge that said it succeeded.
  // A Chart file is a Workflow too (ADR-0070), `<wrapper>/<name>`, at `workflows/<wrapper>/<name>.chart.json`.
  const walked = [...workflows.map((w) => w.name), ...chartFiles];
  const inAssembly = [...assembly.workflows, ...stagedCharts];
  const absent = walked.filter((n) => !inAssembly.includes(n));
  const extra = inAssembly.filter((n) => !walked.includes(n));
  const fileOf = (n: string) => (n.includes("/") ? `workflows/${n}.chart.json` : `workflows/${n}.ts`);
  if (absent.length || extra.length) {
    activity(
      io,
      `refusing: the staged Assembly does not hold the Workflows this folder holds (ADR-0069)` +
        (absent.length ? `; absent from the Assembly: ${absent.map(fileOf).join(", ")}` : "") +
        (extra.length ? `; only in the Assembly: ${extra.map(fileOf).join(", ")}` : "") +
        ` — the Assembly holds what the Instance's install keeps; check the \`files:\` list in package.json`,
    );
    return 1;
  }
  activity(
    io,
    `assembly: ${assembly.hash} (kit v${assembly.kitVersion}; ${assembly.workflows.length} workflow(s): ` +
      `${assembly.workflows.join(", ") || "(none)"})`,
  );

  // --- the Kubernetes floor (ADR-0037) ----------------------------------------------------------
  // Every Sandbox mounts jr2's runtime as an `image` volume, and there is no fallback below the
  // version that turns them on — so a cluster under it is refused HERE, naming what it runs and the
  // floor (ADR-0046), rather than converging and leaving every Sandbox Pending on a volume type its
  // kubelet does not know. Before ownership, so first contact never asks to deploy somewhere that
  // cannot host it. Unconditional: the floor is the Instance's, not one Machine's. The container
  // runtime owes image volumes too (containerd ≥ 2.1, CRI-O ≥ 1.31); that is not cheaply visible
  // from here, so an older one fails at the first provision, in the pod's own events.
  let serverVersion: string;
  try {
    serverVersion = await kube.serverVersion(ctx);
  } catch (e) {
    activity(io, `refusing: cannot reach the API server of ${context} (${(e as Error).message}). Nothing was applied.`);
    return 1;
  }
  const belowFloor = kubeFloorRefusal(serverVersion);
  if (belowFloor) {
    activity(io, `refusing: ${context} ${belowFloor}. Nothing was applied.`);
    return 1;
  }
  activity(io, `kubernetes: ${serverVersion} (floor ${KUBE_FLOOR.major}.${KUBE_FLOOR.minor}, ADR-0037)`);

  // --- ownership: the cluster is the record (ADR-0019) -------------------------------------------
  const ns = await kube.getJson({ kind: "namespace", name: namespace, ...ctx });
  const owner = ns?.metadata.labels?.[LABEL_INSTANCE];
  if (ns && owner && owner !== name) {
    activity(io, `refusing: namespace "${namespace}" on ${context} belongs to another instance ("${owner}")`);
    activity(io, `  pick a different namespace (-n) or context (--context)`);
    return 1;
  }
  // --- the state volume (ADR-0065): its size before anything is applied ---------------------------
  // A claim never shrinks, and grows only where its StorageClass allows expansion: a size that the
  // cluster would refuse is refused here, naming the class, before the namespace is touched. Both
  // reads THROW on a failure (`listJson`, not `getJson`): a claim that reads as absent when the API
  // could not be read would be applied over at another size. The claim is read even when the
  // namespace read gave nothing: `getJson` reads a failure as absent, and a list in a namespace
  // that is not there is empty, so only a real failure refuses.
  type StateClaim = { spec?: { storageClassName?: string; resources?: { requests?: { storage?: string } } } };
  let stateClaim: StateClaim | undefined;
  try {
    stateClaim = (
      await kube.listJson<StateClaim>({
        kind: "persistentvolumeclaim",
        fieldSelector: `metadata.name=${STATE_PVC}`,
        namespace,
        ...ctx,
      })
    )[0];
  } catch (e) {
    activity(
      io,
      `refusing: cannot read the state volume claim ${STATE_PVC} in namespace "${namespace}" (${(e as Error).message}). Nothing was applied.`,
    );
    return 1;
  }
  const claimSize = stateClaim?.spec?.resources?.requests?.storage;
  const claimClass = stateClaim?.spec?.storageClassName;
  const wantVolume = config.runs?.volume;
  const grows = claimSize !== undefined && wantVolume !== undefined && memoryBytes(wantVolume) > memoryBytes(claimSize);
  let claimClassObject: { allowVolumeExpansion?: boolean } | undefined;
  if (grows && claimClass) {
    try {
      claimClassObject = (
        await kube.listJson<{ allowVolumeExpansion?: boolean }>({
          kind: "storageclass",
          fieldSelector: `metadata.name=${claimClass}`,
          ...ctx,
        })
      )[0];
    } catch (e) {
      activity(
        io,
        `refusing: runs.volume is ${wantVolume}, larger than the state volume claim ${STATE_PVC} (${claimSize}), and jr2 cannot read StorageClass "${claimClass}" to see if it allows expansion (${(e as Error).message}). Nothing was applied.`,
      );
      return 1;
    }
  }
  const volumePlan = stateVolumePlan(
    wantVolume,
    claimSize === undefined
      ? undefined
      : {
          size: claimSize,
          ...(claimClass ? { storageClass: claimClass } : {}),
          ...(grows ? { expandable: claimClassObject?.allowVolumeExpansion === true } : {}),
        },
  );
  if ("refused" in volumePlan) {
    activity(io, `refusing: ${volumePlan.refused}. Nothing was applied.`);
    return 1;
  }
  if (volumePlan.line) activity(io, volumePlan.line);

  // --- the nodes (ADR-0045, ADR-0052, ADR-0085): one read for the platforms and the Sandbox nodes --------
  // `jr2 up` changes no node (ADR-0019): it reads the nodes, and later finds the Isolation case on the Sandbox nodes
  // with a short pod and a trial pod, each of which only reads.
  const allNodes =
    config.platforms === undefined || carried.composesSandbox
      ? await kube.listJson<NodeObject>({ kind: "node", ...ctx })
      : [];
  const sandboxRead = sandboxNodes(allNodes, config.sandbox);
  const sandboxNodeList = sandboxRead.nodes;
  // The kernel boundary (ADR-0085), when a Machine has a Sandbox: what the cluster has of Kata, read from the API
  // only. A Kata of another owner with no handler of jr2's refuses here. `jr2 up` installs no Kata: the plan of `jr2 up`
  // asks nothing (`jr2 cluster init` installs it). With no Sandbox node right now there is nothing to read: the warning
  // below names why, and the case is found at the converge that has one.
  const kata = carried.composesSandbox && sandboxNodeList.length > 0 ? await kataManifest() : undefined;
  const kataPlan =
    kata !== undefined ? await planKata(kube, { nodes: sandboxNodeList, manifest: kata, ...ctx }) : undefined;
  // The lifecycle controller (ADR-0001, ADR-0019), when a Machine has a Sandbox: what the cluster has of agent-sandbox
  // and of jr2's policies of it, read from the API only. An agent-sandbox of another owner that does not serve what
  // jr2 writes refuses here. Its install, and the policies, are parts of the same question.
  const sandboxManifest = carried.composesSandbox ? await agentSandboxManifest() : undefined;
  const sandboxPlan =
    sandboxManifest !== undefined ? await planAgentSandbox(kube, { manifest: sandboxManifest, ...ctx }) : undefined;
  const sandboxList = sandboxPlan !== undefined ? describeAgentSandbox(sandboxPlan) : undefined;
  // The admission policy of Docker access (ADR-0085), when a Machine has a Workspace with it: cluster-wide objects,
  // so the first converge that applies them asks in the same question; a converge that finds them asks nothing.
  const dockerList =
    docker.length > 0 && (await planDockerGuard(kube, ctx)) === "install" ? describeDockerGuard() : undefined;

  if (!ns || !owner || sandboxList !== undefined || dockerList !== undefined) {
    for (const line of [...(sandboxList ?? []), ...(dockerList ?? [])]) activity(io, line);
    const what = [
      ...(!ns ? [`create namespace "${namespace}"`] : !owner ? [`adopt existing namespace "${namespace}"`] : []),
      ...(sandboxList !== undefined && sandboxPlan !== undefined ? [agentSandboxQuestion(sandboxPlan)] : []),
      ...(dockerList !== undefined ? ["apply the admission policy of Docker access above"] : []),
    ].join("; ");
    const question =
      !ns || !owner
        ? `first contact: deploy instance "${name}" to context ${context} (${what})?`
        : `setup on context ${context}: ${what}?`;
    const ok = values.yes === true || (await confirmOrBail(io, question));
    if (!ok) {
      activity(io, "aborted — nothing was changed");
      return 1;
    }
  }
  // Pod Security (ADR-0085): `restricted`, which each pod of jr2's meets; for an Instance with Docker access the level
  // that admits the daemon's privileged container, and jr2's admission policy (below) holds the rest of `restricted`.
  await kube.apply({
    manifest: JSON.stringify({
      apiVersion: "v1",
      kind: "Namespace",
      metadata: {
        name: namespace,
        labels: { [LABEL_INSTANCE]: name, [POD_SECURITY_ENFORCE]: podSecurityLevel(docker.length > 0) },
      },
    }),
    ...ctx,
  });
  // --- pod-level resources (ADR-0060): the whole Size is one pod-level ceiling (KEP-2837) ------
  // A server with the PodLevelResources gate off drops `spec.resources` silently, and every
  // Sandbox runs Burstable. A server-side dry-run shows it; it needs the namespace, so it runs here,
  // before anything else is applied, as its refusal says.
  try {
    const admitted = await kube.dryRunCreate({ manifest: JSON.stringify(podResourcesProbe(namespace)), ...ctx });
    if (admitted.spec?.resources === undefined) {
      activity(
        io,
        `refusing: ${context} (Kubernetes ${serverVersion}) drops pod-level resources — the PodLevelResources feature gate is off, and a Workspace's Size cannot hold (ADR-0060). Enable the gate on the API server and kubelets. The namespace was created; nothing else was applied.`,
      );
      return 1;
    }
  } catch (e) {
    activity(io, `warning: could not confirm pod-level resources on ${context}: ${(e as Error).message}`);
  }

  // The admission policy of Docker access (ADR-0085), before the first pod of the Instance: a privileged container of
  // a Sandbox runs only on jr2's RuntimeClass. One that the cluster refuses stops here.
  if (docker.length > 0) await applyDockerGuard(kube, { ...ctx, log: (line) => activity(io, line) });

  // --- priority (per-cluster, shared, ADR-0060) --------------------------------------------------
  // The two PriorityClasses, beside the CRDs and before anything that names them: a pod whose class
  // does not exist is refused at admission. Unconditional on `operator.manage` — the Instance's own
  // pods name them too — and skipped per key the Instance's `priorityClasses` names.
  const classes = priorityClassObjects(config.priorityClasses);
  for (const manifest of classes) await kube.apply({ manifest, ...ctx });
  const named = Object.entries(config.priorityClasses ?? {}).filter(([, v]) => v !== undefined);
  if (named.length) {
    activity(io, `priority: the Instance's own — ${named.map(([tier, cls]) => `${tier} "${cls}"`).join(", ")}`);
  }

  // --- image resolution (ADR-0038): decide every ref BEFORE any layer spends a build -----------
  const registry = config.registry;
  const cluster = kindCluster(context);

  // The CLUSTER chooses what every image is built for (ADR-0045): the schedulable nodes'
  // architectures, intersected with the platforms the kit releases for. The set then rides the tag
  // of every image this converge builds, because the bytes are a function of (inputs × platform) —
  // hashing the inputs alone made one tag name an amd64 image on one host and an arm64 image on
  // another, and delivered the wrong one as an opaque rollout timeout. The read is `kubectl get
  // nodes`, and it THROWS on failure like every other converge claim: guessing a platform is how
  // this failure class started. `platforms` skips DERIVATION, so it skips the read too — the key
  // exists for the cases the nodes cannot answer (a pool scaled to zero, a set to trim), and a
  // converge that was told the answer must not still need permission to ask the question.
  //
  // "Schedulable" is the union of where an ordinary pod lands (the Orchestrator's own placement)
  // and the Instance's Sandbox nodes (ADR-0052): a tainted pool no Sandbox reaches is not a platform
  // this instance owes an image. The same read reports the Sandbox nodes themselves below.
  const nodes = config.platforms === undefined ? allNodes : [];
  const schedulable = buildNodes(nodes, config.sandbox);
  const {
    platforms,
    skipped,
    source: platformSource,
  } = choosePlatforms({
    nodeArches: schedulable.map((n) => n.status?.nodeInfo?.architecture ?? "").filter(Boolean),
    configured: config.platforms,
  });
  activity(
    io,
    `platforms: ${platforms.join(", ")} ` +
      (platformSource === "config"
        ? "(the `platforms` key — derivation skipped)"
        : `(from ${schedulable.length} schedulable node(s))`),
  );
  for (const arch of skipped) {
    activity(io, `  skipping node arch ${arch} — the kit publishes no Kit image for it, so no pod there could run`);
  }
  // A multi-platform build is `docker buildx build --push`: it delivers by pushing, and there is
  // nowhere to push without a registry. By CONSTRUCTION this never fires — a mixed-arch cluster is
  // never kind (kind nodes are containers on one host, one arch), and the non-kind transport branch
  // already requires `registry` — but the code must not assume its own construction silently.
  if (platforms.length > 1 && !registry) {
    throw new Error(
      `this cluster needs a ${platforms.join(" + ")} build, which docker buildx delivers by PUSHING a ` +
        `manifest list (kind load cannot carry one) — set \`registry\` in jr2.config.ts, or name a single ` +
        `platform with \`platforms\``,
    );
  }

  // The CHECKOUT is the signal — no flag, no config key, no env (ADR-0038). `io.kitDir` exists so
  // tests can drive both worlds from a temp dir instead of detecting the repo they run inside.
  const kitRoot = await detectKitCheckout(io.kitDir);
  // Two registries, two questions (ADR-0044): a BUILT kit ref goes wherever this converge delivers
  // (`registry`), while a PUBLISHED one is pulled from the canonical home or from the mirror this
  // cluster was pointed at (`kitRegistry`). So each branch takes the key that answers its own.
  // A BUILT kit ref carries this converge's platform suffix; a PUBLISHED one carries none — the
  // released tags are multi-arch manifest lists, mirrored whole (ADR-0044), so they were never
  // exposed to the hole ADR-0045 closes.
  const refs: KitImageRefs = kitRoot
    ? await kitImageRefs(kitRoot, { platforms, registry })
    : publishedKitRefs(config.kitRegistry);
  // Which Kit images this converge deploys (ADR-0038): each one that a pod of this Instance runs. The Orchestrator,
  // always. The operator, unless `operator.manage: false` and no Machine has a Workspace (its image also reads each
  // Sandbox node and runs the trial pod of the Isolation case, ADR-0085). The three containers of a Custodian, for an
  // Instance with a Harness pod: a Workspace's Custodian, or the Instance Custodian. The guest agent, the stock
  // Sandbox Image and the Repo cache, for an Instance with a Workspace. The Docker daemon, for a Machine with Docker
  // access.
  const harnessPod = carried.composesSandbox || carried.instanceHarness !== undefined;
  const kitDeployed: KitImageName[] = [
    "orchestrator",
    ...(config.operator?.manage !== false || carried.composesSandbox ? (["operator"] as const) : []),
    ...(harnessPod ? (["harness", "proxy", "effector"] as const) : []),
    ...(carried.composesSandbox ? (["guest", "sandbox", "repo-cache"] as const) : []),
    ...(docker.length > 0 ? (["dockerd"] as const) : []),
  ];
  activity(
    io,
    kitRoot
      ? `images: kit checkout at ${kitRoot} — building the Kit images ${kitDeployed.join(", ")} from source`
      : `images: installed kit — the published v${KIT_VERSION} Kit images ${kitDeployed.join(", ")}, pulled from ` +
          `${config.kitRegistry ? `${config.kitRegistry} (kitRegistry)` : KIT_IMAGE_HOME}`,
  );

  // Read the Orchestrator Deployment ONCE: it carries the convergence record — the previous
  // name→ref map (an annotation, ADR-0038), the Orchestrator's own Kit ref included (ADR-0069).
  const orch = await kube.getJson({ kind: "deployment", name: ORCHESTRATOR_SERVICE, namespace, ...ctx });
  const previous = previousImages(orch);
  const converged: ConvergedImages = {
    harness: refs.harness,
    // The door reads the image map with a `custodian` ref (ADR-0069's check of a `file:` digest): the network
    // container of a Custodian is now `proxy` (ADR-0059), so the key names its ref. The operator takes every Kit ref
    // from the converged ConfigMap (part 2), never from this map.
    custodian: refs.proxy,
    orchestrator: refs.orchestrator,
    sandbox: {},
    sandboxUser: {},
    sandboxUserContext: {},
    kit: {},
  };

  // ONE transport branch for every image (ADR-0038), so Kit images and Sandbox Images cannot
  // drift into two delivery stories.
  const deliver = async (tag: string): Promise<void> => {
    // A multi-platform build already pushed (ADR-0045): `docker buildx build --push` IS the
    // delivery, and pushing again would push a tag the daemon never held. Sound at every call site
    // because the only other way here is the host-held skip, and a manifest list never lands in the
    // daemon to be held.
    if (platforms.length > 1) {
      activity(io, `  pushed by buildx → ${registry}`);
      return;
    }
    if (registry) {
      activity(io, `  push → ${registry}`);
      await build.push(tag);
    } else if (cluster) {
      activity(io, `  kind load → cluster "${cluster}"`);
      await build.kindLoad(tag, cluster);
    } else {
      throw undeliverable(context);
    }
  };
  // Checked BEFORE the first build rather than after it: a converge that cannot deliver anything
  // must not spend minutes of docker discovering that.
  const assertDeliverable = (): void => {
    if (!registry && !cluster) throw undeliverable(context);
  };

  // The host daemon's answer to the BUILD question, for when the cluster's record is silent
  // (ADR-0041): a labeled image whose tag equals the resolved ref IS the build — the tag is a
  // content address of the same inputs, so on the host that built it, present implies current
  // (ADR-0038's seal is what made that true). Read lazily and at most once per converge, so a
  // steady-state converge still spends no docker at all; label-filtered, so a hand-built image
  // wearing the right name is invisible and the build proceeds — what jr2 did not stamp, jr2 does
  // not trust. The disk never answers the DELIVERY question: a disk-skip still delivers (`kind
  // load` skips a node already holding the id; a push is idempotent), and a record hit still
  // skips both.
  // A listing that FAILS reads as "holds nothing": this check may only ever save a build, never
  // add a failure mode — a truly dead daemon fails at the build that follows, with docker's own
  // error naming it (the sweep makes the same read later and degrades to its own warning).
  //
  // A MULTI-platform ref is invisible here by construction (ADR-0045): buildx pushes it straight to
  // the registry, so the daemon never holds it, the tag-equality question has no answer, and the
  // skip simply misses — a record-silent mixed-arch converge rebuilds. The accepted cost;
  // ADR-0041's rejection of registry-truth HEAD checks stands.
  let hostHeldOnce: Promise<Set<string>> | undefined;
  const hostHeld = (): Promise<Set<string>> =>
    (hostHeldOnce ??= build
      .hostImages()
      .then((images) => new Set(images.flatMap((i) => i.tags.map(normalizeRef))))
      .catch(() => new Set<string>()));
  const hostBuilt = async (ref: string): Promise<boolean> =>
    values.force !== true && (await hostHeld()).has(normalizeRef(ref));

  // What this converge counts on finding on the host — its own build, or the host-held skip above —
  // can be gone by the time it is used: another converge's sweep keeps only the roots of ITS context
  // (ADR-0039), and a ref whose map is not written yet is in none of them. The tag is a content
  // address and BuildKit's cache is a store no sweep touches, so a ref found missing at its use is
  // built again (seconds) and the use retried, at most HOST_REBUILDS times. Only a singleton build
  // lives on the daemon: a multi-platform one is in the registry (ADR-0045), where no sweep reaches.
  const builders = new Map<string, () => Promise<void>>();
  const onHost = async <T>(ref: string, use: () => Promise<T>): Promise<T> => {
    for (let rebuilt = 0; ; rebuilt++) {
      try {
        return await use();
      } catch (err) {
        const rebuild = builders.get(ref);
        if (!rebuild || platforms.length > 1 || rebuilt >= HOST_REBUILDS || !isMissingHostImage(err)) throw err;
        activity(io, `  ${ref}: gone from the host daemon (another converge's sweep took it) — rebuilding`);
        await rebuild();
      }
    }
  };

  // The binfmt preflight (ADR-0045), paid at most once and only when a build is really about to be
  // spent: a steady-state converge must still spend no docker at all, and a foreign-arch build must
  // fail BEFORE minutes of docker rather than mid-`RUN` with `exec format error`.
  let emulationOnce: Promise<void> | undefined;
  const ensureEmulation = (): Promise<void> => (emulationOnce ??= assertEmulation(build, platforms));

  /** Build + deliver one kit image, unless the cluster's record already names this exact ref.
   * Installed from npm there is nothing to build: the published tag is the answer. */
  const ensureKitImage = async (which: KitImageName): Promise<string> => {
    const ref = refs[which];
    converged.kit![which] = ref;
    if (!kitRoot) return ref;
    const recorded = previous?.kit?.[which] ?? (previous as Partial<Record<KitImageName, string>> | undefined)?.[which];
    if (recorded === ref && values.force !== true) {
      // A claim about the CLUSTER'S RECORD, not the node's disk: a `docker rmi` or a `kind load`
      // that never happened leaves a ref recorded but absent, which surfaces as ImagePullBackOff.
      // `--force` is the way back. The record is never audited against the disk (ADR-0041) — it
      // vouches for the cluster, and the cluster was delivered.
      activity(io, `${which} image: ${ref} (fresh — build skipped; --force to rebuild anyway)`);
      return ref;
    }
    assertDeliverable();
    const buildRef = async (): Promise<void> => {
      await ensureEmulation();
      await build.build(kitImageBuild(kitRoot, which, ref, platforms));
    };
    builders.set(ref, buildRef);
    if (await hostBuilt(ref)) {
      activity(io, `${which} image: ${ref} (host-built — build skipped, delivering; --force to rebuild)`);
      await onHost(ref, () => deliver(ref));
      return ref;
    }
    activity(io, `${which} image: building ${ref}${values.force === true ? " (--force)" : ""}`);
    await buildRef();
    await onHost(ref, () => deliver(ref));
    return ref;
  };

  // --- operator (per-cluster, shared) ------------------------------------------------------------
  // The operator IMAGE is resolved whenever anything this converge deploys runs it: the operator layer itself, or the
  // short pods that read each Sandbox node and try jr2's RuntimeClass there (ADR-0085). Applied after the provider
  // preflight (below): the operator is the cluster's, and a converge whose provider check fails must not have changed
  // it.
  const operatorImage = kitDeployed.includes("operator") ? await ensureKitImage("operator") : undefined;
  if (operatorImage !== undefined) converged.operator = operatorImage;

  // --- the kernel boundary (ADR-0085): the Isolation case, found and never installed ---------------------------------
  // A short pod reads each Sandbox node (KVM, /dev/shm and the vsock listeners), and a trial pod on jr2's RuntimeClass
  // checks Kata on each node that has it. `jr2 up` installs no Kata: a node with KVM and no Kata is left out of the case,
  // and the line names `jr2 cluster init`. The case is printed at each converge.
  let isolation: IsolationCase | undefined;
  if (kataPlan !== undefined) {
    isolation = await convergeKata(kube, kataPlan, {
      manifest: kata!,
      nodes: sandboxNodeList,
      others: sandboxRead.excluded.flatMap((e) => {
        const node = allNodes.find((n) => n.metadata.name === e.name);
        return node ? [{ node, why: e.reason }] : [];
      }),
      image: operatorImage!,
      ...(sizes.length > 0 ? { sandboxMemoryBytes: Math.max(...sizes.map(({ size }) => size.memory.bytes)) } : {}),
      ...(config.kitRegistry ? { kitRegistry: config.kitRegistry } : {}),
      ...ctx,
      log: (line) => activity(io, line),
    });
    if (isolation.case === "kata" && ns && owner) {
      const off = await sandboxesOffKata(kube, { namespace, ...ctx });
      if (off.length > 0) {
        activity(
          io,
          `warning: isolation: ${off.length} live Sandbox${off.length === 1 ? "" : "es"} of this Instance ` +
            `run${off.length === 1 ? "s" : ""} on the node's kernel, with no kernel boundary, until ` +
            `${off.length === 1 ? "it ends" : "they end"}: ${off.join(", ")}`,
        );
      }
    }
  }
  // A converge that does not find the case (no Machine has a Workspace, or no Sandbox node is there now) keeps the case
  // that the Orchestrator has from an earlier converge (ADR-0085): a Sandbox of a held run (ADR-0069), or one that waits
  // for a Sandbox node, never gets a lower case in silence. A case that this converge finds replaces it.
  // `getJson` gives undefined also for a read that failed, and a case that jr2 cannot read is never taken for no
  // case: with no Deployment from that read, the case is read again as a list, which throws when it fails.
  const deployed =
    isolation !== undefined || orch !== undefined
      ? orch
      : (
          await kube.listJson<Record<string, unknown> & { metadata: { name: string } }>({
            kind: "deployment",
            fieldSelector: `metadata.name=${ORCHESTRATOR_SERVICE}`,
            namespace,
            ...ctx,
          })
        ).find((d) => d.metadata.name === ORCHESTRATOR_SERVICE);
  const keptIsolation = isolation === undefined ? deployedIsolation(deployed) : undefined;
  if (carried.composesSandbox && keptIsolation !== undefined) {
    activity(
      io,
      "isolation: no Sandbox node right now, so this converge does not find the Isolation case; the Orchestrator keeps " +
        "the case of an earlier converge: " +
        (keptIsolation.case === "kata"
          ? `a kernel of its own, on jr2's RuntimeClass ${keptIsolation.runtimeClass}`
          : "the node's kernel") +
        " (ADR-0085)",
    );
  }
  // In the Kata case the Sandbox nodes are the nodes where jr2's Kata runs (ADR-0085): the pods that stand for a
  // Sandbox's placement select them as jr2's RuntimeClass does, by kata-deploy's node label.
  const sandboxPlacement = isolation?.case === "kata" ? withKataNodes(config.sandbox) : config.sandbox;
  // Docker access needs a Sandbox on a kernel of its own (ADR-0085): its daemon's container is privileged, which on
  // the node's kernel is root on the node. Each such Machine is refused by name, never given less in silence.
  if (docker.length > 0 && isolation?.case === "node") {
    for (const d of docker) {
      activity(
        io,
        `refusing: workflow "${d.workflow}"${onMachine(d.path)} has a workspace() with Docker access ("${d.access}"), ` +
          "and this Instance's Isolation case is the node's kernel: no Sandbox node has jr2's Kata, so its Docker " +
          "daemon's privileged container would be root on the node (ADR-0085). Run the Instance on nodes with KVM, " +
          'or set `docker: "none"` on that workspace() (or with customize() where it is registered).',
      );
    }
    return 1;
  }
  // The provision of a Workspace with rootless Docker access reads each container's uid from the pod's status,
  // and fails a pod that reports none (ADR-0085). A trial pod on jr2's RuntimeClass that reports none shows a kubelet
  // or container runtime that never reports it, so each such Machine is refused here, by name, and not at each
  // provision of a run.
  const noUid = isolation?.case === "kata" ? (isolation.noUid ?? []) : [];
  const unreadable = docker.filter((d) => d.access === "rootless");
  if (unreadable.length > 0 && noUid.length > 0) {
    for (const d of unreadable) {
      activity(
        io,
        `refusing: workflow "${d.workflow}"${onMachine(d.path)} has a workspace() with rootless Docker access, and ` +
          `the trial pod on the RuntimeClass ${KATA_RUNTIME_CLASS} on ${noUid.join(", ")} reported no uid for its ` +
          "container (`status.containerStatuses[].user.linux.uid`): jr2 reads the uid of each container of a " +
          "Sandbox pod with Docker access there, to see that none runs as a uid of the Docker daemon, and a uid that " +
          "the kubelet does not report is never taken for another (ADR-0085). The kubelet and the container runtime " +
          'of each Sandbox node must report it (a kubelet and a containerd that support it), or set `docker: "none"` ' +
          "on that workspace() (or with customize() where it is registered).",
      );
    }
    return 1;
  }
  if (docker.length > 0 && isolation === undefined) {
    activity(
      io,
      keptIsolation?.case === "kata"
        ? "warning: docker: no Sandbox node right now; the Orchestrator keeps the Kata case of an earlier converge, so " +
            `a Sandbox with Docker access stays Pending until a Sandbox node with jr2's Kata is there (ADR-0085)`
        : keptIsolation?.case === "node"
          ? "warning: docker: no Sandbox node right now; the Orchestrator keeps the node's-kernel case of an earlier " +
            "converge, so a Workspace with Docker access is refused at its provision until a converge finds a " +
            "Sandbox node with jr2's Kata (ADR-0085)"
          : "warning: docker: no Sandbox node right now, so the Isolation case is not known; a Workspace with Docker " +
            "access is refused at its provision until a converge finds a Sandbox node with jr2's Kata (ADR-0085)",
    );
  }

  // The Sandbox nodes (ADR-0052), when a Machine will need one and the nodes were read: the set
  // the scheduler will use, at this moment. Empty WARNS and the converge goes on — a pool that
  // autoscales from zero, a node cordoned mid-converge, a GPU box joining tomorrow are all the
  // ordinary case, and a refusal would make `jr2 up` a point-in-time check of a moving set. The
  // truth while a run waits is the Pod watch's: a Pending Sandbox carries the scheduler's own
  // words in its Ready condition, and `jr2 status` shows them. In the Kata case only the Sandbox
  // nodes with jr2's Kata count (ADR-0085), so the line and the check come after the case is known.
  if (carried.composesSandbox && config.platforms === undefined) {
    const read = sandboxNodes(nodes, config.sandbox);
    const excluded = read.excluded;
    const candidates =
      isolation?.case === "kata" ? read.nodes.filter((n) => isolation.nodes.includes(n.metadata.name)) : read.nodes;
    if (candidates.length > 0) {
      activity(io, `sandbox nodes: ${candidates.map((n) => n.metadata.name).join(", ")}`);
    } else {
      activity(io, "warning: no Sandbox node right now — a Sandbox stays Pending until one appears:");
      for (const { name, reason } of excluded) activity(io, `  ${name}: ${reason}`);
      activity(
        io,
        "  a Sandbox lands where an ordinary pod lands; to admit a tainted or labeled node, set " +
          "`sandbox: { nodeSelector, tolerations }` in jr2.config.ts (raw pod-spec shapes, ADR-0052).",
      );
    }
    // A Size no Sandbox node could hold today WARNS (ADR-0060, the ADR-0052 stance): the node set
    // moves, and an autoscaler may bring a bigger node for the Pending pod. A node that reports no
    // allocatable is an unknown, never a no. One line per distinct Size, naming its workflows.
    // In the Kata case each Sandbox pod also holds its VM's overhead on the node (ADR-0085, ADR-0064).
    const fixed = isolation?.case === "kata" ? await kataPodOverhead(kube, ctx) : {};
    const overhead = {
      memoryBytes: fixed.memory !== undefined ? memoryBytes(fixed.memory) : 0,
      cpuMillis: fixed.cpu !== undefined ? cpuMillis(fixed.cpu) : 0,
    };
    const withVm =
      overhead.memoryBytes + overhead.cpuMillis > 0
        ? `, and the VM's memory ${formatMemory(overhead.memoryBytes)} and cpu ${formatCpu(overhead.cpuMillis)} on top`
        : "";
    const unheld = new Map<string, string[]>();
    for (const { workflow, size } of sizes) {
      if (candidates.length === 0 || anyNodeHolds(candidates, size, overhead) !== false) continue;
      const key = `memory ${formatMemory(size.memory.bytes)}, cpu ${formatCpu(size.cpu.millis)}${withVm}`;
      unheld.set(key, [...new Set([...(unheld.get(key) ?? []), workflow])]);
    }
    for (const [key, names] of unheld) {
      activity(
        io,
        `warning: no Sandbox node right now has the allocatable for a Size of ${key} ` +
          `(workflow ${names.map((n) => `"${n}"`).join(", ")}) — its Sandbox stays Pending until one does`,
      );
    }
  }

  // --- the kit's own runtime images (ADR-0038) ---------------------------------------------------
  // Each Kit image of the list above but the operator, which is resolved before the trial pods that run it. The
  // Orchestrator is a Kit image too (ADR-0069): the engine and its closure, nothing of this Instance. A Machine edit
  // moves the Assembly, never this ref, so it never rolls the pod. The Docker daemon's ref rides the map, and a
  // provision of such a Workspace mounts nothing else for its daemon (ADR-0085).
  for (const which of kitDeployed) {
    if (which === "operator") continue;
    const ref = await ensureKitImage(which);
    if (which === "dockerd") converged.dockerd = ref;
  }

  // --- Sandbox Images (ADR-0037/0049): the contexts the Machines carry, plus `images/default` -----
  // Gated on the data-plane switch (ADR-0012/0031/0051): an instance none of whose Machines
  // composes a Sandbox has no Sandboxes, so it must not pay a docker build for an image it can
  // never use. Said out loud, because a silent skip of a folder you just wrote reads as a bug.
  if (carried.composesSandbox) {
    const built: Array<{ dir: string; name: string; reserved?: "default" }> = [
      ...(fallback ? [{ dir: fallback, name: "default", reserved: "default" as const }] : []),
      ...contexts.map((image: CarriedImage) => ({ dir: image.dir, name: image.name })),
    ];
    if (built.length === 0) {
      activity(io, "sandbox images: none carried (a workspace() names one, or scaffold images/default)");
    }
    for (const image of built) {
      // The digest of the context's staged copy, taken above with the Assembly: every carried
      // context is keyed by it, which is how the Orchestrator finds this ref again from the
      // `file:` URL the Assembly's copy of the module carries — no path table on either side
      // (ADR-0049, ADR-0069). The TAG carries the digest either way, so a Machine that names
      // `images/default` by URL lands on the same tag as the reserved key: two records, one build
      // (the host-held check below spends nothing the second time).
      const digest = contextDigests.get(image.dir)!;
      const key = image.reserved ?? digest;
      const ref = sandboxImageTag(name, image.name, digest, { platforms, registry });
      const buildRef = async (): Promise<void> => {
        // ONE build of the user's own Dockerfile, straight to its content tag — no wrap, no
        // intermediate tag, so two converges of one checkout share no mutable image name and
        // the `@kind` tier's `--parallel` rides on it (ADR-0037).
        await ensureEmulation();
        await buildSandboxImage(build, { dir: image.dir, tag: ref, instance: name, platforms });
      };
      // Known on every path, the record's skip included: the Effector check reads this ref off the
      // host daemon later in this converge, whatever decided its build.
      builders.set(ref, buildRef);
      // A record is only worth skipping on when it is COMPLETE: the ref AND the seat the image
      // declared. A record from a kit that predates `sandboxUser` names the right image and
      // silently drops the fallback fact, which surfaces as a pod that will not start — so it reads
      // as stale here and the image is re-inspected (the host skip below then spends no build).
      // The image user's context folder (ADR-0062) is such a fact too: a record without it reads as
      // stale, so the image is read again.
      const remembered = previous?.sandboxUser?.[key];
      const rememberedContext = previous?.sandboxUserContext?.[key];
      if (
        previous?.sandbox?.[key] === ref &&
        remembered !== undefined &&
        rememberedContext !== undefined &&
        values.force !== true
      ) {
        // Unlike a Kit image there is no rollout to verify a Sandbox Image against, so a
        // recorded-but-absent ref only shows up as ImagePullBackOff at the next provision —
        // `--force` rebuilds and re-delivers it. The seat is carried forward from the same record:
        // the tag is a content address, so the image the record names declares what it declared.
        activity(io, `sandbox image "${image.name}": ${ref} (fresh — build skipped; --force to rebuild anyway)`);
        converged.sandboxUser[key] = remembered;
        converged.sandboxUserContext[key] = rememberedContext;
      } else {
        assertDeliverable();
        if (await hostBuilt(ref)) {
          // A tag is a content address, so a host-held ref is this Dockerfile already built
          // (ADR-0041). Delivery still happens below — the disk answers the build question only.
          activity(io, `sandbox image "${image.name}": ${ref} (host-built — build skipped; --force to rebuild)`);
        } else {
          activity(io, `sandbox image "${image.name}": building ${ref}`);
          await buildRef();
        }
        // The image's own `USER`, read while the image is certainly on this daemon (it was just
        // built, or the host holds it). Recorded because a provision cannot inspect an image, and
        // it is what decides ADR-0037's uid-1000 fallback and what the kubelet will refuse. This
        // is a fact ABOUT the image, not a judgement of it: the ADR-0037 floor is a Harness-seat
        // obligation and this directory may be destined for the User Container seat instead
        // (ADR-0005), which owes no floor — a distinction only the provision can make (ADR-0031).
        // `platforms` says where to look, not which variant to read (ADR-0045): a singleton build is
        // on this daemon, a multi-platform one is the manifest list buildx just pushed.
        const user = await onHost(ref, () => build.imageUser(ref, platforms));
        converged.sandboxUser[key] = user;
        activity(io, `  ${user ? `USER ${user}` : "no USER declared — the pod's uid-1000 fallback applies"}`);
        // An image's own git config entries (ADR-0080): the Harness adds jr2's after them. A warning,
        // never a refusal: the image keeps its entries, and the Harness replaces a value that is
        // not a count.
        const imageEnv = await onHost(ref, () => build.imageEnv(ref, platforms));
        for (const warning of gitConfigWarnings(image.name, imageEnv)) activity(io, `warning: ${warning}`);
        // The image user's context folder (ADR-0062): the pod mounts that folder of the image again,
        // read-only, so no Agent writes what each Agent reads. Recorded here because a provision
        // cannot look in an image, and a mount of a path that the image lacks stops the container.
        const context = await onHost(ref, () => build.imageUserContext(ref, platforms, user));
        converged.sandboxUserContext[key] = "dir" in context ? context.dir : "";
        activity(
          io,
          "dir" in context
            ? `  user context: ${context.dir}, mounted read-only from the image`
            : `  user context: none (${context.none})`,
        );
        await onHost(ref, () => deliver(ref));
      }
      converged.sandbox[key] = ref;
    }
    // Rootless Docker access keeps ADR-0076's guarantee only when no container of the pod but the daemon's runs as
    // a uid of the daemon: its own, or one of its subordinate range (ADR-0085). Each BUILT image of such a Workspace
    // whose `USER` is such a uid is refused here, before the first provision: the Sandbox Image (the Harness, and the
    // Sandbox Effector when it names no image of its own), the User Container's image and the Sandbox Effector's own
    // image. A registry ref's `USER` is not read (ADR-0037), and nor is the uid of a `USER` given by name: the
    // provision reads each such uid off the pod. A rootful daemon runs as root, so the other uids change nothing
    // there.
    const builtKey = (url: string): string | undefined => {
      const dir = contexts.find((c: CarriedImage) => c.url === url)?.dir;
      return dir && contextDigests.get(dir);
    };
    for (const d of docker) {
      if (d.access !== "rootless") continue;
      const seats: Array<{ key: string | undefined; image: string; seat: string }> = [
        {
          key: d.image === undefined ? (fallback ? "default" : undefined) : builtKey(d.image),
          image: "Sandbox Image",
          seat: "the Harness",
        },
        ...(d.userImage !== undefined
          ? [{ key: builtKey(d.userImage), image: "User Container's image", seat: "the User Container" }]
          : []),
        ...(d.effectorImage !== undefined
          ? [{ key: builtKey(d.effectorImage), image: "Sandbox Effector's image", seat: "the Sandbox Effector" }]
          : []),
      ];
      for (const { key, image, seat } of seats) {
        const user = key !== undefined ? converged.sandboxUser[key] : undefined;
        if (user === undefined || !isDockerdUser(user)) continue;
        activity(
          io,
          `refusing: workflow "${d.workflow}"${onMachine(d.path)} has a workspace() with rootless Docker access, and its ` +
            `${image} declares \`USER ${user}\`, a uid of the Docker daemon (${DOCKERD_UIDS_TEXT}): root in a ` +
            `container of the daemon could then read and change the files of ${seat} on a volume that they share. ` +
            "Give the image a USER that is not one of these uids (ADR-0085).",
        );
        return 1;
      }
    }
  } else {
    activity(io, "sandbox images: skipped (no registered Machine composes a Sandbox)");
  }

  // --- secrets -----------------------------------------------------------------------------------
  // Idempotence: the token + signing key persist across re-runs (live Sandboxes bear tokens the
  // key signed — ADR-0013), minted only on first converge.
  const secret = await kube.getJson<KubeObject & { data?: Record<string, string> }>({
    kind: "secret",
    name: "jr2-instance",
    namespace,
    ...ctx,
  });
  const keep = (key: string, mint: () => string): string =>
    secret?.data?.[key] ? Buffer.from(secret.data[key], "base64").toString("utf8") : mint();
  const instanceToken = keep("JR2_INSTANCE_TOKEN", () => randomBytes(24).toString("hex"));
  // The publish token (ADR-0069): publishing an Assembly imports code into the process that holds
  // the ServiceAccount, so it costs what deploying an image cost — cluster write access. It lives
  // here beside the Instance token, and the publish below reads it from THIS Secret alone: no env
  // var, flag or `--url` path can supply it, so an ingress-exposed Instance exposes no publish door.
  const publishToken = keep("JR2_PUBLISH_TOKEN", () => randomBytes(24).toString("hex"));
  const signingKey = keep("JR2_SIGNING_KEY", () => randomBytes(32).toString("base64"));
  const secretData: Record<string, string> = {
    JR2_INSTANCE_TOKEN: instanceToken,
    JR2_PUBLISH_TOKEN: publishToken,
    JR2_SIGNING_KEY: signingKey,
  };
  // The named Caller tokens (ADR-0078): each declared name keeps the value its Secret holds, and a
  // name with none gets one now. The Orchestrator gets only their digests. Read here and written
  // with the instance objects below, so a converge that stops before the apply writes no value.
  const callerTokens = await planCallerTokens(kube, Object.keys(config.callers?.tokens ?? {}), namespace, ctx);
  // The Instance Harness Custodian's credentials are not here (ADR-0076): its control token and
  // its secret Stand-ins ride its own Secret (`INSTANCE_HARNESS_CREDENTIALS`), whose Stand-ins its
  // Harness container mounts — so it must never be this one.
  // Git tokens (ADR-0051, ADR-0068): each entry's token, from `.env`, goes into that entry's own clone
  // Secret (`jr2-git-<hash>`, Flux's key names), which the cache agent reads — never into this
  // Secret, the Orchestrator's env. The Orchestrator names the Secret on a Repo and holds no git token.
  // Only when a registered Machine composes a Sandbox: nothing else clones.
  const gitClone = carried.composesSandbox ? gitCloneSecretsOf(config.git?.credentials ?? [], (n) => io.env[n]) : [];
  for (const s of gitClone) activity(io, `git.credentials "${s.match}": clone Secret ${s.name}`);

  // The HARNESS containers' env — a separate Secret (ADR-0013): Agent code executes where these
  // land, so the Instance token/signing key above must be unreachable from it. Values declared in
  // config (usually read off process.env/.env) materialize here (ADR-0019). The provider key does
  // NOT: it is a held secret (ADR-0059), and the Agent can read everything in this Secret.
  const harnessEnvData: Record<string, string> = {};
  for (const v of config.harness?.env ?? []) if (v.value !== undefined) harnessEnvData[v.name] = v.value;

  // Preflight referenced-but-unmanaged Secrets: turn the CreateContainerConfigError hang into an
  // immediate, named error (ADR-0019). Sealed/External Secrets ride this seam untouched. The read
  // keeps each one's key NAMES (never a value), which the held-secret rules check for a model key.
  const envFromKeys = new Map<string, string[]>();
  for (const ref of config.harness?.envFrom ?? []) {
    const refName = ref.secretRef?.name ?? ref.configMapRef?.name;
    if (!refName) continue;
    const kind = ref.secretRef ? "secret" : "configmap";
    const found = await kube.getJson<KubeObject & { data?: Record<string, string> }>({
      kind,
      name: refName,
      namespace,
      ...ctx,
    });
    if (!found && kind === "secret") {
      throw new Error(
        `harness.envFrom references Secret "${refName}", which does not exist in namespace "${namespace}" — ` +
          `create it first: kubectl -n ${namespace} create secret generic ${refName} --from-literal=KEY=...`,
      );
    }
    envFromKeys.set(`${kind}/${refName}`, Object.keys(found?.data ?? {}));
  }

  // --- private-CA bundle (ADR-0020): read HERE, host-side — the in-cluster config eval never
  // touches the file (the path may not exist there); consumers get the ConfigMap.
  const caPem = await readCaBundle(root, config);

  // --- secrets (ADR-0059, ADR-0068): resolved HERE, host-side, where `.env` exists --------------
  // R10: a Secret an entry references must exist with its key. Read once per Secret — each key's
  // NAME, the LENGTH of its value, and a keyed digest of it, never the value — for both
  // placements. The length is ADR-0068's: an Effect secret shorter than 8 characters is refused
  // wherever its value is kept (ADR-0068). The digest goes into the template digest of each
  // long-lived pod that reads the value once at start — the Instance Harness's Custodian and the
  // Instance Effector — so a value edited in the user's Secret rolls them at the next `jr2 up`.
  const referenced = new Map<string, Map<string, number> | undefined>();
  const valueDigests = new Map<string, string>();
  // The plain sha-256 of each stored value, for a `token` Hook's secret alone (ADR-0078): the door
  // compares a delivery's token with it, so it cannot be keyed as `valueDigests` are.
  const valueShas = new Map<string, string>();
  for (const entry of config.secrets ?? []) {
    const ref = entry.valueFrom?.secretKeyRef.name;
    if (ref === undefined || referenced.has(ref)) continue;
    const found = await kube.getJson<KubeObject & { data?: Record<string, string> }>({
      kind: "secret",
      name: ref,
      namespace,
      ...ctx,
    });
    referenced.set(
      ref,
      found ? new Map(Object.entries(found.data ?? {}).map(([k, b64]) => [k, storedValueLength(b64)])) : undefined,
    );
    for (const [k, b64] of Object.entries(found?.data ?? {})) {
      valueDigests.set(`${ref}/${k}`, storedValueDigest(Buffer.from(signingKey, "base64"), ref, k, b64));
      valueShas.set(`${ref}/${k}`, storedValueSha256(b64));
    }
  }
  const valueDigest = (secret: string, key: string) => valueDigests.get(`${secret}/${key}`);
  const secretKeys = (secret: string) => {
    const keys = referenced.get(secret);
    return keys && [...keys.keys()];
  };
  const valueLength = (secret: string, key: string) => referenced.get(secret)?.get(key);
  // Where each secret goes (ADR-0059, ADR-0068): read off the list and what names it, never
  // declared — each Harness pod gets the Held secrets something in it names, the Instance Effector
  // what its Effects name. The walk's refusals ran above; a `valueFrom` the user's Secrets do not
  // hold is refused here, before the instance objects are applied.
  const placements = secretPlacementsOf(config, placementWalk, { secretKeys, valueLength });
  for (const line of placements.report) activity(io, line);
  for (const warning of placements.warnings) activity(io, `warning: ${warning}`);
  // Rootful Docker access (ADR-0085): what Workspace code can do in such a Sandbox, from the placements just read.
  for (const line of rootfulWarnings(docker, placements)) activity(io, line);
  // The `token` Hooks' digests (ADR-0078): the sha-256 of each value, which the Orchestrator mounts
  // in `jr2-hook-digests`. The value itself never leaves this host or the user's Secret.
  const hookDigests: Record<string, string> = {};
  for (const t of placements.hookTokens) {
    const digest = "value" in t ? callerTokenDigest(t.value) : valueShas.get(`${t.secret}/${t.key}`);
    if (digest !== undefined) hookDigests[t.name] = digest;
  }
  const held = await resolveHeld(io, kube, {
    pods: placements.held,
    claimed: placements.claimed,
    config,
    name,
    namespace,
    ctx,
    envFromKeys,
    secretKeys,
    // Every bound Agent's model, and every model an Open body allows a Chart's own Agents (ADR-0070).
    models: carried.models,
    caBundle: caPem,
  });

  // The admission policy of Docker access (ADR-0085), in the Kata case, before any pod of a pair: the namespace admits
  // a privileged container on jr2's RuntimeClass, and jr2's policy denies one without it.
  // One line when it passes, as each layer says what it proved (ADR-0019).
  if (docker.length > 0 && isolation?.case === "kata") {
    await checkDockerGuard(kube, { namespace, ...ctx });
    activity(
      io,
      `docker: ${SANDBOX_PRIVILEGED_POLICY} is in force: a server-side dry run of a Sandbox pod with the daemon's ` +
        `privileged container on ${KATA_RUNTIME_CLASS} was admitted, and one of the same pod with no RuntimeClass was ` +
        "denied by it (ADR-0085)",
    );
  }
  // --- the converged facts (ADR-0001, ADR-0059, ADR-0068, ADR-0084): computed here, applied with the Instance -------
  // The facts of each Workspace in the operator's format, and the Secret of each container that holds a value. The
  // refusals that read no cluster (an Egress entry, a command's secret) ran in the Instance check, before anything was
  // built or applied; the one that needs the Isolation case (Docker access outside the VM case) is here, after the
  // trial pod, before anything of the Instance is written. The push Secrets are known after their resolution below,
  // and the ConfigMap is computed again then with them; nothing else in it changes.
  let convergedInputOf: ((pushSecrets: ReadonlyMap<string, string>) => ConvergedInput) | undefined;
  let convergedClusterCidrs: string[] = [];
  // The cluster's ranges (ADR-0084): each Custodian's `proxy` refuses them, and the Repo cache's policy excludes them.
  // The Instance Custodian is needed for a Menu-only Agent's Harness, and for an Effect placed in the Instance Effector or
  // a Hook that needs it: the Instance Effector is a container of that pod, never a pod of its own (ADR-0031, ADR-0068).
  const instanceCustodian = carried.instanceHarness !== undefined || placements.instance !== undefined;
  if (carried.composesSandbox || instanceCustodian) {
    try {
      const serviceCidrs = await kube.listJson<{ spec?: { cidrs?: unknown } }>({ kind: "servicecidrs", ...ctx });
      const nodes = allNodes.length > 0 ? allNodes : await kube.listJson<NodeObject>({ kind: "node", ...ctx });
      convergedClusterCidrs = clusterCidrsOf(nodes as never, serviceCidrs);
    } catch (err) {
      if (!(err instanceof ConvergedRefusal)) throw err;
      activity(io, `refusing: ${err.message}`);
      return 1;
    }
  }
  if (carried.composesSandbox) {
    const clusterCidrs = convergedClusterCidrs;
    const builtKeyOf = (url: string): string | undefined => {
      const dir = contexts.find((c: CarriedImage) => c.url === url)?.dir;
      return dir && contextDigests.get(dir);
    };
    const imageOf = (image: string | undefined): ResolvedImageRef => {
      const key = image === undefined ? "default" : builtKeyOf(image);
      if (key !== undefined && converged.sandbox[key] !== undefined) {
        return { ref: converged.sandbox[key]!, fallbackUser: converged.sandboxUser[key] === "" };
      }
      // The stock Sandbox Image declares `USER 1000` (deploy/sandbox/Dockerfile); a registry ref's `USER` is not read
      // (ADR-0037).
      return { ref: image ?? refs.sandbox, fallbackUser: false };
    };
    const effectValues = Object.fromEntries(
      (config.secrets ?? []).flatMap((e) => (e.value !== undefined ? [[e.name, e.value] as const] : [])),
    );
    const caseOf = isolation ?? keptIsolation;
    convergedInputOf = (pushSecrets) => ({
      assembly: assembly.hash,
      config: { ...config, sandbox: sandboxPlacement },
      walk: placementWalk,
      sizes,
      placements,
      heldManifest: held.manifest,
      heldValues: held.values,
      kit: {
        harness: refs.harness,
        proxy: refs.proxy,
        effector: refs.effector,
        guest: refs.guest,
        ...(converged.dockerd !== undefined ? { dockerd: converged.dockerd } : {}),
      },
      commands: KIT_COMMANDS,
      image: imageOf,
      orchestrator: {
        // The listener for Harnesses (ADR-0058), never the API port: each Harness dials it with mutual TLS.
        address: `${ORCHESTRATOR_SERVICE}.${namespace}.svc:${HARNESS_LISTENER_PORT}`,
        podLabels: { app: ORCHESTRATOR_SERVICE, [LABEL_INSTANCE]: name },
      },
      isolation: caseOf?.case === "kata" ? { case: "vm", runtimeClass: caseOf.runtimeClass } : { case: "node" },
      priorityClass: priorityClassNames(config.priorityClasses).sandbox,
      ...(caPem !== undefined ? { trust: CA_CONFIGMAP } : {}),
      pushSecrets,
      clusterCidrs,
      harnessConfig: JSON.parse(harnessConfigJson(config.harness, config.mcp)) as Record<string, unknown>,
      effectValues,
    });
    try {
      const { converged: facts } = convergedOf(convergedInputOf(new Map()));
      convergedJson(facts);
      activity(
        io,
        `converged: ${Object.keys(facts.workspaces).length} Workspace(s) of Assembly ${assembly.hash}; the cluster's ` +
          `ranges ${clusterCidrs.join(", ")}`,
      );
    } catch (err) {
      if (!(err instanceof ConvergedRefusal)) throw err;
      activity(io, `refusing: ${err.message}`);
      return 1;
    }
  }

  // --- provider preflight (ADR-0019, ADR-0059) -----------------------------------------------------
  // SEAM (part 2): the check pod is made as a Custodian is made, a `proxy` container and a check container, and it
  // runs here, before anything that the Instance or the cluster reads is written. The check pod of the old design was
  // on slot 1 of the Fence's VLANs, through the Instance's Envoy Custodian, which this Kit does not deploy, so this
  // converge checks no model and no MCP server's list. It says so in one line, as `--skip-provider-preflight` does
  // (ADR-0019: the skip is never silent).
  const checkPods = checkPodsOf({ ...config, sandbox: sandboxPlacement }, placementWalk, held.objects.pods);
  const unchecked = [
    ...new Set(checkPods.flatMap((p) => p.providers.flatMap((v) => v.models))),
    ...new Set(checkPods.flatMap((p) => p.mcp.map((m) => `mcp server ${m.server}`))),
  ];
  if (unchecked.length > 0) {
    activity(
      io,
      `warning: provider preflight: not run${values["skip-provider-preflight"] === true ? " (--skip-provider-preflight)" : ""}` +
        ` — this converge checks none of ${unchecked.join(", ")}; a model that does not work fails in a run, as agent.fault`,
    );
  }

  // --- the Fence (ADR-0084): the namespace's policies, before the first pod of any pair ------------
  // Each pod that runs Workspace code gets no traffic, and each Custodian no connection in, but what the
  // policies of its pair admit; the operator writes those. So a Sandbox or a Command pod whose pair policy
  // is not there yet reaches nothing. Applied at each converge, after every refusal of the Instance's own inputs
  // (a converge that is refused writes nothing of the Instance) and before the operator and the instance List, so
  // they are in force before any pod that they select can start. `jr2 up` installs no CNI.
  activity(
    io,
    `fence: applying the namespace's NetworkPolicies ${POLICY_DENY_WORKSPACE_CODE}, ${POLICY_DENY_CUSTODIAN}, ` +
      `${POLICY_CUSTODIAN_FROM_ORCHESTRATOR} and ${POLICY_ORCHESTRATOR}`,
  );
  await kube.apply({ manifest: namespacePolicies({ name, namespace }), ...ctx });
  // The check of the Fence (ADR-0084): a short pod of the role `sandbox`, where a Sandbox runs, dials each target that
  // the ADR lists, and one answer refuses the converge, naming the CNI. After the trial pod of the Isolation case
  // (ADR-0085), so the pod runs on jr2's RuntimeClass in the VM case. Its program is `jr2-probe fence`, of the Harness
  // image. It has no Custodian beside it yet (fence-check.ts says what that leaves unchecked).
  if (carried.composesSandbox) {
    const caseNow = isolation ?? keptIsolation;
    const fence = await checkFence(kube, {
      namespace,
      instance: name,
      image: refs.harness,
      ...(caseNow?.case === "kata" ? { runtimeClass: caseNow.runtimeClass } : {}),
      ...(sandboxPlacement !== undefined ? { placement: sandboxPlacement } : {}),
      ...ctx,
    });
    if (fence.holds === true) {
      activity(
        io,
        `fence: holds — a pod of the role sandbox reached none of ${fence.seen.length} targets ` +
          "(the metadata address, the API server, the cluster DNS, public IPv4 and IPv6 on TCP and UDP), from its first " +
          "instant and for 5 s (ADR-0084)",
      );
    } else if (fence.holds === false) {
      activity(io, fenceRefusal(fence));
      return 1;
    } else {
      activity(
        io,
        `refusing: the check of the Fence did not run to its end: ${fence.why}. jr2 does not converge a Sandbox ` +
          "while the Fence is not shown to hold (ADR-0084).",
      );
      return 1;
    }
  }

  // --- operator (per-cluster, shared): after the provider preflight ------------------------------
  if (config.operator?.manage === false) {
    activity(
      io,
      "operator: skipped (operator.manage: false — run the controller loop yourself)" +
        (operatorImage !== undefined
          ? `; its image ${operatorImage} still reads the Sandbox nodes and runs the trial pods (ADR-0085)`
          : ""),
    );
  } else {
    const image = operatorImage!;
    const existing = await kube.getJson({
      kind: "deployment",
      name: OPERATOR_DEPLOYMENT,
      namespace: OPERATOR_NAMESPACE,
      ...ctx,
    });
    const deployed = existing?.metadata.labels?.[LABEL_VERSION];
    if (deployed && compareVersions(deployed, KIT_VERSION) > 0) {
      activity(io, `operator: leaving v${deployed} (newer than this kit's v${KIT_VERSION} — never downgraded)`);
    } else {
      activity(io, `operator: applying v${KIT_VERSION} (${image})${deployed ? ` over v${deployed}` : ""}`);
      await kube.apply({
        manifest: await operatorManifest(image, priorityClassNames(config.priorityClasses).control),
        ...ctx,
      });
      await kube.label({
        kind: "deployment",
        name: OPERATOR_DEPLOYMENT,
        namespace: OPERATOR_NAMESPACE,
        labels: { [LABEL_VERSION]: KIT_VERSION },
        ...ctx,
      });
      await awaitRollout(kube, {
        name: OPERATOR_DEPLOYMENT,
        namespace: OPERATOR_NAMESPACE,
        selector: OPERATOR_SELECTOR,
        ...ctx,
      });
      // Sound for every layer now that EVERY tag is a content address (ADR-0038): a source edit
      // moves the ref, which moves the pod template, which rolls. The old hole — kit dev pinning a
      // static `:local` tag, so a rebuild left the template identical and nothing rolled — closed
      // with the `images` block that created it.
      await verifyRunningImage(io, kube, {
        layer: "operator",
        namespace: OPERATOR_NAMESPACE,
        selector: OPERATOR_SELECTOR,
        image,
        ...ctx,
      });
    }
  }

  // --- the lifecycle controller (ADR-0001, ADR-0019): after the provider preflight, with the operator -------------
  // agent-sandbox, which jr2 installs or uses as another owner's, and jr2's admission policy beside it, which refuses a
  // second pod for a Sandbox (ADR-0021). Each converge applies the policy, so a newer Kit applies its version.
  if (sandboxPlan !== undefined) {
    await installAgentSandbox(kube, sandboxPlan, {
      manifest: sandboxManifest!,
      ...(config.kitRegistry ? { kitRegistry: config.kitRegistry } : {}),
      ...ctx,
      log: (line) => activity(io, line),
    });
    await applySandboxPolicies(kube, { ...ctx, log: (line) => activity(io, line) });
  }

  // --- git over ssh: where the key comes from (ADR-0019, ADR-0047) -------------------------------
  // Runs BEFORE the apply, because a missing key source is a converge that must not start, and the
  // notice it hands back is owed to the END of the converge — a generated key is dead until a human
  // registers it, and by then this line has scrolled away.
  const gitSsh = await ensureGitSsh(io, kube, config, carried.repos, namespace, ctx, values.yes === true);

  // --- push credentials (ADR-0051): one Secret per git.credentials entry, never per pod ----
  // After the deploy keys exist (a generated one included), before anything else is applied: a
  // static Binding whose entry cannot push is refused here.
  const gitPush = await resolveGitPush(
    io,
    kube,
    config,
    placements.sandbox,
    namespace,
    ctx,
    Buffer.from(signingKey, "base64"),
  );

  // --- dispatch preflight (ADR-0071): each foreign target's door, from the host ------------------
  await preflightDispatch(io, carried.effects);

  // --- apply + rollout ---------------------------------------------------------------------------
  // The trust ConfigMap first, and server-side: every pod that mounts it must find it. With no
  // `caBundle` no pod mounts it, and a `jr2-ca` that an earlier converge applied goes (ADR-0020).
  const trust = trustObject({ name, namespace, caBundle: caPem });
  if (trust) await kube.apply({ manifest: trust, serverSide: true, ...ctx });
  else await kube.deleteObject({ kind: "configmap", name: CA_CONFIGMAP, namespace, ...ctx });
  // The Instance Custodian's keys (ADR-0058): made at its first converge and kept, so a converge that changes nothing
  // of it rolls nothing. The Orchestrator pins the Harness's public key.
  let custodianKeys: { harness: string; effector: string } | undefined;
  if (instanceCustodian) {
    const read = async (secret: string, key: string): Promise<string | undefined> => {
      const found = await kube.getJson<KubeObject & { data?: Record<string, string> }>({
        kind: "secret",
        name: secret,
        namespace,
        ...ctx,
      });
      const b64 = found?.data?.[key];
      return b64 === undefined ? undefined : Buffer.from(b64, "base64").toString("utf8");
    };
    custodianKeys = {
      harness: (await read(INSTANCE_CUSTODIAN_HARNESS_SECRET, HARNESS_KEY_FILE)) ?? newCustodianKey(),
      effector: (await read(INSTANCE_CUSTODIAN_EFFECTOR_SECRET, EFFECTOR_KEY_FILE)) ?? newCustodianKey(),
    };
  }
  const instanceList = instanceObjects({
    name,
    namespace,
    stateVolume: volumePlan.size,
    image: refs.orchestrator,
    secretData,
    callerTokens: callerTokens.values,
    hookDigests,
    harnessEnvData,
    harness: config.harness,
    ...(config.mcp ? { mcp: config.mcp } : {}),
    held: held.objects,
    // The Secret of each Workspace's `proxy` is the converged facts' (below), and the Instance Custodian's is its
    // own: each one has one writer.
    convergedPods: new Set([
      ...(convergedInputOf !== undefined
        ? placementWalk.workspaces.map((w) => workspaceHeldPod({ workflow: w.workflow, route: w.pod.route }))
        : []),
      ...(custodianKeys !== undefined ? ["instance"] : []),
    ]),
    // The Instance Custodian's Harness, only when a Menu-only Agent's Turn runs there: an https URL, as the
    // Orchestrator's Harness client takes it (ADR-0058).
    ...(custodianKeys !== undefined && carried.instanceHarness !== undefined
      ? {
          instanceHarness: {
            address: `https://${instanceCustodianHost(namespace)}:8443`,
            key: rawPublicKeyOf(custodianKeys.harness),
          },
        }
      : {}),
    // Its Effector, only when an Effect is placed there or a Hook needs it (ADR-0068).
    ...(custodianKeys !== undefined && placements.instance !== undefined
      ? {
          instanceEffector: {
            address: `${instanceCustodianHost(namespace)}:8444`,
            key: rawPublicKeyOf(custodianKeys.effector),
          },
        }
      : {}),
    imageRefs: converged,
    ...(config.priorityClasses ? { priorityClasses: config.priorityClasses } : {}),
    gitPush,
    gitClone,
    ...(isolation !== undefined
      ? {
          isolation:
            isolation.case === "kata"
              ? { case: "kata" as const, runtimeClass: isolation.runtimeClass }
              : { case: "node" as const },
        }
      : keptIsolation !== undefined
        ? { isolation: keptIsolation }
        : {}),
  });
  activity(io, `orchestrator: applying (image ${refs.orchestrator})`);
  await kube.apply({ manifest: instanceList, warn: (line) => activity(io, line), ...ctx });
  // After the apply, so the line names a value that exists. It works only when the Orchestrator has
  // loaded its digest, which the publish below waits for (ADR-0078); `converged` says so.
  for (const n of callerTokens.made) {
    activity(
      io,
      `caller token "${n}": made — \`jr2 caller token ${n}\` prints it, and it works when \`jr2 up\` says converged`,
    );
  }
  // A name that the config no longer declares loses its Secret, so its value stops working
  // (ADR-0078). Its digest went with the digests Secret above.
  for (const n of callerTokens.undeclared) {
    await kube.deleteObject({ kind: "secret", name: callerTokenSecret(n), namespace, ...ctx });
    activity(io, `caller token "${n}": deleted — callers.tokens no longer declares it`);
  }
  // An entry whose clone Secret this converge did not write loses it: a dropped entry, a token
  // unset, or nothing left that clones.
  const cloneSecrets = new Set(gitClone.map((s) => s.name));
  for (const secret of await kube.listJson<KubeObject>({
    kind: "secret",
    selector: LABEL_GIT_CLONE,
    namespace,
    ...ctx,
  })) {
    if (cloneSecrets.has(secret.metadata.name)) continue;
    await kube.deleteObject({ kind: "secret", name: secret.metadata.name, namespace, ...ctx });
  }
  // An entry whose push Secret this converge did not write loses it: a dropped entry, a token
  // unset, or no push left anywhere.
  const pushSecrets = new Set(gitPush.secrets.map((s) => s.name));
  for (const secret of await kube.listJson<KubeObject>({
    kind: "secret",
    selector: LABEL_GIT_PUSH,
    namespace,
    ...ctx,
  })) {
    if (pushSecrets.has(secret.metadata.name)) continue;
    await kube.deleteObject({ kind: "secret", name: secret.metadata.name, namespace, ...ctx });
  }
  // A pod's literal values go when it holds none any more, or when the pod is gone; with no secret
  // held anywhere, the leaves go too. The CA stays (`jr2-held-ca`), so a later converge that holds
  // one again issues leaves under the same CA.
  const literalPods = new Set(held.objects.pods.filter((p) => Object.keys(p.values).length).map((p) => p.pod));
  const stale = await kube.listJson<KubeObject>({ kind: "secret", selector: LABEL_HELD_POD, namespace, ...ctx });
  for (const secret of stale) {
    if (literalPods.has(secret.metadata.labels?.[LABEL_HELD_POD] ?? "")) continue;
    await kube.deleteObject({ kind: "secret", name: secret.metadata.name, namespace, ...ctx });
  }
  if (!held.objects.ca) {
    await kube.deleteObject({ kind: "secret", name: HELD_TLS_SECRET, namespace, ...ctx });
  }

  // --- the converged ConfigMap and the containers' Secrets (ADR-0001, ADR-0059, ADR-0068) --------------------------
  // The Secrets first: the operator mounts each one that the ConfigMap names. The ConfigMap is immutable, and its name
  // is the Assembly's: a ConfigMap of this name with other facts (a change of jr2.config.ts with no change of a
  // Machine) is made again. A Secret that no kept ConfigMap names goes.
  if (convergedInputOf !== undefined) {
    const pushByMatch = new Map(gitPush.manifest.entries.map((e) => [e.match, e.secret] as const));
    const { converged: facts, secrets: containerSecrets } = convergedOf(convergedInputOf(pushByMatch));
    if (containerSecrets.length > 0) {
      await kube.apply({
        manifest: JSON.stringify({
          apiVersion: "v1",
          kind: "List",
          items: containerSecrets.map((secret) => containerSecretObject({ name, namespace, secret })),
        }),
        warn: (line) => activity(io, line),
        ...ctx,
      });
    }
    const cmName = convergedName(assembly.hash);
    const cm = convergedConfigMap({ name, namespace, converged: facts });
    const text = (cm.data as Record<string, string>)[CONVERGED_KEY];
    const found = await kube.getJson<KubeObject & { data?: Record<string, string> }>({
      kind: "configmap",
      name: cmName,
      namespace,
      ...ctx,
    });
    if (found?.data?.[CONVERGED_KEY] !== text) {
      if (found !== undefined) {
        activity(io, `converged: ${cmName} holds other facts of the same Assembly; making it again`);
        await kube.deleteObject({ kind: "configmap", name: cmName, namespace, wait: true, ...ctx });
      }
      if ((await kube.create({ manifest: JSON.stringify(cm), ...ctx })) === "exists") {
        throw new Error(`${cmName} was made again by another writer while this converge made it; run jr2 up again`);
      }
    }
    activity(io, `converged: ${cmName} (${containerSecrets.length} container Secret(s))`);
    const kept = new Set<string>();
    for (const c of await kube.listJson<KubeObject & { data?: Record<string, string> }>({
      kind: "configmap",
      selector: LABEL_CONVERGED,
      namespace,
      ...ctx,
    })) {
      if (!c.metadata.name.startsWith(CONVERGED_PREFIX)) continue;
      try {
        const ws = (JSON.parse(c.data?.[CONVERGED_KEY] ?? "{}") as { workspaces?: Record<string, unknown> }).workspaces;
        for (const id of Object.keys(ws ?? {})) kept.add(id);
      } catch {
        // A ConfigMap that does not parse keeps nothing; the operator refuses it too.
      }
    }
    for (const id of Object.keys(facts.workspaces)) kept.add(id);
    for (const secret of await kube.listJson<KubeObject>({
      kind: "secret",
      selector: LABEL_PLACEMENT_SECRET,
      namespace,
      ...ctx,
    })) {
      if (kept.has(secret.metadata.labels?.[LABEL_PLACEMENT_SECRET] ?? "")) continue;
      await kube.deleteObject({ kind: "secret", name: secret.metadata.name, namespace, ...ctx });
    }
  }

  activity(io, "orchestrator: waiting for rollout");
  await awaitRollout(kube, {
    name: ORCHESTRATOR_SERVICE,
    namespace,
    selector: `app=${ORCHESTRATOR_SERVICE}`,
    ...ctx,
  });
  await verifyRunningImage(io, kube, {
    layer: "orchestrator",
    namespace,
    selector: `app=${ORCHESTRATOR_SERVICE}`,
    image: refs.orchestrator,
    ...ctx,
  });

  // --- the Repo cache (ADR-0051, ADR-0084) -----------------------------------------------------------------------
  // The Instance's cache, one pod with a volume (`jr2-repo-cache`), for an Instance whose Machines compose a Sandbox.
  // Its objects are the operator's for the same Shape (repo-cache.ts). Its config names each entry's clone Secrets,
  // never a value. Then each Repo that a registered Machine binds is stated to it with `probe`, by `kubectl exec`
  // with the rights of the person who runs `jr2 up`: the cache clones only a stated Repo, and a Repo it cannot reach
  // is said here, not at the first run. `jr2 up` writes nothing on a node (ADR-0019).
  if (carried.composesSandbox) {
    const cacheLabels = { "app.kubernetes.io/part-of": "jr2", [LABEL_INSTANCE]: name };
    const written = new Set(gitClone.map((c) => c.name));
    const credentials: RepoCacheCredential[] = (config.git?.credentials ?? []).map((e) => ({
      match: e.match,
      ...(written.has(gitTokenSecretName(e.match)) ? { tokenSecret: gitTokenSecretName(e.match) } : {}),
      ...(e.sshKey !== undefined ? { sshSecret: e.sshKey } : {}),
    }));
    const credentialSecrets = [
      ...new Set(credentials.flatMap((c) => [c.tokenSecret, c.sshSecret].filter((n): n is string => !!n))),
    ];
    activity(io, `repo cache: applying ${REPO_CACHE} (image ${refs["repo-cache"]})`);
    await kube.apply({
      manifest: JSON.stringify({
        apiVersion: "v1",
        kind: "List",
        items: [
          repoCacheConfigMap({ namespace, labels: cacheLabels, credentials }),
          ...repoCacheObjects({
            namespace,
            image: refs["repo-cache"],
            labels: cacheLabels,
            credentialSecrets,
          }),
        ],
      }),
      ...ctx,
    });
    await kube.waitRollout({ kind: "statefulset", name: REPO_CACHE, namespace, timeoutSeconds: 300, ...ctx });
    const bound = [
      ...new Set(
        placementWalk.workspaces.flatMap((w) =>
          Object.values(w.pod.bindings).filter((u): u is string => typeof u === "string"),
        ),
      ),
    ].sort();
    if (bound.length > 0) {
      const res = await kube.execIn({
        namespace,
        pod: `${REPO_CACHE}-0`,
        container: "cache",
        argv: repoCacheProbeArgv(bound),
        timeoutSeconds: 300,
        ...ctx,
      });
      const lines = probeLines(res.stdout);
      const unreached = bound.filter((url) => lines.find((l) => l.url === url)?.ok !== true);
      for (const url of bound) {
        const line = lines.find((l) => l.url === url);
        if (line?.ok) activity(io, `repo cache: ${url} reaches`);
        else {
          activity(
            io,
            `warning: repo cache: ${url} does not reach: ${line?.error ?? `no answer (exit ${res.code})`} — a run that ` +
              "clones it fails at provision until it reaches and jr2 up runs again (ADR-0051)",
          );
        }
      }
      // Each one fails: said loudly, because then no run of this Instance that clones can start. The cache's egress is
      // open on the network, and its dial guard refuses a private address, such as one of the cluster's pod or Service
      // ranges, for a host that the config does not name exactly, as each Custodian's does (ADR-0051, ADR-0059).
      if (unreached.length === bound.length) {
        activity(
          io,
          `warning: repo cache: no bound Repo reaches the Repo cache (${unreached.length} of ${bound.length} do not) — ` +
            "every run that clones fails at provision. A remote at a private address, such as one of the cluster's pod or " +
            `Service ranges (${convergedClusterCidrs.join(", ")}), reaches only when the config names its host exactly: ` +
            "the cache's dial guard refuses each other private address (ADR-0051, ADR-0059)",
        );
      }
    }
  }

  // --- the Instance Custodian (ADR-0031, ADR-0058, ADR-0059, ADR-0068) ----------------------------------------------
  // A Menu-only Agent's Turn runs on the Instance Custodian's Harness, which is converged here when a carried definition
  // declares `workspace: "none"`, or a Chart wrapper's Open body allows it (ADR-0070). Its `proxy` holds the model and
  // MCP keys of those Agents alone. Its `effector` container is the Instance Effector: an `http` Effect with no Worktree
  // file, an `mcp` Effect, a `mac` Hook's check and a Hook kind's follow-up run there, with the secrets they name.
  if (custodianKeys !== undefined) {
    const menuOnly = [...new Set(agents.filter((a) => a.definition.workspace === "none").map((a) => a.name))];
    // A Chart wrapper whose Open body allows "none" needs it too: a Chart's own Agent may be Menu-only (ADR-0070).
    const noneWrappers = workflows
      .filter((w) => partsOf([w.machine]).openBodies.some((b) => b.declaration.allows.workspace.includes("none")))
      .map((w) => w.name);
    const why = [
      ...(menuOnly.length
        ? [`${menuOnly.join(", ")} declare${menuOnly.length === 1 ? "s" : ""} workspace: "none"`]
        : []),
      ...(noneWrappers.length
        ? [
            `chart wrapper${noneWrappers.length === 1 ? "" : "s"} ${noneWrappers.map((n) => `"${n}"`).join(", ")} allow${noneWrappers.length === 1 ? "s" : ""} workspace: "none"`,
          ]
        : []),
    ];
    const effectorPlan = placements.instance;
    if (effectorPlan !== undefined) {
      const names = effectorPlan.secrets.map((s) => `\`${s.name}\``).join(", ") || "none";
      const serves = [...effectorPlan.effects, ...effectorPlan.hooks.map((h) => `hook ${h}`)].join(", ");
      why.push(`the Instance Effector serves ${serves}`);
      activity(
        io,
        `instance effector: converging (${serves}; secrets ${names}; grace ${effectorGraceSeconds(effectorPlan)}s)`,
      );
    } else {
      activity(io, "instance effector: none (no Effect is placed there, and no Hook needs it)");
    }
    activity(io, `instance custodian: needed (${why.join("; ")})`);
    const part = heldPartOf(
      { config, placements, heldManifest: held.manifest, heldValues: held.values },
      {
        pod: "instance",
        where: "the Instance Custodian",
        granted: [],
        models: [...(carried.instanceHarness?.models ?? [])],
        mcp: [...(placementWalk.instanceHarness?.servers ?? [])],
      },
    );
    const signing = Buffer.from(signingKey, "base64");
    const orchestratorKey = placementKey(signing, "instance").publicKey;
    const harnessJson = harnessConfigJson(config.harness, config.mcp);
    const custodianInput = {
      name,
      namespace,
      images: { harness: refs.harness, proxy: refs.proxy, effector: refs.effector },
      probes: {
        harness: KIT_COMMANDS.harness.probe,
        proxy: KIT_COMMANDS.proxy.probe,
        effector: KIT_COMMANDS.effector.probe,
      },
      orchestratorKey,
      orchestratorAddress: `${ORCHESTRATOR_SERVICE}.${namespace}.svc:${HARNESS_LISTENER_PORT}`,
      keys: custodianKeys,
      proxy: { held: part.held, targets: part.targets, harnessHeld: part.harnessHeld },
      harnessJson,
      ...(effectorPlan !== undefined
        ? {
            effector: effectorPlan,
            graceSeconds: effectorGraceSeconds(effectorPlan),
            effectorDigest: effectorDigest(signing, effectorPlan, rawPublicKeyOf(custodianKeys.effector), valueDigest),
          }
        : {}),
      clusterCidrs: convergedClusterCidrs,
      trust: caPem !== undefined,
      priorityClass: priorityClassNames(config.priorityClasses).control,
    };
    // The pod reads each input once at its start: a digest of them, keyed, so that a value changed rolls it and the
    // annotation tells nothing of a value.
    const literalDigests = Object.entries({ ...(part.secret?.data ?? {}), ...(placements.instance?.values ?? {}) })
      .map(([k, v]) => `${k}=${createHmac("sha256", signing).update(v).digest("hex")}`)
      .sort();
    const refDigests = part.held
      .filter((h) => h.secret !== part.secret?.name)
      .map((h) => valueDigest(h.secret, h.key) ?? "")
      .concat(
        (placements.instance?.secrets ?? []).flatMap((s) =>
          s.source.kind === "secret" ? [valueDigest(s.source.secret, s.source.key) ?? ""] : [],
        ),
      );
    const digest = createHmac("sha256", signing)
      .update(JSON.stringify([custodianInput, literalDigests, refDigests]))
      .digest("hex")
      .slice(0, 32);
    if (part.secret !== undefined) {
      await kube.apply({
        manifest: JSON.stringify(containerSecretObject({ name, namespace, secret: part.secret })),
        warn: (line) => activity(io, line),
        ...ctx,
      });
    }
    activity(
      io,
      `instance custodian: applying ${INSTANCE_CUSTODIAN} (proxy holds ${part.held.map((h) => h.name).join(", ") || "nothing"})`,
    );
    await kube.apply({
      manifest: instanceCustodianObjects({ ...custodianInput, digest }),
      warn: (line) => activity(io, line),
      ...ctx,
    });
    await kube.waitRollout({ kind: "statefulset", name: INSTANCE_CUSTODIAN, namespace, timeoutSeconds: 300, ...ctx });
  } else {
    activity(io, "instance effector: none (no Effect is placed there, and no Hook needs it)");
    for (const [kind, n] of [
      ["statefulset", INSTANCE_CUSTODIAN],
      ["service", INSTANCE_CUSTODIAN],
      ["configmap", INSTANCE_CUSTODIAN],
      ["secret", INSTANCE_CUSTODIAN_HARNESS_SECRET],
      ["secret", INSTANCE_CUSTODIAN_EFFECTOR_SECRET],
    ] as const) {
      await kube.deleteObject({ kind, name: n, namespace, ...ctx });
    }
  }

  // --- the Assembly (ADR-0069): published last of the layers, before the sweep -------------------
  // After every layer, because the door's checks are true only once the cluster work is done: the
  // image map names every `file:` digest, the Secrets exist, and the rollout above put the Kit
  // version the Assembly names in front of the door. A refusal leaves the previous Assembly
  // current, and the converge fails before the sweep, so nothing it still needs is collected.
  const published = await publishAssembly(io, {
    namespace,
    ctx,
    assembly,
    token: publishToken,
    force: values.force === true,
    mounts: mountedDigests((JSON.parse(instanceList) as { items: KubeObject[] }).items),
  });
  if (!published) return 1;

  await reportOlderWorkspaces(io, kube, namespace, ctx, converged);
  await sweepAfterConverge(io, { build, kube, context, ctx, converged, previous });
  noteDeferred(io, carried.repos);
  activity(io, `converged — \`jr2 run <workflow>\` when ready`);
  // LAST, after the success line (ADR-0047): the converge succeeded and the Repos still cannot be
  // fetched, so the one thing left to do belongs at the bottom of the scroll, not in the middle.
  for (const notice of gitSsh) reportGeneratedKey(io, notice);
  return 0;
}

/**
 * Every image ref one converge resolved. The Orchestrator reads `harness`/`custodian`/`sandbox` from
 * the mounted map (`ImageRefs`); `operator` and `orchestrator` ride the same JSON because the record `jr2 up` diffs
 * must cover every image it builds, and one map is what keeps the record it diffs and the map pods
 * read from ever disagreeing (ADR-0038).
 *
 * `sandboxUser` is the same map's answer to a question a provision cannot ask: an image that
 * declares no `USER` runs as uid 1000 with `HOME=/home/jr2` on an emptyDir (ADR-0037), and only the
 * host that BUILT the image can see which case it is (`docker inspect` at converge is free; the
 * cluster has no such reach). So the fact travels with the ref, in the same JSON, under the same key:
 * `""` means "declares none — apply the fallback", a non-empty value is the declared user, and an
 * ABSENT key means unknown, which is the only honest reading for an image jr2 did not build. A
 * registry ref is exactly that absent case by construction — it is never built,
 * never inspected, never in this map — so it runs as whatever its own `USER` says, and one that
 * would run as root fails the Harness container's `runAsNonRoot` at provision.
 *
 * `sandboxUserContext` is another such answer (ADR-0062): the image user's context folder
 * (`<home>/.pi/agent`) when the image has it as a real folder, `""` when it has none. The pod
 * mounts that folder of the image again, read-only; an absent key mounts nothing.
 */
type ConvergedImages = ImageRefs & {
  operator?: string;
  orchestrator?: string;
  /** Each Kit image this converge deploys, by its name (ADR-0038): the record that a later converge's build skip reads,
   * and a root of the sweep (ADR-0039), which keeps each ref a nested object of the map names. The top-level keys
   * stay for their readers: the Orchestrator reads `harness` and `custodian`. */
  kit?: Partial<Record<KitImageName, string>>;
  sandboxUser: Record<string, string>;
  sandboxUserContext: Record<string, string>;
};

/** The map the LAST converge recorded, off the Orchestrator Deployment's annotation. Anything
 * unreadable (absent, hand-edited, a foreign shape) reads as "no record", which costs a rebuild —
 * the safe direction, since the alternative is skipping a build the cluster needs. */
function previousImages(orch?: KubeObject): Partial<ConvergedImages> | undefined {
  const raw = orch?.metadata.annotations?.[ANNOTATION_IMAGES];
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ConvergedImages>;
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Every ref one image map names, flattened — the kit's own plus each Sandbox Image. */
function mapRefs(map: Partial<ConvergedImages>): string[] {
  return [
    map.harness,
    map.custodian,
    map.operator,
    map.orchestrator,
    map.dockerd,
    ...Object.values(map.kit ?? {}),
    ...Object.values(map.sandbox ?? {}),
  ].filter((ref): ref is string => typeof ref === "string");
}

/** What `GET /assembly` answers (ADR-0069), read loosely: this is the CLI's view of the door.
 * `mounts` is the digest of each object the process reads through a mount (`MountsView`). */
type AssemblyView = {
  current?: { hash?: string; kitVersion?: string } | null;
  mounts?: Record<string, string>;
  standing?: StandingView[];
};

/**
 * The key of each `file:` Sandbox Image context (ADR-0037, ADR-0049, ADR-0069): the digest of its
 * copy in the staged Assembly at `stagedDir`, by the host directory the walk named. A context the
 * Assembly does not carry is refused by name: a `file:` URL that names no folder, or a folder the
 * Instance's install leaves out, is checkable HERE and nowhere later, since the pod only ever
 * resolves a digest.
 */
async function stagedContextDigests(stagedDir: string, root: string, dirs: string[]): Promise<Map<string, string>> {
  const digests = new Map<string, string>();
  for (const dir of new Set(dirs)) {
    const copy = await stagedCopyOf(stagedDir, root, dir);
    const shown = relative(root, dir).startsWith("..") ? dir : relative(root, dir);
    if (copy === undefined) {
      throw new Error(
        `the Sandbox Image context ${shown} is not in the staged Assembly — a \`workspace()\` names its image with ` +
          '`import.meta.resolve("./<dir>")`, so that directory must exist beside the Machine\'s own module and ' +
          "travel with it: check that it exists, and that the package's `files:` list keeps it (ADR-0037/0049, ADR-0069)",
      );
    }
    digests.set(dir, await imageContextDigest(copy));
  }
  return digests;
}

/** What `PUT /assembly` answers, read loosely: the 200 body, or a refusal with its report. */
type PublishBody = {
  hash?: string;
  workflows?: string[];
  unchanged?: boolean;
  error?: string;
  report?: string[];
  kitVersion?: unknown;
  /** Each standing Workflow's state after the publish (ADR-0017). */
  standing?: StandingView[];
};

/**
 * Publish the staged Assembly to the running Orchestrator (ADR-0069), over a port-forward of its
 * Service, as `resolveTarget` reaches it. `GET /assembly` first: when the current Assembly is this
 * one, at this Kit version, nothing is sent, so a steady-state converge publishes nothing. Then
 * `PUT /assembly` with the publish token from the Instance Secret — never from the environment.
 * Before the PUT, it waits until the Orchestrator reads the mounted ConfigMaps and the digests
 * Secrets this converge wrote (`awaitMounts`). When nothing is sent, it still waits for the digests
 * Secrets, so that `converged` means a Caller token or Hook secret that this converge wrote works.
 * `--force` sends the PUT even when the hashes agree; the door answers `unchanged` and replaces
 * nothing, because the hash names the bytes it already holds.
 *
 * Returns false after it has said why, when the door refused: the previous Assembly is still
 * current, and the converge fails.
 */
async function publishAssembly(
  io: Io,
  opts: {
    namespace: string;
    ctx: { context?: string };
    assembly: { hash: string; kitVersion: string; workflows: string[]; tar: Buffer };
    token: string;
    force: boolean;
    /** The digest of each mounted object this converge applied, by name (`mountedDigests`). */
    mounts: Record<string, string>;
  },
): Promise<boolean> {
  const { namespace, ctx, assembly, token, force } = opts;
  const fetchImpl = io.fetch ?? globalThis.fetch;
  const fwd = await (io.kube ?? kubectlKube).portForward({
    namespace,
    service: ORCHESTRATOR_SERVICE,
    port: ORCHESTRATOR_PORT,
    ...ctx,
  });
  try {
    const base = fwd.url.replace(/\/+$/, "");
    const view = async (): Promise<AssemblyView> => {
      const seen = await fetchImpl(`${base}/assembly`);
      if (!seen.ok) throw new Error(`the Orchestrator answered GET /assembly with HTTP ${seen.status}`);
      return (await seen.json()) as AssemblyView;
    };
    const first = await view();
    const current = first.current ?? null;
    const skip = !force && current?.hash === assembly.hash && current.kitVersion === assembly.kitVersion;
    // The mounts first (ADR-0069): the door checks a `file:` digest against `jr2-images`, and a
    // provision after the converge reads `jr2-held`. With no publish, only the digests Secrets
    // (ADR-0078): a token that this converge wrote works only when the Orchestrator holds its digest.
    const waited = await awaitMounts(io, {
      seen: first,
      view,
      want: skip ? digestSecretsOf(opts.mounts) : opts.mounts,
      prefix: "assembly",
    });
    if (waited.stale.length) {
      const tokens = Object.keys(digestSecretsOf(opts.mounts)).some((n) => waited.stale.includes(n));
      const consequence = [
        ...(skip ? [] : ["nothing was published, and the previous Assembly is still current"]),
        ...(tokens ? ["a Caller token or Hook secret that this converge wrote does not work yet"] : []),
      ];
      activity(io, `refusing: ${staleLine(waited.stale)}; ${consequence.join("; ")}. Run \`jr2 up\` again`);
      return false;
    }
    if (skip) {
      activity(io, `assembly: ${assembly.hash} (current — publish skipped)`);
      for (const s of Array.isArray(waited.seen.standing) ? waited.seen.standing : []) activity(io, standingLine(s));
      return true;
    }
    activity(
      io,
      `assembly: publishing ${assembly.hash} (${current?.hash ? `current is ${current.hash}` : "no current Assembly"})` +
        (force ? " (--force)" : ""),
    );
    const res = await fetchImpl(`${base}/assembly`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/x-tar",
        "jr2-kit-version": assembly.kitVersion,
        "jr2-assembly-hash": assembly.hash,
      },
      body: new Uint8Array(assembly.tar),
    });
    const body = (await res.json().catch(() => ({}))) as PublishBody;
    if (res.ok) {
      const names = body.workflows ?? assembly.workflows;
      activity(
        io,
        `assembly: ${body.hash ?? assembly.hash} is current${body.unchanged ? " (unchanged)" : ""} — ` +
          `workflows: ${names.join(", ") || "(none)"}`,
      );
      // Each standing Workflow's state after the publish (ADR-0017), from the publish's answer.
      for (const st of Array.isArray(body.standing) ? body.standing : []) activity(io, standingLine(st));
      return true;
    }
    const report = body.report ?? [];
    activity(
      io,
      `refusing: the Orchestrator refused Assembly ${assembly.hash} (HTTP ${res.status}): ` +
        `${body.error ?? "no reason given"}` +
        (res.status >= 500 ? "" : " — the previous Assembly is still current"),
    );
    for (const line of report) activity(io, `  ${line}`);
    return false;
  } finally {
    fwd.close();
  }
}

/**
 * Collect (ADR-0039) — and only here, at the end of a converge that fully succeeded: the annotation
 * is applied and every rollout is verified, which is the moment the root set moved, and moving the
 * root set is precisely what makes the previous generation garbage. A converge that threw never
 * reaches this line, so a failed run sweeps nothing.
 *
 * The keep set gets two additions on top of the cluster's own roots. `extraKeep` is what THIS
 * converge resolved — recorded in the map and running in the pods this function's callers just
 * verified, but named explicitly so a read that raced the apply cannot make a fresh image look
 * unreachable. `grace` is the map this converge REPLACED, and it is node-only: the `jr2-images`
 * ConfigMap reaches a Sandbox through a kubelet propagation window, so for one more round a
 * provision can still ask a node for a ref the new map no longer names. The host has no such
 * window — nothing is ever provisioned from it — so it is swept aggressively.
 *
 * A failure here is a WARNING. The instance is converged, which is what `up` promised; disk is not
 * that promise, and the next `jr2 up` or `jr2 gc` collects whatever this run could not.
 */
async function sweepAfterConverge(
  io: Io,
  opts: {
    build: BuildPort;
    kube: KubeAdmin;
    context: string;
    ctx: { context?: string };
    converged: ConvergedImages;
    previous?: Partial<ConvergedImages>;
  },
): Promise<void> {
  const { build, kube, context, ctx, converged, previous } = opts;
  try {
    await sweepImages({
      io,
      build,
      kube,
      context,
      ctx,
      // The map carries every ref this converge resolved, the Orchestrator's own Kit ref included
      // (ADR-0069), so it is the whole of what this converge adds to the keep set.
      extraKeep: mapRefs(converged),
      grace: previous ? mapRefs(previous) : [],
    });
  } catch (err) {
    activity(io, `images: sweep skipped (${err instanceof Error ? err.message : err}) — the converge stands`);
  }
}

/**
 * Held secrets, resolved (ADR-0059): the rules (`heldSecretsOf`, over the names some pod claims, fed
 * what only the cluster knows), each pod's own manifest, values and Custodian config, the
 * per-Instance CA (kept, or minted on first need), one leaf per bound target (reused while it still
 * fits), and the trust bundles. Narrated one line per secret — its name, its hosts, its source — and
 * never a value.
 */
async function resolveHeld(
  io: Io,
  kube: KubeAdmin,
  opts: {
    /** Each Harness pod and the names it holds (`secretPlacementsOf`). */
    pods: readonly HeldPodPlan[];
    claimed: ReadonlySet<string>;
    config: JR2Config;
    name: string;
    namespace: string;
    ctx: { context?: string };
    envFromKeys: Map<string, string[]>;
    /** R10's read of the user's Secrets: key NAMES, never values. */
    secretKeys: (secret: string) => readonly string[] | undefined;
    models: string[];
    /** The user's `caBundle` (ADR-0020): trusted upstream, and by the Harness beside the jr2 CA. */
    caBundle?: string;
  },
): Promise<{
  objects: HeldObjects;
  bundles?: { extra: string; bundle: string; upstream: string };
  /** The normalized Held secrets and their literal values: the converged ConfigMap's source. */
  manifest: HeldManifest;
  values: Record<string, string>;
}> {
  const { config, namespace, ctx } = opts;
  type Data = KubeObject & { data?: Record<string, string> };
  const decode = (data: Record<string, string> | undefined, key: string): string | undefined =>
    data?.[key] === undefined ? undefined : Buffer.from(data[key], "base64").toString("utf8");

  const { manifest, values, warnings } = heldSecretsOf(config, opts.claimed, {
    envFromKeys: opts.envFromKeys,
    secretKeys: opts.secretKeys,
    models: opts.models,
  });
  for (const warning of warnings) activity(io, `warning: ${warning}`);
  const r14 = envFromHeldRefusal(config, manifest, opts.envFromKeys);
  if (r14) throw new Error(r14);
  // Each pod's own: the bindings of the names it holds and their literal values. Its Custodian's
  // files are rendered by whoever makes the pod — here for the Instance Harness alone; the
  // Orchestrator at provision for a Sandbox, from the same manifest (ADR-0059).
  // Its Egress list (ADR-0084) joins what the placement read with the hosts its Held secrets are
  // bound to: each is an Intercepted host, which needs no entry. A bound or SSH Repo host that the
  // Fence cannot carry gets no rule, and a warning.
  const ranges = fenceRangesOf(config.fence);
  // The secrets the Custodian holds for the pod's Sandbox Effector (ADR-0068) are bindings of the same
  // manifest, after the Harness's own; their hosts are in the Egress parts already (`effector`).
  const pods: HeldPodObjects[] = opts.pods.map((plan) => {
    const secrets = manifest.secrets.filter((b) => plan.names.includes(b.name));
    const parts = { ...plan.egress, held: secrets.flatMap((b) => b.hosts) };
    for (const warning of uncarriedHosts(plan.label, parts, ranges)) activity(io, `warning: ${warning}`);
    const egress = egressRulesOf(parts, ranges);
    activity(io, `${plan.label}: Egress list ${egressText(egress)}`);
    const own: HeldManifest = { version: 1, secrets: [...secrets, ...(plan.effector?.bindings ?? [])], egress };
    const literals = Object.fromEntries([
      ...secrets.filter((b) => b.source.kind === "literal").map((b) => [b.name, values[b.name] as string]),
      ...Object.entries(plan.effector?.values ?? {}),
    ]);
    return { pod: plan.pod, manifest: own, values: literals };
  });
  if (manifest.secrets.length === 0) return { objects: { pods, leaves: {} }, manifest, values };
  for (const s of manifest.secrets) {
    const where = s.hosts.map((h) => (h.port === 443 ? h.host : `${h.host}:${h.port}`)).join(", ");
    const source = s.source.kind === "literal" ? "literal" : `secret ${s.source.secret}/${s.source.key}`;
    activity(io, `held secret ${s.name} → ${where} (${source})`);
  }

  // The CA: kept whenever the cluster holds a usable one — a live pod's Harness trusts it from its
  // start, so a leaf a restarted Custodian reads must still chain to it. A human rotates it by
  // deleting the Secret.
  const stored = await kube.getJson<Data>({ kind: "secret", name: HELD_CA_SECRET, namespace, ...ctx });
  const kept = { cert: decode(stored?.data, "ca.crt") ?? "", key: decode(stored?.data, "ca.key") ?? "" };
  const ca: Pem = stored && caFits(kept) ? kept : issueCa(opts.name);
  if (ca !== kept) activity(io, `held secrets: minted the Instance's CA into ${HELD_CA_SECRET}`);

  const tls = await kube.getJson<Data>({ kind: "secret", name: HELD_TLS_SECRET, namespace, ...ctx });
  const leaves: Record<string, Pem> = {};
  const leafOf = (host: string, stem: string): void => {
    if (leaves[stem]) return;
    const existing = { cert: decode(tls?.data, `${stem}.crt`) ?? "", key: decode(tls?.data, `${stem}.key`) ?? "" };
    leaves[stem] = leafFits(existing, ca, host) ? existing : issueLeaf(ca, host);
  };
  for (const s of manifest.secrets) for (const h of s.hosts) leafOf(h.host, h.leaf);
  return { objects: { pods, ca, leaves }, bundles: trustBundles(ca.cert, opts.caBundle), manifest, values };
}

/**
 * R14 (ADR-0059): a held secret's name that is also a key of a Secret `harness.envFrom` loads. The
 * Stand-ins are files, not env (ADR-0076), so no Stand-in hides that key: the Secret's real value
 * would reach the Harness container's env under the held secret's own name, and the Harness uses a
 * held secret but never holds it. The key is compared as the kubelet writes it, `prefix` first.
 * The message names the Secret, the key and the held secret, and never a value. Exported for its
 * test.
 */
export function envFromHeldRefusal(
  config: JR2Config,
  manifest: HeldManifest,
  envFromKeys: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  const held = new Set(manifest.secrets.map((s) => s.name));
  for (const [i, ref] of (config.harness?.envFrom ?? []).entries()) {
    const secret = ref.secretRef?.name;
    if (secret === undefined) continue;
    for (const key of envFromKeys.get(`secret/${secret}`) ?? []) {
      const name = (ref.prefix ?? "") + key;
      if (!held.has(name)) continue;
      return (
        `harness.envFrom[${i}] loads Secret "${secret}", whose key "${key}" is the env var ${name} — and ${name} is ` +
        `a held secret. Its Stand-in is a file, so nothing hides that key, and its value would reach the ` +
        `Harness's env. Drop the key from Secret "${secret}", or rename the held secret (ADR-0059, R14)`
      );
    }
  }
  return undefined;
}

/** The one delivery failure that is a configuration error rather than a docker one (ADR-0019). */
function undeliverable(context: string): Error {
  return new Error(
    `context ${context} is not a kind cluster and no \`registry\` is configured — ` +
      `set \`registry\` in jr2.config.ts (from env) so the image can be pushed (ADR-0019)`,
  );
}

/**
 * Report live workspaces still on an image this converge did not resolve — and NEVER re-image one
 * (ADR-0038). Provision is create-if-absent, so a running Sandbox keeps the image its CR was
 * created with; replacing the pod would take the worktrees and unpushed commits with it, which is
 * precisely the Continuity break ADR-0021 exists to report rather than cause. Informational, so a
 * failed look (no RBAC) degrades to a warning: this must never fail a converge that already
 * succeeded. A Sandbox kind that the cluster does not know counts as no Sandbox, with no line: jr2
 * installs agent-sandbox only for an Instance with a Workspace (ADR-0001), so each converge of an
 * Instance with none meets that cluster.
 */
async function reportOlderWorkspaces(
  io: Io,
  kube: KubeAdmin,
  namespace: string,
  ctx: { context?: string },
  converged: ConvergedImages,
): Promise<void> {
  const current = new Set([converged.harness, ...Object.values(converged.sandbox)]);
  try {
    const sandboxes = await kube.listJson<{
      metadata: { name: string };
      spec?: { podTemplate?: { spec?: { containers?: Array<{ name: string; image?: string }> } } };
    }>({
      kind: "sandboxes.agents.x-k8s.io",
      namespace,
      ...ctx,
    });
    const imageOf = (s: (typeof sandboxes)[number]) =>
      s.spec?.podTemplate?.spec?.containers?.find((c) => c.name === "harness")?.image;
    const older = sandboxes.filter((s) => imageOf(s) && !current.has(imageOf(s)!));
    if (older.length === 0) return;
    const byImage = new Map<string, number>();
    for (const s of older) byImage.set(imageOf(s)!, (byImage.get(imageOf(s)!) ?? 0) + 1);
    for (const [image, count] of byImage) {
      activity(io, `${count} running workspace(s) keep \`${image}\` — delete those runs to re-image them`);
    }
    activity(io, `  new workspaces use the refs this converge resolved`);
  } catch (err) {
    if (isMissingResourceType(err)) return;
    activity(io, `workspaces: could not be listed (${err instanceof Error ? err.message : err}) — not re-imaged`);
  }
}

/**
 * One rollout wait, with the pods' own words in front of kubectl's verdict when it fails
 * (ADR-0046). Every layer waits through here, because every layer was equally blind: `kubectl
 * rollout status` reports `timed out waiting for the condition` and drops the line that says why,
 * so the user went and read the pods by hand — the step this deletes.
 *
 * A WRAPPER rather than a fatter `waitRollout`, so the port keeps saying one thing (wait for this
 * workload) and the diagnosis is driven through the same injected KubeAdmin the tests fake:
 * evidence gathering that hid inside the kubectl port could never be exercised without a cluster.
 */
async function awaitRollout(kube: KubeAdmin, target: RolloutTarget): Promise<void> {
  const { kind, name, namespace, context, timeoutSeconds } = target;
  try {
    await kube.waitRollout({
      ...(kind ? { kind } : {}),
      name,
      namespace,
      ...(context ? { context } : {}),
      ...(timeoutSeconds ? { timeoutSeconds } : {}),
    });
  } catch (err) {
    throw await rolloutFailure(kube, err, target);
  }
}

/**
 * Convergence is a claim about the CLUSTER, so it is checked against the cluster (ADR-0019): after
 * a rollout, the pod actually serving must carry the image this run intended. Without this, `up`
 * reported success off the content-hash label it had just written — and a Deployment whose pod
 * template never moved (stale image, no rollout) printed `converged` while running old code.
 *
 * Tag equality is the whole check, which is only sound because the tag IS the content address (see
 * `kitImageRefs`): on the `kind load` path a pod's `imageID` is containerd's manifest digest
 * under a rewritten `import-<date>` repo, comparable to nothing the host holds.
 */
async function verifyRunningImage(
  io: Io,
  kube: KubeAdmin,
  opts: { layer: string; namespace: string; selector: string; image: string; container?: string; context?: string },
): Promise<void> {
  const { layer, image, container, ...q } = opts;
  const pods = await kube.listJson<PodObject>({ kind: "pod", ...q });
  // Mid-termination pods from the outgoing ReplicaSet still carry the old image and are not the
  // thing serving — the question is what the cluster runs now, not what it is done running.
  const live = pods.filter((p) => !p.metadata.deletionTimestamp);
  // `container` narrows a multi-container pod to the one this layer's image claim is about
  // (the Instance Harness pod also carries the Custodian, which is not this check's business).
  const stale = live.filter((p) =>
    p.spec.containers.some((c) => (container === undefined || c.name === container) && c.image !== image),
  );
  if (stale.length > 0) {
    const carried = stale[0]!.spec.containers.map((c) => c.image).join(", ");
    throw new Error(
      `${layer}: rollout reported success, but the running pod carries ${carried} — expected ${image}. ` +
        `The cluster is serving code this converge did not deploy; ` +
        `\`kubectl -n ${opts.namespace} rollout restart deploy\` and re-run \`jr2 up\` to resolve it.`,
    );
  }
  if (live.length === 0) {
    activity(io, `${layer}: WARNING — rollout succeeded but no pod matched ${opts.selector} (nothing verified)`);
    return;
  }
  activity(io, `${layer}: verified — ${live.length} pod(s) running ${image}`);
}

type PodObject = {
  metadata: { name: string; deletionTimestamp?: string };
  spec: { containers: Array<{ name?: string; image: string }> };
};

/** What a converge that GENERATED a keypair owes its own last line (ADR-0047): the Secret it
 * landed in, the key nobody has registered yet, and the Repos that stay uncloneable until somebody
 * does. A supplied key produces none of this — it is registered already. */
type GitSshNotice = { secret: string; publicKey: string; urls: string[] };

/** What `jr2 up` writes for the push credentials (ADR-0051): each entry's Secret, its data base64, and
 * the manifest the provision reads. */
export type GitPushObjects = {
  secrets: Array<{ name: string; data: Record<string, string> }>;
  manifest: GitPushManifest;
};

/**
 * Each `git.credentials` entry's push Secret (ADR-0051), when any Workspace pushes: the
 * entry's token from `.env` (Flux's `username`/`password`), and the keys of the Secrets its
 * `sshKey`, `push.sshKey` and `sign` name, copied as data — base64 to base64, never decoded — so
 * one Secret holds what the entry pushes and signs with, and the provision names it on the Sandbox
 * of a push whose url the entry matches. An entry with nothing it can push with is not written,
 * and says why. A push on a slot the Machine binds to an https url whose entry's token is unset is
 * refused, with its fix. A key's Secret that is absent, or a signing key's, is a warning, not a
 * refusal: the Secret may be written after `jr2 up` (ADR-0047's prompt, a scenario, a human), and
 * the entry's Secret is written without that key, so the provision refuses the push that needs it
 * until the Secret exists and `jr2 up` runs again.
 */
async function resolveGitPush(
  io: Io,
  kube: KubeAdmin,
  config: JR2Config,
  sandbox: readonly SandboxEffectorPlan[],
  namespace: string,
  ctx: { context?: string },
  signingKey: Buffer,
): Promise<GitPushObjects> {
  const none: GitPushObjects = { secrets: [], manifest: { version: 1, entries: [] } };
  if (!sandbox.some((p) => p.pushes.length > 0)) return none;
  const { plans, skipped } = gitPushPlansOf(config.git?.credentials ?? [], (n) => io.env[n], signingKey);
  const read = new Map<string, Record<string, string> | undefined>();
  const dataOf = async (secret: string) => {
    if (!read.has(secret)) {
      const found = await kube.getJson<KubeObject & { data?: Record<string, string> }>({
        kind: "secret",
        name: secret,
        namespace,
        ...ctx,
      });
      read.set(secret, found ? (found.data ?? {}) : undefined);
    }
    return read.get(secret);
  };
  const out: GitPushObjects = { secrets: [], manifest: { version: 1, entries: [] } };
  for (const plan of plans) {
    const data: Record<string, string> = {};
    let sshMissing: string | undefined;
    let signMissing: string | undefined;
    // One warning per entry and cause: an absent Secret is missing every key it was to give.
    const warned = new Set<string>();
    for (const source of plan.sources) {
      if ("literal" in source) {
        data[source.key] = Buffer.from(source.literal).toString("base64");
        continue;
      }
      const held = await dataOf(source.from.secret);
      const value = held?.[source.from.key];
      if (value !== undefined) {
        data[source.key] = value;
        continue;
      }
      if (source.optional) continue;
      const why =
        held === undefined
          ? `the Secret "${source.from.secret}" does not exist in namespace ${namespace}`
          : `the Secret "${source.from.secret}" holds no key ${source.from.key}`;
      if (source.key.startsWith("sign.")) signMissing ??= why;
      else sshMissing ??= why;
      if (warned.has(why)) continue;
      warned.add(why);
      // Not a refusal: the Secret may be written later (a scenario writes it, a human creates it).
      // A push under the entry that needs it is refused at provision until `jr2 up` runs again.
      activity(
        io,
        `warning: git.credentials "${plan.entry.match}": ${why} — a push that needs it is refused at provision ` +
          "until it exists and jr2 up runs again (ADR-0051)",
      );
    }
    const entry = { ...plan.entry };
    if (sshMissing !== undefined) {
      entry.push = entry.push.filter((k) => k !== "ssh");
      for (const k of ["identity", "identity.pub", "known_hosts"]) delete data[k];
    }
    if (signMissing !== undefined) {
      delete entry.sign;
      for (const k of ["sign.identity", "sign.private.asc"]) delete data[k];
      const json = JSON.parse(Buffer.from(data["entry.json"]!, "base64").toString("utf8")) as Record<string, unknown>;
      delete json.sign;
      data["entry.json"] = Buffer.from(JSON.stringify({ ...json, push: entry.push })).toString("base64");
    } else if (sshMissing !== undefined) {
      const json = JSON.parse(Buffer.from(data["entry.json"]!, "base64").toString("utf8")) as Record<string, unknown>;
      data["entry.json"] = Buffer.from(JSON.stringify({ ...json, push: entry.push })).toString("base64");
    }
    if (entry.push.length === 0) continue;
    // The token itself is `password` (ADR-0068): the Effector of the Custodian mounts the push Secret at
    // `@git/<name>/` and spends the token on the push, so no Stand-in of it is in the Secret, and no token
    // Secret of its own is written: the Effector is no longer behind a Custodian that swaps it.
    if (plan.token !== undefined) data[GIT_PUSH_KEYS.password] = Buffer.from(plan.token).toString("base64");
    out.secrets.push({ name: entry.secret, data });
    out.manifest.entries.push(entry);
    activity(
      io,
      `git.credentials "${entry.match}": push Secret ${entry.secret} — pushes over ` +
        `${entry.push.map((k) => (k === "ssh" ? "ssh" : "https")).join(" and ")}` +
        `${entry.sign ? `; signs with ${entry.sign}` : ""}`,
    );
  }
  for (const [match, why] of skipped) activity(io, `git.credentials "${match}": ${why}`);
  // A slot the Machine binds to an https url: its token's value is known now. An unset one is
  // refused, with the fix, as the clone's token is.
  for (const plan of sandbox) {
    for (const push of plan.pushes) {
      if (push.url === undefined || push.match === undefined) continue;
      if (repoIdentity(push.url).scheme === "ssh") continue;
      const placed = out.manifest.entries.find((e) => e.match === push.match);
      const why = skipped.get(push.match);
      if (!placed?.push.includes("token") && why !== undefined) {
        throw new Error(
          `${plan.label}: the push of Repo Slot "${push.slot}" (${push.url}): git.credentials entry ` +
            `"${push.match}" cannot push — ${why} (ADR-0051)`,
        );
      }
    }
  }
  return out;
}

/** Where the git ssh key comes from — the three sources ADR-0047 offers, as a pick. */
type GitSshSource = { kind: "generate" } | { kind: "file"; path: string } | { kind: "paste" };

/**
 * A BOUND ssh url needs a deploy key the CLUSTER holds, and the USER chooses which one
 * (ADR-0047, ADR-0051). The key lives in the Secret the url's `git.credentials` entry names as its
 * `sshKey` — the scaffold's wildcard names `jr2-git-ssh`; an entry may name any — and this asks
 * once per such Secret that does not exist yet, listing the urls it will serve. The sources are
 * ADR-0047's three: a fresh in-cluster deploy keypair (recommended, listed first, and the only
 * thing `--yes` will ever take), a local key — the `~/.ssh` candidates plus a path typed in — or
 * one pasted with echo off. Declining bails, as before: the cache agent would only fail on an
 * unauthenticated clone later. An ssh url whose entry names no `sshKey` — or that matches no
 * entry — is warned once and not asked about: its cache clone will fail unless the host allows
 * anonymous ssh, and the fix is a config line, not a key.
 *
 * ADR-0019's flat "personal keys never enter a cluster" is demoted to a DEFAULT, not deleted: a git
 * host allows one deploy key on exactly one repo, so the invariant charged a multi-repo instance N
 * registrations and pushed users into hand-rolled Secrets anyway. jr2 still never lifts a personal
 * key silently — only by this explicit, warned pick, and never from a flag (`--yes` generates; the
 * scripted supplied-key path is `kubectl create secret generic <name> --from-file=identity=…`).
 *
 * Per-run ssh urls are not seen here: they are the run's input, first met at attach (ADR-0051).
 *
 * Returns the notices generated keypairs owe the end of the converge; a supplied key returns none.
 */
async function ensureGitSsh(
  io: Io,
  kube: KubeAdmin,
  config: JR2Config,
  repos: CarriedRepo[],
  namespace: string,
  ctx: { context?: string },
  yes: boolean,
): Promise<GitSshNotice[]> {
  const credentials = config.git?.credentials ?? [];
  const bySecret = new Map<string, string[]>();
  for (const repo of repos) {
    if (!isSshUrl(repo.url)) continue;
    const entry = matchCredential(repo.identity, credentials);
    if (entry?.sshKey === undefined) {
      activity(
        io,
        `${repo.url} is an ssh url and no git.credentials entry names a key for it — its cache clone will fail ` +
          "unless the host allows anonymous ssh",
      );
      continue;
    }
    bySecret.set(entry.sshKey, [...(bySecret.get(entry.sshKey) ?? []), repo.url]);
  }

  const notices: GitSshNotice[] = [];
  for (const [secret, urls] of bySecret) {
    if (await kube.getJson({ kind: "secret", name: secret, namespace, ...ctx })) continue;

    // Non-interactive is GENERATE, always (ADR-0047): the dangerous option is never a default, so
    // there is nothing to ask and nothing a script can silently answer with a personal key.
    const source: GitSshSource | undefined = yes
      ? { kind: "generate" }
      : await chooseGitSshSource(io, secret, urls, namespace);
    if (!source) {
      throw new Error(
        `${urls.join(", ")} bind over ssh and need the "${secret}" Secret — re-run and pick a key source, create ` +
          `the Secret yourself (kubectl -n ${namespace} create secret generic ${secret} --from-file=identity=<path>), ` +
          "or bind the urls over https (+ a token in git.credentials)",
      );
    }

    if (source.kind === "generate") {
      const { privateKey, publicKey } = await (io.sshKeygen ?? sshKeygen)();
      await applyGitSshSecret(io, kube, namespace, ctx, secret, privateKey, publicKey);
      activity(io, `generated deploy key ${sshFingerprint(publicKey)} — register this PUBLIC key (read access):`);
      activity(io, `  ${publicKey.trim()}`);
      // The pause sits exactly where the user must act anyway (ADR-0047): the printed key is useless
      // until it is registered, and the cache agent's first clone of every one of these Repos will
      // fail until it is. `--yes` has nobody to wait for.
      if (!yes) {
        await promptLine(io, `register this public key with your git host, then press enter to continue: `);
      }
      notices.push({ secret, publicKey: publicKey.trim(), urls });
      continue;
    }

    // A key the USER handed over. Read it, derive the public half, and refuse a passphrase-protected
    // one BEFORE anything is applied (ADR-0047) — the in-cluster clone runs unattended and can
    // answer no passphrase, and storing a decrypted copy would strip protection the user chose to
    // have.
    const where = source.kind === "file" ? source.path : "the pasted key";
    const privateKey =
      source.kind === "file"
        ? await readSuppliedKey(source.path)
        : await readSecretInput(io, `paste the private key (input hidden), ending with its -----END … ----- line:`);
    if (privateKey.trim() === "") {
      throw new Error(`no key was read from ${where} — nothing was applied; re-run \`jr2 up\` to pick a key source`);
    }
    let publicKey: string;
    try {
      publicKey = await (io.sshPublicKey ?? sshPublicKey)(privateKey);
    } catch (err) {
      throw new Error(`refusing the key from ${where}: ${err instanceof Error ? err.message : err}`);
    }
    await applyGitSshSecret(io, kube, namespace, ctx, secret, privateKey, publicKey);
    // The FINGERPRINT, never the material — not the private half, and not the public one either:
    // this key is the user's own, and its public half identifies them wherever it is registered.
    activity(io, `git ssh: "${secret}" applied from ${where} — ${sshFingerprint(publicKey)}`);
  }
  return notices;
}

/** The choice itself, warning first (ADR-0047): a Secret is not a vault, and the two supplied-key
 * options differ from the generated one in exactly how much a reader of it gets. */
async function chooseGitSshSource(
  io: Io,
  secret: string,
  urls: string[],
  namespace: string,
): Promise<GitSshSource | undefined> {
  const candidates = await discoverSshKeys(io);
  activity(
    io,
    `${urls.join(", ")} bind over ssh and the "${secret}" Secret their git.credentials entry names does not exist.`,
  );
  activity(io, `  whichever key you pick lands in a Secret in namespace "${namespace}" — readable by anyone with`);
  activity(io, `  Secret read there, and at rest in etcd. A deploy key leaks read access to the repos you`);
  activity(io, `  register it on; a personal key leaks everything it can reach.`);
  const options = [
    "generate a fresh in-cluster deploy keypair (recommended — one registration per repo)",
    ...candidates.map((path) => `use ${path}`),
    "use another local key (type a path)",
    "paste a private key (input hidden)",
  ];
  const pick = await chooseOrBail(io, `where should the git ssh key come from?`, options);
  // An out-of-range answer reads as a decline, not as a neighbouring option: this menu's entries
  // are not interchangeable, and bailing is the safe end of it.
  if (pick === undefined || pick < 0 || pick >= options.length) return undefined;
  if (pick === 0) return { kind: "generate" };
  if (pick <= candidates.length) return { kind: "file", path: candidates[pick - 1]! };
  if (pick === candidates.length + 1) {
    const typed = await promptLine(io, `path to the private key: `);
    return typed === "" ? undefined : { kind: "file", path: expandHome(io, typed) };
  }
  return { kind: "paste" };
}

/** The `~/.ssh` private keys to offer by name. A candidate is a plain file that is not a `.pub`
 * and whose first bytes are a PEM private-key header — cheaper and truer than a name convention
 * (`id_*` misses a key called `work`, and `known_hosts` is not a key however it is named). Only the
 * head is read: this directory also holds `known_hosts`, which can be large and is never a key. */
async function discoverSshKeys(io: Io): Promise<string[]> {
  const dir = join(io.env.HOME ?? homedir(), ".ssh");
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return []; // no ~/.ssh — the local-key options still stand, typed or pasted
  }
  const found: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || entry.name.endsWith(".pub")) continue;
    const path = join(dir, entry.name);
    let head = "";
    try {
      const fh = await open(path, "r");
      try {
        const buf = Buffer.alloc(64);
        const { bytesRead } = await fh.read(buf, 0, 64, 0);
        head = buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        await fh.close();
      }
    } catch {
      continue; // unreadable → not a candidate to offer
    }
    if (/^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(head)) found.push(path);
  }
  return found;
}

/** `~/…` as the shell would have expanded it, since this path is typed at jr2's prompt, not the
 * shell's — the one expansion a user reasonably expects to still work here. */
function expandHome(io: Io, path: string): string {
  return path.startsWith("~/") ? join(io.env.HOME ?? homedir(), path.slice(2)) : path;
}

/** Read a supplied key file, naming the path when it cannot be read — the alternative is a
 * ssh-keygen failure about a temp file the user never heard of. */
async function readSuppliedKey(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    throw new Error(`${path} is not readable (${err instanceof Error ? err.message : err}) — nothing was applied`);
  }
}

/** The Secret both key sources converge on, in Flux's key names (ADR-0051) so a Flux or Argo user's
 * existing Secret serves unchanged: `identity` is what the cache agent authenticates with,
 * `identity.pub` rides along so the cluster can say which key it holds without holding it up to a
 * human. Trailing newline enforced — ssh refuses a key file that lacks one. */
async function applyGitSshSecret(
  io: Io,
  kube: KubeAdmin,
  namespace: string,
  ctx: { context?: string },
  secret: string,
  privateKey: string,
  publicKey: string,
): Promise<void> {
  await kube.apply({
    manifest: JSON.stringify({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: secret, namespace },
      type: "Opaque",
      stringData: { identity: newlineTerminated(privateKey), "identity.pub": newlineTerminated(publicKey) },
    }),
    warn: (line) => activity(io, line),
    ...ctx,
  });
}

function newlineTerminated(s: string): string {
  return s.endsWith("\n") ? s : `${s}\n`;
}

/** OpenSSH's own fingerprint form (`SHA256:<unpadded base64>` of the wire blob), computed here
 * rather than shelled out for: it is a hash of the public half, so it needs no key on disk and no
 * subprocess to fake in tests. */
function sshFingerprint(publicKey: string): string {
  const blob = publicKey.trim().split(/\s+/)[1] ?? "";
  if (blob === "") return "SHA256:(unreadable)";
  return `SHA256:${createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64").replace(/=+$/, "")}`;
}

/** The last word of a converge that generated a keypair (ADR-0047): the key, what stays broken
 * until it is registered, and who fixes it — the cache agent, on its own (ADR-0048/0051), so nobody
 * re-runs `jr2 up` looking for a button. */
function reportGeneratedKey(io: Io, notice: GitSshNotice): void {
  activity(
    io,
    `git ssh: a deploy key was generated into "${notice.secret}" this converge and nothing has registered it yet:`,
  );
  activity(io, `  ${notice.publicKey}`);
  activity(io, `  until it is registered, ${notice.urls.join(", ")} will not sync (the Orchestrator serves anyway)`);
  activity(io, `  the cache agent retries on its own — \`jr2 status\` reports each Repo's last error per node`);
}

/** Generate an ed25519 keypair with ssh-keygen (no passphrase — it lives only in the Secret). */
async function sshKeygen(): Promise<{ privateKey: string; publicKey: string }> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "jr2-ssh-"));
  try {
    await promisify(execFile)("ssh-keygen", ["-t", "ed25519", "-N", "", "-C", "jr2-git-ssh", "-f", join(dir, "key")]);
    return {
      privateKey: await readFile(join(dir, "key"), "utf8"),
      publicKey: await readFile(join(dir, "key.pub"), "utf8"),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Derive `key.pub` from a supplied private key — and, in the same call, decide whether jr2 will
 * take it at all (ADR-0047). `-P ""` supplies an EMPTY passphrase, so an encrypted key fails here,
 * by name, before any Secret is applied; prompting for the passphrase and storing the decrypted
 * key would silently strip protection the user chose to have.
 *
 * The key is written to a private temp file because `ssh-keygen -y` reads a file, not stdin — mode
 * 0600 both because ssh-keygen refuses a group/world-readable key and because the material must not
 * be exposed on this host for the seconds it takes to read one line out of it.
 */
async function sshPublicKey(privateKey: string): Promise<string> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "jr2-ssh-"));
  const file = join(dir, "key");
  try {
    await writeFile(file, newlineTerminated(privateKey), { mode: 0o600 });
    try {
      const { stdout } = await promisify(execFile)("ssh-keygen", ["-y", "-P", "", "-f", file]);
      return newlineTerminated(stdout.trim());
    } catch (err) {
      const detail = `${(err as { stderr?: string }).stderr ?? (err instanceof Error ? err.message : "")}`.trim();
      if (/passphrase/i.test(detail)) {
        throw new Error(
          `it is passphrase-protected. The in-cluster clone runs unattended and cannot answer a passphrase, ` +
            `and jr2 will not store a decrypted copy — use an unencrypted key, or let jr2 generate a deploy key`,
        );
      }
      throw new Error(`ssh-keygen could not read it as a private key (${detail || "no output"})`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * `harness.caBundle` (ADR-0020): a path relative to the instance folder, read host-side by `up`
 * alone. Loud on a missing file — a silently absent CA turns up later as a TLS failure inside a
 * pod, the exact hang-shaped outcome preflights exist to prevent.
 */
async function readCaBundle(root: string, config: JR2Config): Promise<string | undefined> {
  if (!config.harness?.caBundle) return undefined;
  const path = join(root, config.harness.caBundle);
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new Error(
      `harness.caBundle names "${config.harness.caBundle}" but ${path} is not readable — ` +
        `the path is relative to the instance folder; commit the PEM bundle there (CA certs are public)`,
    );
  }
}

/**
 * The foreign dispatch preflight (ADR-0071): for each dispatch whose target is another
 * Orchestrator, `GET <origin>/workflows/<name>`, and the served door compared with the slot's
 * input schema (`doorCompat`, one direction). The route is open band (ADR-0014), so no token is
 * sent: the token is the Effector's to hold, and the host would otherwise carry it over a wire the
 * target may not secure. Every failure — no answer, a miss, a mismatch, a schema not compared — is a
 * WARNING, never a refusal: the other Instance may be down or publish later, and refusing here
 * would couple two Instances' publish order. A run of the dispatch answers what the door then says,
 * the token's refusal included.
 */
async function preflightDispatch(io: Io, effects: readonly CarriedEffect[]): Promise<void> {
  const fetchImpl = io.fetch ?? globalThis.fetch;
  const seen = new Set<string>();
  for (const e of effects) {
    if (e.kind !== "dispatch" || e.target === undefined) continue;
    const url = targetText({ target: e.target });
    const once = JSON.stringify([url, e.workflow, e.secrets, e.input ?? null]);
    if (seen.has(once)) continue;
    seen.add(once);
    const warn = (why: string) => activity(io, `warning: dispatch "${e.workflow}" at ${url}: ${why} (ADR-0071)`);
    let res: Response;
    try {
      // No redirect is followed: the Effector's dispatch client follows none, so a door that
      // redirects is one it never reaches.
      res = await fetchImpl(`${url}/workflows/${encodeURIComponent(e.workflow)}`, {
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      warn(
        `no answer from this host (${(err as Error).message}) — the other Instance may be down, or reached only ` +
          'from inside its cluster; while no door answers, the dispatch settles "unreachable"',
      );
      continue;
    }
    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
      warn(
        `the door redirected (HTTP ${res.status}); the Effector follows no redirect, so a run of the dispatch is refused there`,
      );
      continue;
    }
    if (res.status === 404) {
      warn(`no Workflow "${e.workflow}" there — a run of the dispatch is refused with the door's 404 until it has one`);
      continue;
    }
    if (!res.ok) {
      warn(`the door answered HTTP ${res.status}`);
      continue;
    }
    if (e.input === undefined) {
      activity(io, `dispatch "${e.workflow}" at ${url}: the door answers; the slot states no input schema to compare`);
      continue;
    }
    // A Workflow detail carries its door as `input` (null: it declares none). Any other answer — a
    // page an ingress serves, another shape at another Kit version — is no door: not compared,
    // never compared as `{}`, which would call every slot field stripped.
    const detail: unknown = await res.json().catch(() => undefined);
    if (typeof detail !== "object" || detail === null || Array.isArray(detail) || !Object.hasOwn(detail, "input")) {
      warn("the door's answer is not a Workflow detail (no `input`); not compared");
      continue;
    }
    const compared = doorCompat(e.input, (detail as { input: unknown }).input);
    if (compared.ok === true) {
      activity(io, `dispatch "${e.workflow}" at ${url}: the door takes the slot's input (ADR-0071)`);
    } else if (compared.ok === "not-compared") {
      warn(`its input schema and the door are not compared — ${compared.why}`);
    } else {
      for (const fault of compared.faults) warn(`the door does not take the slot's input: ${fault}`);
    }
  }
}

/** One provider of one check pod (ADR-0019, ADR-0059). */
export type CheckedProvider = {
  /** The provider id, the specifier's part before the first `/`. */
  id: string;
  /** Every carried model of it that a Harness pod of this placement runs: a typo, a retired model
   * or a model the key has no access to is per model. */
  models: string[];
  /** The held secrets that are its keys in the check pod's Custodian; none when no pod of this
   * placement holds one, and the check then shows what a Turn there meets. */
  keys: string[];
  /** Where the calls go: the keys' bound hosts, else the provider's host as jr2 knows it. */
  hosts: string[];
  /** `harness.catalog.<id>.baseUrl`, when it moves the provider. */
  gateway?: string;
  /** The custom provider (`harness.provider`, ADR-0018): its key is optional, and its causes are
   * its own. */
  custom?: true;
};

/** The check pod: the providers that the Harness pods call (ADR-0019, ADR-0084). */
export type CheckPod = {
  /** For a human: `the Sandbox nodes`, `the Instance Harness`, or both. */
  where: string;
  /** The node predicate of those pods: the Sandbox placement (ADR-0052, ADR-0084). */
  placement?: SandboxPlacement;
  /** The bindings of the checked keys: each a part of a held pod's manifest. */
  manifest: HeldManifest;
  providers: CheckedProvider[];
  /** The remote MCP servers that an Agent of this class names, by name, sorted (ADR-0079): the
   * check lists each one's tools through the Custodian, with the Stand-in of its secret. */
  mcp: CheckedMcpServer[];
};

/** One remote MCP server a check pod lists (ADR-0079). */
export type CheckedMcpServer = {
  server: string;
  url: string;
  /** Its secret, which the check pod holds as a pod of the class holds it; absent: no credential. */
  secret?: string;
};

/** One Harness pod as the walk places it: its held pod key, its class, the models it runs, the
 * MCP servers its Agents name, and the bindings it holds (none: its HTTPS goes direct, with no
 * proxy). */
type Seat = {
  pod: string;
  sandbox: boolean;
  models: readonly string[];
  servers: readonly string[];
  held: HeldManifest["secrets"];
  egress: HeldManifest["egress"];
};

/** Each rule of the pods of one class, once, in the order of the pods (ADR-0084). A rule two pods
 * share with two marks is Intercepted when either intercepts it. */
function egressOfClass(seats: readonly Seat[]): HeldManifest["egress"] {
  const out: HeldManifest["egress"] = [];
  for (const rule of seats.flatMap((s) => s.egress)) {
    const known = out.find((r) => r.host === rule.host && r.port === rule.port && r.match === rule.match);
    if (!known) {
      out.push({ ...rule, from: [...rule.from] });
      continue;
    }
    known.intercept ||= rule.intercept;
    for (const f of rule.from) if (!known.from.includes(f)) known.from.push(f);
  }
  return out;
}

/**
 * Which providers the preflight checks, and in which pod (ADR-0019, ADR-0059, ADR-0084). Every
 * carried model that a Harness pod runs is checked, in one check pod: every Harness pod, a Sandbox or
 * the Instance Harness, is on the Fence on a Sandbox node and reaches a provider through the
 * Instance's Custodian, so one pod with the Sandbox placement stands for all of them, and a node class
 * whose egress is closed fails here. The custom provider (`harness.provider`) goes the same way: its
 * key is a held secret too (`JR2_PROVIDER_API_KEY`), so the key never enters a pod spec, an argv or a
 * script.
 *
 * A provider's keys are the ones the first pod that runs one of its models holds (`MODEL_KEYS`,
 * claimed by the provider). The check pod holds that pod's bindings of them, and the Custodian reads
 * their values where that pod's do. A provider no pod holds a key for is checked all the same, with
 * no key: a Turn meets the same, and pi says so (`not configured`); a signing credential in
 * `harness.env` reaches the check as it reaches a Turn. Its Egress list is each rule of each Harness
 * pod. Pure, for its test.
 */
export function checkPodsOf(config: JR2Config, walk: PlacementWalk, pods: readonly HeldPodObjects[]): CheckPod[] {
  const custom = config.harness?.provider;
  const heldOf = (pod: string) => pods.find((p) => p.pod === pod)?.manifest.secrets ?? [];
  const egressOf = (pod: string) => pods.find((p) => p.pod === pod)?.manifest.egress ?? [];
  const seats: Seat[] = [
    ...walk.workspaces.map((ws) => {
      const pod = workspaceHeldPod({ workflow: ws.workflow, route: ws.pod.route });
      const servers = (ws.pod.mcp ?? []).map((m) => m.entry.server);
      return { pod, sandbox: true, models: ws.pod.models, servers, held: heldOf(pod), egress: egressOf(pod) };
    }),
    ...(walk.instanceHarness
      ? [
          {
            pod: INSTANCE_HARNESS_HELD_POD,
            sandbox: false,
            models: walk.instanceHarness.models,
            servers: walk.instanceHarness.servers ?? [],
            held: heldOf(INSTANCE_HARNESS_HELD_POD),
            egress: egressOf(INSTANCE_HARNESS_HELD_POD),
          },
        ]
      : []),
  ];
  // Every Harness pod is on the Fence, on a Sandbox node (ADR-0084, ADR-0031): one class, so one
  // check pod, on slot 1, with the Sandbox placement.
  const sandbox = config.sandbox?.nodeSelector || config.sandbox?.tolerations?.length ? config.sandbox : undefined;
  const groups = seats.length > 0 ? [{ seats, ...(sandbox ? { placement: sandbox } : {}) }] : [];
  const checkPods: CheckPod[] = [];
  for (const group of groups) {
    const models: string[] = [];
    for (const seat of group.seats) for (const m of seat.models) if (!models.includes(m)) models.push(m);
    const checkPod: CheckPod = {
      where: [
        ...(group.seats.some((s) => s.sandbox) ? ["the Sandbox nodes"] : []),
        ...(group.seats.some((s) => !s.sandbox) ? ["the Instance Harness"] : []),
      ].join(" and "),
      ...(group.placement ? { placement: group.placement } : {}),
      // The keys and the MCP secrets that the check uses join it below, each with a pod's binding.
      // The Egress list: each rule of a Harness pod, so the check reaches what a Turn reaches
      // (ADR-0084).
      manifest: { version: 1, secrets: [], egress: egressOfClass(group.seats) },
      providers: [],
      mcp: [],
    };
    for (const model of models) {
      const slash = model.indexOf("/");
      const id = slash > 0 ? model.slice(0, slash) : model;
      const known = checkPod.providers.find((p) => p.id === id);
      if (known) {
        known.models.push(model);
        continue;
      }
      const names =
        id === custom?.id
          ? [PROVIDER_KEY_NAME]
          : Object.keys(MODEL_KEYS).filter((name) => MODEL_KEYS[name]!.providers.includes(id));
      const runs = group.seats.filter((s) => s.models.some((m) => m.startsWith(`${id}/`)));
      const holder = runs
        .map((s) => pods.find((p) => p.pod === s.pod))
        .find((p) => p?.manifest.secrets.some((b) => names.includes(b.name)));
      const bindings = holder?.manifest.secrets.filter((b) => names.includes(b.name)) ?? [];
      for (const b of bindings) {
        if (checkPod.manifest.secrets.some((h) => h.name === b.name)) continue;
        checkPod.manifest.secrets.push(b);
      }
      const gateway = config.harness?.catalog?.[id]?.baseUrl;
      const fallback =
        id === custom?.id
          ? [new URL(custom.baseUrl).host]
          : gateway
            ? [new URL(gateway).host]
            : names.flatMap((n) => (MODEL_KEYS[n]!.host ? [MODEL_KEYS[n]!.host!] : [])).slice(0, 1);
      checkPod.providers.push({
        id,
        ...(id === custom?.id ? { custom: true } : {}),
        models: [model],
        keys: bindings.map((b) => b.name),
        hosts: bindings.length ? [...new Set(bindings.flatMap((b) => b.hosts.map(hostText)))] : fallback,
        ...(gateway ? { gateway } : {}),
      });
    }
    // Each remote MCP server that an Agent of the class names (ADR-0079), with its secret's binding
    // from a pod of the class that holds it: the check reads the list as a Turn there reads it. A
    // stdio server is Workspace code, and the check pod runs none.
    const servers = [...new Set(group.seats.flatMap((s) => s.servers))].sort();
    for (const name of servers) {
      const declared = config.mcp?.[name];
      if (declared === undefined || isStdioServer(declared)) continue;
      const secret = declared.secret;
      if (secret !== undefined) {
        const binding = group.seats.map((s) => s.held.find((b) => b.name === secret)).find((b) => b !== undefined);
        if (binding && !checkPod.manifest.secrets.some((h) => h.name === secret)) {
          checkPod.manifest.secrets.push(binding);
        }
      }
      checkPod.mcp.push({ server: name, url: declared.url, ...(secret !== undefined ? { secret } : {}) });
    }
    if (checkPod.providers.length || checkPod.mcp.length) checkPods.push(checkPod);
  }
  return checkPods;
}

const hostText = (h: { host: string; port: number }): string => (h.port === 443 ? h.host : `${h.host}:${h.port}`);

/** How long a check pod may take to start: two cold image pulls (the Harness and the Custodian) and
 * Envoy's start. The check's own bound starts when its container runs. */
const CHECK_START_SECONDS = 300;
/** Each model's bound in the pod: its own budget in the check (`PREFLIGHT_MODEL_BUDGET_SECONDS` in
 * `@jr2/harness`'s `preflight-line.ts`, which a test holds this to), so one slow model never uses
 * the time of the others. Exported for that test. */
export const CHECK_MODEL_SECONDS = 360;
/** Each MCP server's bound in the pod: its own budget in the check (`PREFLIGHT_MCP_BUDGET_SECONDS`
 * in `preflight-line.ts`, which a test holds this to). Exported for that test. */
export const CHECK_MCP_SECONDS = 60;

/** One Agent's use of one remote MCP server, as the walk read it: the allowlist, or `"*"`. */
export type McpUse = { workflow: string; slot: string; server: string; tools: readonly string[] | "*" };

/** One MCP server's result line (`preflight-line.ts` in `@jr2/harness`). */
type McpCheckVerdict = { kind: "listed"; tools: string[] } | { kind: "refused" | "warn" | "fault"; reason: string };

/** The servers whose listing began (`start` lines). */
export function mcpCheckStarts(output: string): Set<string> {
  const started = new Set<string>();
  for (const line of output.split("\n")) {
    const m = /^jr2\.preflight mcp=(\S+) start$/.exec(line.trim());
    if (m) started.add(m[1]!);
  }
  return started;
}

/** Each MCP server's verdict, off the check container's output lines (`preflight-line.ts` in
 * `@jr2/harness`, held to this parser by a test). A list that is not JSON is the check's fault. */
export function mcpCheckVerdicts(output: string): Map<string, McpCheckVerdict> {
  const verdicts = new Map<string, McpCheckVerdict>();
  for (const line of output.split("\n")) {
    const m = /^jr2\.preflight mcp=(\S+) (listed|refused|warn|fault)=(.*)$/.exec(line.trim());
    if (!m) continue;
    if (m[2] !== "listed") {
      verdicts.set(m[1]!, { kind: m[2] as "refused" | "warn" | "fault", reason: m[3]! });
      continue;
    }
    let tools: unknown;
    try {
      tools = JSON.parse(m[3]!);
    } catch {
      tools = undefined;
    }
    verdicts.set(
      m[1]!,
      Array.isArray(tools) && tools.every((t) => typeof t === "string")
        ? { kind: "listed", tools: tools as string[] }
        : { kind: "fault", reason: `the check wrote a tool list that is not a JSON list of names — a jr2 defect` },
    );
  }
  return verdicts;
}

/**
 * What one MCP server's listing comes to (ADR-0079): the lines said, and the faults. An allowlisted
 * name that the list does not have is refused, with what the server has; a server that refused the
 * request (401, 403) fails the converge, as a model key that the provider refuses does; a server
 * that did not answer is a warning. Pure, for its test.
 */
export function mcpVerdictLines(
  m: CheckedMcpServer,
  verdict: McpCheckVerdict,
  uses: readonly McpUse[],
  where: string,
): { said: string[]; faults: string[] } {
  if (verdict.kind === "warn") {
    return {
      said: [
        `warning: mcp: "${m.server}" at ${m.url} did not answer from a pod on ${where} (${verdict.reason}) — its ` +
          "tool names are not checked; a Turn of an Agent that names it fails if it does not answer then (ADR-0079)",
      ],
      faults: [],
    };
  }
  if (verdict.kind === "fault") {
    return { said: [], faults: [`mcp: "${m.server}" was not checked on ${where}: ${verdict.reason}`] };
  }
  if (verdict.kind === "refused") {
    return {
      said: [],
      faults: [
        `mcp: "${m.server}" at ${m.url} refused the request from a pod on ${where} (HTTP ${verdict.reason}) — ` +
          (m.secret
            ? `a wrong or expired value of ${m.secret}, or a binding of it (hosts, headers, paths) that does not let ` +
              "its Stand-in through to the url"
            : "the server needs a credential: give the server a `secret`") +
          "; every call of an Agent that names it would fail (ADR-0079)",
      ],
    };
  }
  if (verdict.kind !== "listed") return { said: [], faults: [] };
  const listed = verdict.tools;
  const missing = new Map<string, string[]>();
  for (const use of uses) {
    if (use.server !== m.server || use.tools === "*") continue;
    for (const tool of use.tools) {
      if (listed.includes(tool)) continue;
      const by = `workflow "${use.workflow}": Agent "${use.slot}"`;
      missing.set(tool, [...new Set([...(missing.get(tool) ?? []), by])]);
    }
  }
  if (missing.size === 0) {
    return {
      said: [`mcp: "${m.server}" lists ${listed.length} tool(s); every allowlisted name is there`],
      faults: [],
    };
  }
  const has = listed.length ? listed.join(", ") : "no tool";
  return {
    said: [],
    faults: [...missing].map(
      ([tool, by]) =>
        `mcp: ${by.join(", ")} allowlists the tool "${tool}", which "${m.server}" does not list — it lists: ${has} (ADR-0079)`,
    ),
  };
}

/** How long after it ended an earlier run's check pod is left alone: that run may still be reading
 * its log. Exported for its test. */
export const CHECK_ENDED_MARGIN_SECONDS = 600;

/** A fault in which the provider refused the key or its rights: a 401 or a 403, in the words the
 * apis use. The provider answered, so the key is the likely cause, and the egress is not. */
export function refusedKey(fault: string): boolean {
  return /\b40[13]\b|authentication|unauthori[sz]ed|permission|forbidden|invalid[ _-]?(x-)?api[ _-]?key/i.test(fault);
}

/** One model's result line (`preflight-line.ts` in `@jr2/harness`). */
type CheckVerdict = { kind: "ok" } | { kind: "fault" | "busy" | "warn"; reason: string };

/** The models whose check began (`start` lines, `preflight-line.ts`): a model with a start and no
 * verdict was on when the pod stopped; a model with neither was never reached. */
export function checkStarts(output: string): Set<string> {
  const started = new Set<string>();
  for (const line of output.split("\n")) {
    const m = /^jr2\.preflight model=(\S+) start$/.exec(line.trim());
    if (m) started.add(m[1]!);
  }
  return started;
}

/** Each model's verdict, off the check container's output lines (`preflight-line.ts` in `@jr2/harness`, held
 * to this parser by a test). A line that is not a result is not a verdict. */
export function checkVerdicts(output: string): Map<string, CheckVerdict> {
  const verdicts = new Map<string, CheckVerdict>();
  for (const line of output.split("\n")) {
    const m = /^jr2\.preflight model=(\S+) (?:(ok)|(fault|busy|warn)=(.*))$/.exec(line.trim());
    if (!m) continue;
    verdicts.set(m[1]!, m[2] ? { kind: "ok" } : { kind: m[3] as "fault" | "busy" | "warn", reason: m[4]! });
  }
  return verdicts;
}

/**
 * Why a check pod said nothing of a model, from how it ended (`PodEnd`): the hint follows the reason
 * the kubelet gave. Exported for its test.
 */
export function podFault(end: PodEnd, checkPod: Pick<CheckPod, "where">, images: { harnessImage: string }): string {
  const said = end.reasons.length ? ` (${end.reasons.join("; ")})` : "";
  const stuck = end.stuck ?? "";
  if (/ErrImagePull|ImagePullBackOff|InvalidImageName/.test(stuck)) {
    return (
      `the check pod cannot start: ${stuck}${said} — a node on ${checkPod.where} cannot pull ` +
      `${images.harnessImage}; check \`registry\` or ` +
      "`kitRegistry`, and that those nodes can pull from it"
    );
  }
  if (/CreateContainerConfigError/.test(stuck)) {
    // The env of the check container: what `harness.env` and `harness.envFrom` name.
    return (
      `the check pod cannot start: ${stuck}${said} — a Secret, a ConfigMap or a key that the Harness env names ` +
      "is missing (a `harness.envFrom` Secret, or a `harness.env` valueFrom)"
    );
  }
  if (stuck.startsWith("FailedMount")) {
    // A volume of the check pod: its trust ConfigMap or its Stand-in Secret, which `jr2 up` wrote
    // before the pod (ADR-0084).
    return (
      `the check pod cannot start: ${stuck} — its trust ConfigMap or its Stand-in Secret is missing; ` +
      "a jr2 defect, not a fault of the provider: run `jr2 up` again"
    );
  }
  const oom = [stuck, ...end.reasons].find((r) => /OOMKilled/.test(r));
  if (oom) {
    return (
      `the check pod ran out of memory: ${oom}${said} — the check container's limit is ` +
      `${KIT_POD_SIZES.checkContainer.limits.memory}; a jr2 defect, not a fault of the provider`
    );
  }
  if (end.phase === "timeout") {
    return end.started
      ? `the check did not end in time${said}`
      : `the check pod did not start in ${CHECK_START_SECONDS}s${said} — no node on ${checkPod.where} fits it, or its image pulls are slow`;
  }
  if (!end.output.trim()) {
    return `the check pod ended ${end.phase}${said}, and jr2 up could not read its log — run \`jr2 up\` again`;
  }
  const tail = end.output.trim().split("\n").filter(Boolean).slice(-5).join("; ");
  return `the check pod ended ${end.phase} before it checked this one${said} — it said: ${tail}`;
}

/** The cause of a certificate that the Custodian does not trust (ADR-0059). */
const CERTIFICATE_CAUSE =
  "  - the Custodian does not trust the certificate of the host, or the certificate is not for the host's name: " +
  "a private CA on that path must be in harness.caBundle\n";
/** The Custodian's own 502 for a target that it could not reach: a match is anchored on it, so that a
 * gateway's own error text that names TLS does not count. */
const NOT_REACHED = String.raw`jr2 custodian: \S+ could not be reached: `;

/** The causes of a failed TLS handshake, when the Custodian's 502 names one (ADR-0059), else nothing. */
export function tlsCauses(fault: string): string {
  if (new RegExp(`${NOT_REACHED}the TLS handshake failed: the Custodian does not trust the certificate`).test(fault)) {
    return CERTIFICATE_CAUSE;
  }
  if (
    new RegExp(
      `${NOT_REACHED}(the TLS handshake failed|the host closed the connection before the TLS handshake ended)`,
    ).test(fault)
  ) {
    return (
      "  - the host may not accept TLS 1.2 with an ECDHE cipher suite and AES-GCM or ChaCha20-Poly1305, which is all " +
      "that the Custodian offers: put a TLS terminator, such as nginx, in front of a host that does not\n"
    );
  }
  return "";
}

/** The layers this converge hands to the cluster, said out loud rather than silently skipped. */
function noteDeferred(io: Io, repos: CarriedRepo[]): void {
  if (repos.length) {
    activity(
      io,
      `repos: ${repos.length} bound Repo(s) — the Orchestrator creates their Repo resources at boot and at each publish (ADR-0069); the cache ` +
        "agent clones on first need (`jr2 status` reports sync state)",
    );
  }
}
