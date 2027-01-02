// `jr2 up [--yes] [--force] [--skip-provider-preflight] [-n <ns>] [--context <ctx>]` (ADR-0019): idempotently converge
// the target namespace to this instance — every layer, loudly narrated, safe to re-run, and with no change to a node:
// all that it writes is an object of the Kubernetes API. Layers in order: the AGENTS.md block (ADR-0072: a file in the
// Instance folder, not the cluster) → typecheck → the Machine walk → staging the Assembly (ADR-0069) → the Kubernetes
// floor (ADR-0037) → ownership → the state volume → the nodes, and the cluster's record of its Requirements (read only,
// ADR-0089; with `operator.manage: false` also the Proofs on the nodes, which is then all) → with `operator.manage:
// false`, the operator's admission policy (read only, ADR-0001) → first contact → the namespace → the admission policy
// of Docker access → the PriorityClasses → image resolution → the operator image → the node read and the Trials of the
// runtime on each Sandbox node (ADR-0089; `jr2 up` installs no runtime, `jr2 cluster init` does) → the other Kit images
// → Sandbox Images → Secrets (+ preflight of referenced Secrets) → the namespace's NetworkPolicies of the Fence, its
// Trial (ADR-0084) and the Proofs → the provider preflight, from a check pod made as a Custodian is made (ADR-0019) →
// the operator with its three CRDs → agent-sandbox and its policy → git ssh keys → apply → rollout → [the Repo cache and
// the Instance Custodian: seams] → the Instance Effector → publishing the Assembly to the running Orchestrator
// (ADR-0069) → a report of live workspaces still on an older image.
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
// `DOCKER_DEFAULT_PLATFORM` steer nothing any more. In a kit CHECKOUT the built set includes the Harness, the operator
// and the Orchestrator (ADR-0069); installed from npm those sources do not resolve and the published `<kitversion>`
// refs are used with no docker at all (they are multi-arch manifest lists, so they take no suffix and never had this
// hole). There is no `images` config block and no env escape hatch — nobody gets to point a real cluster at a
// hand-picked Harness (ADR-0027's no-eject-hatch, enforced rather than stated). An installed Instance with no
// `workspace()` therefore needs no docker at all: it builds nothing, and its Workflows ride the Assembly (ADR-0069).
// The converged name→ref map is stamped on the Orchestrator Deployment and diffed on the next run, so a steady-state
// converge spends directory walks and no docker. When that record is silent (a fresh namespace), the host daemon's
// labeled listing answers the BUILD question instead (ADR-0041): a tag is a content address, so a host-held ref skips
// its build — never its delivery.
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
  HARNESS_ENV_SECRET,
  SANDBOX_ENV_SECRET,
  containerEnvLiterals,
  containerEnvOf,
  envFromSkipped,
  type EnvFromKeys,
  INSTANCE_HARNESS_HELD_POD,
  ORCHESTRATOR_PORT,
  imageContextDigest,
  isSshUrl,
  partsOf,
  loadConfig,
  doorCompat,
  matchCredential,
  packAssembly,
  SANDBOX_PRIVILEGED_POLICY,
  LABEL_GIT_PUSH,
  LABEL_GIT_CLONE,
  gitClonesOf,
  gitPushesOf,
  GIT_TOKEN_FILE,
  type GitPush,
  secretPlacementsOf,
  storedValueLength,
  isStdioServer,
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
  type PlacementWalk,
  type StandingView,
  workspaceHeldPod,
  placementKey,
  HARNESS_LISTENER_PORT,
  type GitCredential,
  type JR2Config,
  memoryBytes,
  cpuMillis,
  CA_CONFIGMAP,
  namedExtraModels,
  type GuestHarnessSpec,
  type LoadedWorkflow,
  serviceMonitorLabels,
} from "@jr2/orchestrator/internal";
import { functionTreeOf, stageAssembly, stagedCopyOf, type FunctionTree } from "../converge/assembly.ts";
import {
  CHECK_CONTAINER,
  CHECK_PROXY_CONTAINER,
  checkHeldSecret,
  checkObjectOwner,
  checkPodObjectNames,
  checkPodObjects,
  checkHarnessEnvSecret,
  LABEL_PROVIDER_PREFLIGHT,
  PROVIDER_PREFLIGHT,
} from "../converge/provider-check.ts";
import {
  EFFECTOR_KEY_FILE,
  HARNESS_KEY_FILE,
  INSTANCE_CUSTODIAN,
  INSTANCE_CUSTODIAN_EFFECTOR_SECRET,
  INSTANCE_CUSTODIAN_HARNESS_SECRET,
  instanceCustodianHost,
  instanceCustodianObjects,
  liveOffNodes,
  newCustodianKey,
  offNodesOf,
  rawPublicKeyOf,
} from "../converge/instance-custodian.ts";
import {
  CAPABILITY_KEY_CONFIGMAP,
  CAPABILITY_KEY_SECRET,
  ensureCapabilityKey,
  probeLines,
  readCapabilityKey,
  REPO_CACHE,
  repoCacheConfigMap,
  repoCacheObjects,
  repoCacheProbeArgv,
  repoCacheCredentialsOf,
} from "../converge/repo-cache.ts";
import {
  clusterCidrsOf,
  containerSecretObject,
  CONVERGED_KEY,
  CONVERGED_PREFIX,
  convergedConfigMap,
  convergedJson,
  convergedName,
  convergedOf,
  hasFunction,
  ConvergedRefusal,
  heldPartOf,
  LABEL_CONVERGED,
  LABEL_PLACEMENT_SECRET,
  type ConvergedInput,
  type ResolvedImageRef,
} from "../converge/converged.ts";
import { awaitMounts, digestSecretsOf, mountedDigests, staleLine } from "../converge/mount-wait.ts";
import {
  buildSandboxImage,
  choosePlatforms,
  detectKitCheckout,
  gitConfigWarnings,
  imageDelivery,
  kitImageRefs,
  pnpmDockerBuild,
  publishedKitRefs,
  sandboxImageTag,
  KIT_COMMANDS,
  KIT_IMAGE_HOME,
  type BuildPort,
  type KitImageName,
  type KitImageRefs,
} from "../converge/build.ts";
import {
  ANNOTATION_IMAGES,
  compareVersions,
  type RequirementsReport,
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
  operatorPriorityLine,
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
  POLICY_CLOSE_FUNCTION_PODS,
  POLICY_DENY_WORKSPACE_CODE,
  POLICY_ORCHESTRATOR,
  CUSTODIAN_POD_SELECTOR,
  LABEL_PAIR,
} from "../converge/deploy.ts";
import {
  agentSandboxManifest,
  agentSandboxQuestion,
  describeAgentSandbox,
  installAgentSandbox,
  planAgentSandbox,
} from "../converge/agent-sandbox-install.ts";
import { applySandboxPolicies } from "../converge/sandbox-policies.ts";
import { userContainerWarnings } from "../converge/docker-access.ts";
import { guestHarnessNotice } from "../converge/guest-harness.ts";
import {
  applyDockerGuard,
  checkDockerGuard,
  describeDockerGuard,
  planDockerGuard,
  readDockerGuard,
} from "../converge/docker-guard.ts";
import { POD_SECURITY_ENFORCE, podSecurityLevel } from "../converge/pod-security.ts";
import { applyOperatorBoundary, readOperatorBoundary } from "../converge/operator-boundary.ts";
import {
  hasServiceMonitorCrd,
  noServiceMonitorCrdRefusal,
  OPERATOR_MONITOR,
  ORCHESTRATOR_MONITOR,
  removeOrchestratorMonitor,
  serviceMonitorObjects,
} from "../converge/service-monitor.ts";
import { isJr2Kata, kataManifest, qemuNodesOf, SHM_FIX, shmGaps } from "../converge/kata-install.ts";
import { noClusterRecord, readClusterRecord } from "../converge/cluster-record.ts";
import { isOwnEntry, KATA_RECORD, readRecord, recordNodes, type NodeRead } from "../converge/node-read.ts";
import { OPERATOR_BOUNDARY } from "../converge/operator-boundary.ts";
import { operatorLine, trialOperatorBound } from "../converge/operator-trial.ts";
import { reportLines } from "../converge/requirements.ts";
import { QueryRequirement, workflowsWith } from "../converge/up-query.ts";
import {
  InstanceRequirements,
  namedClasses,
  tryCustodianFence,
  ofClass,
  placeWords,
  unnamedClassRefusal,
  workflowNames,
} from "../converge/up-requirements.ts";
import { nodeReadNotice } from "../cluster-prove.ts";
import { agentsMdScriptHint, syncInstanceAgentsMd } from "../converge/agents-md.ts";
import { planCallerTokens } from "../converge/caller-tokens.ts";
import { resolveRoot } from "../instance.ts";
import { removeOnSignals } from "../signals.ts";
import {
  kubeFloorRefusal,
  serviceCidrRefusal,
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
import {
  allSandboxNodes,
  anyNodeHolds,
  podOverhead,
  type RuntimeClassObject,
  buildNodes,
  largestSizes,
  nodeSetsOf,
  placementAt,
  type NodeObject,
  type SetMember,
} from "../converge/nodes.ts";
import { activity, chooseOrBail, confirmOrBail, promptLine, readSecretInput, type Io } from "../output.ts";
import { imagesIn, kindCluster, sweepImages } from "../converge/sweep.ts";
import { chartFilesIn, checkInstance, onMachine, type CheckedInstance } from "../converge/instance-check.ts";
import {
  applyManifests,
  awaitReferences,
  canMakeReference,
  manifestConditions,
  manifestResources,
  manifestsInAssembly,
  pruneManifests,
  readManifestRecord,
  referencesOf,
  sshKeyRefusal,
  type AppliedManifest,
} from "../converge/instance-manifests.ts";
import { heldAssemblies } from "../instance-gc.ts";
import { standingLine } from "./status.ts";
import { parseCommand } from "../command-table.ts";
import { joinLogParts, readLogLine } from "../converge/log-line-read.ts";

export async function up(args: string[], io: Io): Promise<number> {
  const { values } = parseCommand("up", args);

  const root = resolveRoot(io.cwd);
  // --- the AGENTS.md block (ADR-0072): before anything can refuse, because it describes the Kit the
  // Instance resolves, not the cluster, so a converge that fails still leaves the index current.
  // The `postinstall` script of the Instance makes the same call, through `jr2 agents-md`. So a block
  // that is old here means that no script ran, and an Instance that has no script is told the line.
  if (await syncInstanceAgentsMd(io, root)) {
    const hint = await agentsMdScriptHint(root);
    if (hint) activity(io, hint);
  }

  const config = (await loadConfig(root)) ?? {};
  const name = config.name ?? basename(root);
  const namespace = (values.namespace as string | undefined) ?? name;
  // The operator's namespace holds the capability key and the operator's own objects (ADR-0051, ADR-0085): an Instance
  // there would put its pods, and its user's env, beside them.
  if (namespace === OPERATOR_NAMESPACE) {
    throw new Error(
      `the namespace ${OPERATOR_NAMESPACE} is the operator's, and no Instance converges there — give the Instance ` +
        "another name, or pass -n <namespace>",
    );
  }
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
  const checked = await checkInstance(io, root, config, namespace);
  if (!checked) return 1;
  const { workflows, carried, placementWalk, sizes, docker, chartFiles, guests, manifests } = checked;
  const { agents, images: contexts } = carried;
  // Each Agent with a guest harness, and the exception of ADR-0076 that it brings: once for each converge.
  for (const line of guestHarnessNotice(guests)) activity(io, line);

  // --- the Assembly (ADR-0069): staged here, published last ---------------------------------------
  // Staged BEFORE any cluster spend, so its refusals cost nothing: a second copy of a Kit package
  // (ADR-0054's silent-empty-Menus failure), a Kit version other than this CLI's (ADR-0056), a tree
  // that names its own staging path (ADR-0038). Packed at once and the scratch tree removed: the
  // archive is what the door receives, and no later layer reads the tree.
  const build = io.build ?? pnpmDockerBuild;
  activity(io, "assembly: staging");
  const staged = await stageAssembly(build, root, manifestsInAssembly(root, config));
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
  // The tree that each script pod and each query pod gets (ADR-0069, ADR-0090): measured only for an Instance with a
  // Script or a Query, because no other one has such a pod.
  let functionTree: FunctionTree | undefined;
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
    if (carried.effects.some((e) => e.kind === "script" || e.kind === "query")) {
      functionTree = await functionTreeOf(staged.dir);
    }
  } finally {
    await staged.dispose();
  }
  // The walk above loaded the Instance folder; the door loads the Assembly (ADR-0069). The two must
  // hold the same Workflows, or a Workflow the walk built and placed for is absent at the door, and
  // `jr2 run` names it unknown after a converge that said it succeeded.
  // A Chart file is a Workflow too (ADR-0070), `<wrapper>/<name>`, at `workflows/<wrapper>/<name>.chart.toml`.
  const walked = [...workflows.map((w) => w.name), ...chartFiles];
  const inAssembly = [...assembly.workflows, ...stagedCharts];
  const absent = walked.filter((n) => !inAssembly.includes(n));
  const extra = inAssembly.filter((n) => !walked.includes(n));
  const fileOf = (n: string) => (n.includes("/") ? `workflows/${n}.chart.toml` : `workflows/${n}.ts`);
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
  if (functionTree !== undefined) {
    if ("refused" in functionTree) {
      activity(io, `refusing: ${functionTree.refused}. Nothing was applied.`);
      return 1;
    }
    activity(io, functionTree.line);
  }

  // --- the Kubernetes floor (ADR-0037) ----------------------------------------------------------
  // 1.30, where ValidatingAdmissionPolicy is stable (ADR-0085). A cluster under it is refused HERE,
  // naming what it runs and the floor (ADR-0046). Before ownership, so first contact never asks to
  // deploy somewhere that cannot host it. Unconditional: the floor is the Instance's, not one
  // Machine's.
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
  // A Workspace and the Instance Custodian need the cluster's Service range, which a ServiceCIDR object states from
  // 1.33 (ADR-0084). Refused here for each one that the Machines show; the Instance Custodian of an Effect is known
  // only after the Secrets are read, and is refused at the read of the ranges, with the same words.
  const belowServiceCidr = serviceCidrRefusal(serverVersion);
  if (belowServiceCidr && (carried.composesSandbox || carried.instanceHarness !== undefined)) {
    activity(io, `refusing: ${context} ${belowServiceCidr}. Nothing was applied.`);
    return 1;
  }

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

  // --- the Instance manifests (ADR-0019): each kind and the record, before anything is applied -------
  let applied: AppliedManifest[];
  let manifestRecord: AppliedManifest[];
  try {
    const asked = await manifestResources(kube, manifests.objects, ctx);
    if ("refusals" in asked) {
      for (const why of asked.refusals) activity(io, `refusing: ${why} (ADR-0019)`);
      activity(io, "Nothing was applied.");
      return 1;
    }
    applied = asked.applied;
    manifestRecord = await readManifestRecord(kube, { namespace, ...ctx });
  } catch (e) {
    activity(
      io,
      `refusing: cannot read what ${context} has of the Instance manifests (${(e as Error).message}). Nothing was applied.`,
    );
    return 1;
  }

  // --- the ServiceMonitors (ADR-0087): the CRD before anything is applied -----------------------------
  // Only when the config asks for them: a converge with no `metrics.serviceMonitor` reads no CRD, so it needs no
  // cluster-scoped right for them.
  const monitorLabels = serviceMonitorLabels(config.metrics);
  if (monitorLabels !== undefined) {
    let crd: boolean;
    try {
      crd = await hasServiceMonitorCrd(kube, ctx);
    } catch (err) {
      activity(io, `refusing: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    if (!crd) {
      activity(io, `refusing: ${noServiceMonitorCrdRefusal(context)}`);
      return 1;
    }
  }

  // --- the nodes (ADR-0045, ADR-0052, ADR-0085): one read for the platforms and the Sandbox nodes --------
  // `jr2 up` changes no node (ADR-0019): it reads the nodes, and later runs the Trials on the Sandbox nodes and writes
  // their Proofs on the API objects of the nodes (ADR-0089).
  const withQuery = workflowsWith("query", workflows);
  const withScript = workflowsWith("script", workflows);
  const allNodes =
    config.platforms === undefined || carried.composesSandbox || withQuery.length > 0
      ? await kube.listJson<NodeObject>({ kind: "node", ...ctx })
      : [];
  // One set for each selection that a registered Workspace uses: the Instance's own, and each Node class that a
  // Machine names. Each check below is of the nodes of these sets, and each Size only of the nodes it can land on.
  const nodeSets = nodeSetsOf(allNodes, config.sandbox, sizes);
  const sandboxRead = allSandboxNodes(allNodes, nodeSets);
  const sandboxNodeList = sandboxRead.nodes;
  // What the Sandboxes of this Instance require of the cluster (ADR-0089), when a Machine has a Workspace: the
  // cluster's record names the RuntimeClasses and the lower Levels that its admin accepted. A record that jr2 cannot
  // read, or that is not valid, stops the converge here. No key of the Instance lowers a Requirement.
  const manage = config.operator?.manage !== false;
  const record = carried.composesSandbox ? await readClusterRecord(kube, ctx) : noClusterRecord();
  const unnamed = unnamedClassRefusal(record, docker);
  if (unnamed.length > 0) {
    for (const line of unnamed) activity(io, line);
    return 1;
  }
  const requirements = carried.composesSandbox
    ? new InstanceRequirements(kube, {
        record,
        sets: nodeSets,
        nodes: sandboxNodeList,
        docker,
        manage,
        instance: name,
        namespace,
        ...ctx,
        log: (line) => activity(io, line),
      })
    : undefined;
  // A query pod has one Requirement (ADR-0089), and it needs no Workspace: it lands where an ordinary pod lands (ADR-0052).
  // A Script adds none: its pod lands on the nodes of its Workspace's Sandbox.
  const queryRequirement =
    withQuery.length > 0
      ? new QueryRequirement(kube, {
          nodes: allNodes,
          workflows: withQuery,
          record,
          manage,
          instance: name,
          namespace,
          ...ctx,
          log: (line) => activity(io, line),
        })
      : undefined;
  if (queryRequirement?.empty === true) {
    activity(io, "warning: query pod: no node runs an ordinary pod right now, so a Query waits for one (ADR-0052)");
  }
  /** The report and the refusal, when `lines` is one, and each live Sandbox on a node that has no Proof now. */
  const refused = async (lines: readonly string[]): Promise<boolean> => {
    if (lines.length === 0) return false;
    for (const line of lines) activity(io, line);
    if (ns && owner && requirements !== undefined) {
      for (const line of await requirements.liveUnproven(allNodes)) activity(io, line);
    }
    return true;
  };
  /** The RuntimeClasses of the cluster that the record names. */
  const runtimeClasses = carried.composesSandbox
    ? (await kube.listJson<RuntimeClassObject>({ kind: "runtimeclass", ...ctx })).filter((c) =>
        record.runtimeClasses.includes(c.metadata.name),
      )
    : [];
  /** The nodes where the Kata that jr2 installed runs QEMU, and whose /dev/shm cannot hold one VM of the largest Size that
   * can land there, or whose /dev/shm the read could not measure (ADR-0085). Each is left out for the Sandboxes of this
   * Instance, and named. */
  const leaveOutShm = async (reads: ReadonlyMap<string, NodeRead>): Promise<string[]> => {
    const kata = runtimeClasses.find(isJr2Kata);
    if (kata === undefined) return [];
    const manifest = await kataManifest();
    const onQemu = new Set(qemuNodesOf(kata, sandboxNodeList, manifest.version).map((n) => n.metadata.name));
    if (onQemu.size === 0) return [];
    const sizesThere = new Map([...largestSizes(nodeSets)].filter(([node]) => onQemu.has(node)));
    const gaps = shmGaps(manifest, reads, sizesThere);
    if (gaps.length === 0) return [];
    activity(
      io,
      `warning: kata: ${gaps.map((g) => g.node).join(", ")}: /dev/shm is not known to hold the memory of one Sandbox's ` +
        `VM, which QEMU of jr2's Kata keeps in a file there (ADR-0085). ${SHM_FIX}`,
    );
    return requirements!.leaveOut([kata.metadata.name], gaps);
  };
  // With operator.manage: false there is no Trial of a Proof and no pod in jr2-system: the facts of each Sandbox node come
  // from the node record alone (ADR-0085), and the Proofs from the nodes. So what refuses, refuses before the first write.
  if (requirements !== undefined && !manage && sandboxNodeList.length > 0) {
    const entries = await readRecord(kube, ctx);
    const reads = new Map<string, NodeRead>(
      sandboxNodeList.flatMap((n) => {
        const node = n.metadata.name;
        const entry = Object.hasOwn(entries, node) ? entries[node] : undefined;
        return entry !== undefined && isOwnEntry(entry, n) ? [[node, entry] as const] : [];
      }),
    );
    const notRead = sandboxNodeList.map((n) => n.metadata.name).filter((n) => !reads.has(n));
    if (notRead.length > 0) {
      activity(
        io,
        `nodes: not read: jr2's record ${OPERATOR_NAMESPACE}/${KATA_RECORD} has no entry of ${notRead.join(", ")}. ` +
          "With operator.manage: false, jr2 up makes no pod in jr2-system. The cluster's admin runs `jr2 cluster " +
          "prove`, which reads each node (ADR-0085)",
      );
    }
    if (await refused(await requirements.readProofs())) return 1;
    if (await refused(await leaveOutShm(reads))) return 1;
  }
  if (queryRequirement !== undefined && !manage && (await refused(queryRequirement.readProofs()))) return 1;
  // The lifecycle controller (ADR-0001, ADR-0019), when a Machine has a Sandbox: what the cluster has of agent-sandbox
  // and of jr2's policies of it, read from the API only. An agent-sandbox of another owner that does not serve what
  // jr2 writes refuses here. Its install, and the policies, are parts of the same question.
  const sandboxManifest = carried.composesSandbox ? await agentSandboxManifest() : undefined;
  const sandboxPlan =
    sandboxManifest !== undefined ? await planAgentSandbox(kube, { manifest: sandboxManifest, ...ctx }) : undefined;
  const sandboxList = sandboxPlan !== undefined ? describeAgentSandbox(sandboxPlan) : undefined;
  // The admission policy of Docker access (ADR-0085), when a Machine has a Workspace with it: cluster-wide objects,
  // so the first converge that applies them asks in the same question; a converge that finds them asks nothing.
  // With operator.manage: false, jr2 up applies neither, and reads them below.
  const dockerList =
    manage && docker.length > 0 && (await planDockerGuard(kube, ctx)) === "install" ? describeDockerGuard() : undefined;
  // --- the operator's boundary (ADR-0001), with operator.manage: false: before the first write -------------------
  // The admin's operator runs with no policy of jr2's unless the admin applied it (`jr2 cluster init` does): with no
  // boundary its ServiceAccount writes pods and ConfigMaps in each namespace, jr2-system and kube-system too. So jr2 up
  // reads the policy and its binding here, after the reads above and before the question and the namespace, and
  // refuses while one is not the one that this Kit applies: a converge that is refused writes nothing. The same is true of
  // the policy of Docker access, when a Machine has a Workspace with it (ADR-0085).
  if (!manage) {
    let boundaryGap: string | undefined;
    let guardGap: string | undefined;
    try {
      boundaryGap = await readOperatorBoundary(kube, ctx);
      if (docker.length > 0) guardGap = await readDockerGuard(kube, ctx);
    } catch (err) {
      activity(io, `refusing: ${err instanceof Error ? err.message : String(err)} Nothing was applied.`);
      return 1;
    }
    if (boundaryGap !== undefined) {
      activity(io, `refusing: ${boundaryGap} ${operatorPriorityLine(config.priorityClasses)} Nothing was applied.`);
      return 1;
    }
    if (guardGap !== undefined) {
      activity(io, `refusing: ${guardGap} Nothing was applied.`);
      return 1;
    }
  }

  if (!ns || !owner || sandboxList !== undefined || dockerList !== undefined) {
    for (const line of [...(sandboxList ?? []), ...(dockerList ?? [])]) activity(io, line);
    // The first converge that reads the nodes says what the read does there (ADR-0085).
    if ((!ns || !owner) && manage && sandboxNodeList.length > 0) activity(io, nodeReadNotice("jr2 up"));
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
  // Pod Security (ADR-0085): `restricted`, which each pod of jr2's meets. An Instance with Docker access gets the level
  // that admits the daemon's privileged container only later, after jr2's admission policy, which holds the rest of
  // `restricted` there, is applied and proved in force (below): so no converge leaves the namespace at `privileged`
  // without the policy, also one that stops before the proof.
  const setPodSecurity = (level: "restricted" | "privileged") =>
    kube.apply({
      manifest: JSON.stringify({
        apiVersion: "v1",
        kind: "Namespace",
        metadata: { name: namespace, labels: { [LABEL_INSTANCE]: name, [POD_SECURITY_ENFORCE]: level } },
      }),
      ...ctx,
    });
  await setPodSecurity(podSecurityLevel(false));
  // --- pod-level resources (ADR-0060): the ceiling of a Workspace whose container shares its Size ------
  // A User Container or a Docker daemon with no split of the Size has no limit of its own, and the Sandbox pod states
  // the whole Size as pod-level resources (KEP-2837), as the operator composes it. A server with the PodLevelResources
  // gate off drops them silently. So for each Instance with such a Workspace a server-side dry-run of a pod that states
  // them shows the gate, and a server that drops them refuses those Workspaces. It needs the namespace, so it runs
  // here, before anything else is applied, as its refusal says. A Sandbox of one container, or of containers that
  // each have a split, states no pod-level resources: no dry-run.
  const sharing = sharedBudgetWorkspaces(sizes);
  if (sharing.length > 0) {
    try {
      const admitted = await kube.dryRunCreate({ manifest: JSON.stringify(podResourcesProbe(namespace)), ...ctx });
      if (admitted.spec?.resources === undefined) {
        activity(
          io,
          `refusing: ${context} (Kubernetes ${serverVersion}) drops pod-level resources (the PodLevelResources ` +
            `feature gate is off), and these containers have no split of the Size, so only pod-level resources hold ` +
            `their Workspace's budget (ADR-0060): ${sharing.join("; ")}. State a split for each (its ` +
            `resources.limits.memory and resources.limits.cpu), or use a server that has the gate (on the API ` +
            `server and the kubelets; on by default from Kubernetes 1.34). The namespace was created; nothing else ` +
            `was applied.`,
        );
        return 1;
      }
    } catch (e) {
      activity(io, `warning: could not confirm pod-level resources on ${context}: ${(e as Error).message}`);
    }
  }

  // --- the Instance manifests (ADR-0019) ----------------------------------------------------------
  // The first objects in the namespace: a tool makes its Secrets while the images build, and the Trial of the Fence in
  // this namespace then sees a NetworkPolicy of the user's (ADR-0084).
  if (applied.length > 0) {
    await applyManifests(kube, { files: manifests.files, applied, record: manifestRecord, name, namespace, ...ctx });
    activity(io, `manifests: applied ${applied.length} object(s) of ${manifests.folder}`);
  }

  // The admission policy of Docker access (ADR-0085), before the first pod of the Instance: a privileged container of
  // a Sandbox runs only on the nodes with the Proof of a kernel of its own on its RuntimeClass. One that the cluster
  // refuses stops here.
  if (manage && docker.length > 0) await applyDockerGuard(kube, { ...ctx, log: (line) => activity(io, line) });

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
  const schedulable = buildNodes(nodes, nodeSets);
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
  // always. The Harness, for an Instance with a Script or a Query too: a Trial of their pods runs its probe. The
  // operator, unless `operator.manage: false` (its image also runs the node read and the Trials of the runtime, which
  // `jr2 up` then does not make, ADR-0089). The three containers of a Custodian, for an Instance with a Custodian: a
  // Workspace's Custodian, or the Instance Custodian. The guest agent, the stock Sandbox Image and the Repo cache, for
  // an Instance with a Workspace. The Docker daemon, for a Machine with Docker access.
  const harnessPod = carried.composesSandbox || carried.instanceHarness !== undefined;
  const kitDeployed: KitImageName[] = [
    "orchestrator",
    ...(manage ? (["operator"] as const) : []),
    ...(harnessPod || withQuery.length + withScript.length > 0 ? (["harness"] as const) : []),
    ...(harnessPod ? (["proxy", "effector"] as const) : []),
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
    // The door reads the image map with a `proxy` ref (ADR-0069's check of a `file:` digest). The operator takes every
    // Kit ref from the converged ConfigMap, never from this map.
    proxy: refs.proxy,
    orchestrator: refs.orchestrator,
    sandbox: {},
    sandboxUser: {},
    kit: {},
  };

  // ONE build-and-deliver path for every image (ADR-0038), shared with `jr2 cluster init` in a checkout.
  const { assertDeliverable, deliver, hostBuilt, onHost, ensureEmulation, builders, kitImage } = imageDelivery(build, {
    platforms,
    ...(registry ? { registry } : {}),
    ...(cluster ? { cluster } : {}),
    force: values.force === true,
    undeliverable: () => undeliverable(context),
    log: (line) => activity(io, line),
  });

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
    await kitImage(kitRoot, which, ref);
    return ref;
  };

  // --- operator (per-cluster, shared) ------------------------------------------------------------
  // The operator IMAGE is resolved here, because the node read and the Trials run it before the operator
  // layer does (ADR-0089). The operator is applied after the provider
  // preflight (below): the operator is the cluster's, and a converge whose provider check fails must not have changed
  // it.
  const operatorImage = kitDeployed.includes("operator") ? await ensureKitImage("operator") : undefined;
  if (operatorImage !== undefined) converged.operator = operatorImage;

  // --- the Requirements (ADR-0089), first point: the Trials of the Proofs --------------------------------------------
  // A short pod reads each Sandbox node (KVM and /dev/shm, and the vsock listeners). Then the Trials run as `jr2 cluster
  // prove` runs them, in `jr2-system` and in namespaces that jr2 makes for them, and jr2 writes each Proof on its node, or
  // takes it away. The Fence's Trial runs a program of the Harness image. All before the converge spends a build of another
  // image. A node that fails is left out. `jr2 up` installs no runtime: the refusal names the command.
  const early = new Set<KitImageName>(["operator"]);
  if (requirements !== undefined && manage && sandboxNodeList.length > 0) {
    early.add("harness");
    const images = { operator: operatorImage!, harness: await ensureKitImage("harness") };
    const reads = await recordNodes(kube, { nodes: sandboxNodeList, image: images.operator, ...ctx });
    if (await refused(await requirements.runTrials({ reads, images }))) return 1;
    if (await refused(await leaveOutShm(reads))) return 1;
  }
  // The Trial of a query pod comes after the others: it sees a policy that is enforced late, so its pod must start fast.
  if (queryRequirement !== undefined && manage) {
    if (!early.has("harness")) {
      early.add("harness");
      await ensureKitImage("harness");
    }
    if (await refused(await queryRequirement.runTrials(refs.harness))) return 1;
  }

  // The Sandbox nodes (ADR-0052, ADR-0089): the nodes of each selection that have the Proofs that a Sandbox needs, at
  // this moment. A selection with no node WARNS and the converge goes on — a pool that autoscales from zero, a node
  // cordoned mid-converge, a GPU box joining tomorrow are all the ordinary case, and a refusal would make `jr2 up` a
  // point-in-time check of a moving set. The truth while a run waits is the Pod watch's: a Pending Sandbox carries the
  // scheduler's own words in its Ready condition, and `jr2 status` shows them. A selection with nodes and none that can
  // serve a Workspace was refused before.
  const sayLandings = async (): Promise<void> => {
    if (requirements === undefined || config.platforms !== undefined) return;
    const landings = requirements.landings();
    for (const { nodeClass, set, places } of landings) {
      if (set.nodes.length > 0) {
        const of = nodeClass === undefined ? "" : ` (Node class ${JSON.stringify(nodeClass)})`;
        const [first, ...others] = places;
        activity(io, `sandbox nodes${of}: ${first!.nodes.join(", ")}`);
        for (const p of others) {
          if (p.nodes.join() === first!.nodes.join()) continue;
          activity(io, `sandbox nodes${of} for ${placeWords(p, first!)}: ${p.nodes.join(", ")}`);
        }
        continue;
      }
      activity(
        io,
        nodeClass === undefined
          ? "warning: no Sandbox node right now — a Sandbox stays Pending until one appears:"
          : `warning: no Sandbox node of the Node class ${JSON.stringify(nodeClass)} right now — a Sandbox of ` +
              `workflow ${workflowNames(set.members)} stays Pending until one appears:`,
      );
      for (const { name, reason } of set.excluded) activity(io, `  ${name}: ${reason}`);
      activity(
        io,
        "  no Trial ran there: a node that joins later gets no Sandbox until the next `jr2 up` or `jr2 cluster prove` " +
          "tries it (ADR-0089).",
      );
      if (set.members.some((m) => m.docker === true) && record.accepted.kernel?.level === "node") {
        activity(
          io,
          "  a Workspace with Docker access is refused at its provision until then: the cluster's record accepts the " +
            "Level node of the kernel, and Docker access needs the Proof of a kernel of its own.",
        );
      }
      activity(
        io,
        nodeClass === undefined
          ? "  a Sandbox lands where an ordinary pod lands; to admit a tainted or labeled node, set " +
              "`sandbox: { nodeSelector, tolerations }` in jr2.config.ts (raw pod-spec shapes, ADR-0052)."
          : `  the nodes of this class are those that \`${placementAt(nodeClass)}\` in jr2.config.ts admits: ` +
              "{ nodeSelector, tolerations } (raw pod-spec shapes, ADR-0052).",
      );
    }
    // A Size no Sandbox node could hold today WARNS (ADR-0060, the ADR-0052 stance): the node set
    // moves, and an autoscaler may bring a bigger node for the Pending pod. A node that reports no
    // allocatable is an unknown, never a no. One line per distinct Size, naming its workflows.
    // A Sandbox pod also holds the overhead of its RuntimeClass on the node, such as the cost of a VM (ADR-0085, ADR-0064).
    for (const { nodeClass, set, of: placeOf } of landings) {
      const unheld = new Map<string, SetMember[]>();
      for (const member of set.members) {
        const { size } = member;
        const { nodes: names, runtimeClass: lands } = placeOf(member);
        const overhead = podOverhead(runtimeClasses.find((c) => c.metadata.name === lands));
        const withVm =
          overhead.memoryBytes + overhead.cpuMillis > 0
            ? `, and the overhead of the RuntimeClass ${lands} (memory ${formatMemory(overhead.memoryBytes)}, cpu ` +
              `${formatCpu(overhead.cpuMillis)}) on top`
            : "";
        const landing = set.nodes.filter((n) => names.includes(n.metadata.name));
        if (landing.length === 0 || anyNodeHolds(landing, size, overhead) !== false) continue;
        const key = `memory ${formatMemory(size.memory.bytes)}, cpu ${formatCpu(size.cpu.millis)}${withVm}`;
        unheld.set(key, [...(unheld.get(key) ?? []), member]);
      }
      for (const [key, those] of unheld) {
        activity(
          io,
          `warning: no Sandbox node${ofClass(nodeClass)} right now has the allocatable for a Size of ${key} ` +
            `(workflow ${workflowNames(those)}) — its Sandbox stays Pending until one does`,
        );
      }
    }
  };

  // --- the kit's own runtime images (ADR-0038) ---------------------------------------------------
  // Each Kit image of the list above but those that the Trials ran, which are there. The
  // Orchestrator is a Kit image too (ADR-0069): the engine and its closure, nothing of this Instance. A Machine edit
  // moves the Assembly, never this ref, so it never rolls the pod. The Docker daemon's ref rides the map, and a
  // provision of such a Workspace mounts nothing else for its daemon (ADR-0085).
  for (const which of kitDeployed) {
    if (early.has(which)) continue;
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
      const remembered = previous?.sandboxUser?.[key];
      if (previous?.sandbox?.[key] === ref && remembered !== undefined && values.force !== true) {
        // Unlike a Kit image there is no rollout to verify a Sandbox Image against, so a
        // recorded-but-absent ref only shows up as ImagePullBackOff at the next provision —
        // `--force` rebuilds and re-delivers it. The seat is carried forward from the same record:
        // the tag is a content address, so the image the record names declares what it declared.
        activity(io, `sandbox image "${image.name}": ${ref} (fresh — build skipped; --force to rebuild anyway)`);
        converged.sandboxUser[key] = remembered;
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
        await onHost(ref, () => deliver(ref));
      }
      converged.sandbox[key] = ref;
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
  // The Instance Custodian's keys are not here (ADR-0058): each one is in a Secret of its own container
  // (instance-custodian.ts) — so it must never be this one.
  // No git token is here either (ADR-0051, ADR-0068): the Orchestrator holds none.

  // The wait for what a tool makes from the Instance manifests (ADR-0019), before the first read of it. What is absent
  // after it gets the refusal of its own check below; the tool's own words come first, because they say why.
  if (applied.some(canMakeReference)) {
    const entries = credentialsInUse(config, carried);
    const absent = await awaitReferences(kube, referencesOf(config, entries), {
      namespace,
      log: (line) => activity(io, line),
      ...ctx,
    });
    if (absent.length > 0) {
      const conditions = await manifestConditions(kube, applied, { namespace, ...ctx });
      for (const c of conditions) activity(io, `  ${c.text}`);
      // `jr2 up` makes an absent ssh key (ADR-0047), and must not do so under the name that a tool is to write.
      const keys = entries.flatMap((e) => (e.sshKey ? [e.sshKey.secretRef.name] : []));
      const why = sshKeyRefusal(absent, keys, conditions);
      if (why !== undefined) {
        activity(io, `refusing: ${why}`);
        return 1;
      }
    }
  }

  // Preflight referenced-but-unmanaged Secrets and ConfigMaps: turn the CreateContainerConfigError hang into an
  // immediate, named error (ADR-0019). Sealed/External Secrets ride this seam untouched. The read
  // keeps each one's key NAMES (never a value), which the held-secret rules check for a model key and a name of
  // jr2's. `harness.envFrom` and `sandbox.envFrom` alike: each tier's keys take its own name rules (`heldSecretsOf`),
  // and each key becomes an entry of its own in each container (`containerEnvOf`), so a source that cannot be read
  // fails here, whatever its kind: its keys are not known, and no check could see them.
  const envFromKeys = new Map<string, string[]>();
  for (const [tier, ref] of [
    ...(config.harness?.envFrom ?? []).map((r) => ["harness", r] as const),
    ...(config.sandbox?.envFrom ?? []).map((r) => ["sandbox", r] as const),
  ]) {
    const refName = ref.secretRef?.name ?? ref.configMapRef?.name;
    if (!refName) continue;
    const kind = ref.secretRef ? "secret" : "configmap";
    if (envFromKeys.has(`${kind}/${refName}`)) continue;
    const found = await kube.getJson<KubeObject & { data?: Record<string, string> }>({
      kind,
      name: refName,
      namespace,
      ...ctx,
    });
    if (!found) {
      throw new Error(
        kind === "secret"
          ? `${tier}.envFrom references Secret "${refName}", which does not exist in namespace "${namespace}" — ` +
              `create it first: kubectl -n ${namespace} create secret generic ${refName} --from-literal=KEY=...`
          : `${tier}.envFrom references ConfigMap "${refName}", which does not exist in namespace "${namespace}" — ` +
              `create it first: kubectl -n ${namespace} create configmap ${refName} --from-literal=KEY=...`,
      );
    }
    envFromKeys.set(`${kind}/${refName}`, Object.keys(found.data ?? {}));
    for (const key of envFromSkipped(ref, envFromKeys)) {
      activity(
        io,
        `warning: ${tier}.envFrom: the key "${key}" of ${kind === "secret" ? "Secret" : "ConfigMap"} "${refName}" ` +
          "is not a variable name with its prefix, and no container gets it",
      );
    }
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
  // declared — each Custodian gets the Held secrets something in it names, the Instance Effector
  // what its Effects name. The walk's refusals ran above; a `valueFrom` the user's Secrets do not
  // hold is refused here, before the instance objects are applied.
  const placements = secretPlacementsOf(config, placementWalk, { secretKeys, valueLength });
  for (const line of placements.report) activity(io, line);
  for (const warning of placements.warnings) activity(io, `warning: ${warning}`);
  // The clone tokens (ADR-0051): a literal goes into the entry's own Secret, `jr2-git-<hash>`, and a key of the user's
  // Secret is mounted by reference. Only the Repo cache holds them, and only when a registered Machine composes a
  // Sandbox: nothing else clones.
  const gitClones = carried.composesSandbox ? gitClonesOf(config.git?.credentials ?? [], placements.gitTokens) : [];
  // Docker access with a User Container (ADR-0085): Workspace code reaches a person's session there.
  for (const line of userContainerWarnings(docker)) activity(io, line);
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
    // Every bound Agent's model, the model of `titles` (ADR-0031), and every model an Open body allows a Chart's own Agents (ADR-0070).
    models: carried.models,
    caBundle: caPem,
  });

  // The admission policy of Docker access (ADR-0085), before any pod of a pair, also while no Sandbox node is there: a
  // Sandbox with Docker access then waits for a node, and its pod must be admitted. The namespace goes to `privileged`
  // only here, after the policy is applied and the checks above passed; then the namespace must admit a privileged
  // container on a RuntimeClass that the cluster's record names, and jr2's policy must deny one with no RuntimeClass and
  // one with no affinity to the Proof of a kernel of its own.
  // The answers are of this namespace alone, so they are no Proof of privilege (ADR-0089). When the check fails, or
  // throws, the namespace is `restricted` again before the error goes on. One line when it passes, as each layer says what
  // it proved (ADR-0019).
  if (docker.length > 0) {
    await setPodSecurity(podSecurityLevel(true));
    let admitted: string[];
    try {
      admitted = await checkDockerGuard(kube, { namespace, runtimeClasses: namedClasses(record), ...ctx });
    } catch (err) {
      await setPodSecurity(podSecurityLevel(false)).catch((back: unknown) =>
        activity(
          io,
          `warning: docker: jr2 could not set the Pod Security level of the namespace ${namespace} back to ` +
            `\`restricted\` (${(back instanceof Error ? back.message : String(back)).split("\n")[0]}); set the label ` +
            `${POD_SECURITY_ENFORCE}=restricted on it with kubectl (ADR-0085)`,
        ),
      );
      throw err;
    }
    activity(
      io,
      `docker: ${SANDBOX_PRIVILEGED_POLICY} is in force: a server-side dry run of a Sandbox pod with the daemon's ` +
        `privileged container on ${admitted.join(", ")} was admitted, and it denied the same pod with no RuntimeClass and ` +
        "the same pod with no node affinity to the Proof of a kernel of its own (ADR-0085)",
    );
  }
  // --- the converged facts (ADR-0001, ADR-0059, ADR-0068, ADR-0084): computed here, applied with the Instance -------
  // The facts of each Workspace in the operator's format, and the Secret of each container that holds a value. The
  // refusals that read no cluster (an Egress entry, a command's secret) ran in the Instance check, before anything was
  // built or applied. They state no RuntimeClass and no Level: the operator takes those from the cluster (ADR-0089).
  // The push Secrets are known after their resolution below, and the ConfigMap is computed again then with them;
  // nothing else in it changes.
  let convergedInputOf: ((gitPushes: readonly GitPush[]) => ConvergedInput) | undefined;
  let convergedClusterCidrs: string[] = [];
  let clusterNodeList: readonly NodeObject[] = [];
  // The cluster's ranges (ADR-0084): the dial guard of each Custodian's `proxy` and of the Repo cache refuses them. The
  // Instance Custodian is needed for a Menu-only Agent's Harness, and for an Effect placed in the Instance Effector or
  // a Hook that needs it: the Instance Effector is a container of that pod, never a pod of its own (ADR-0031,
  // ADR-0068).
  const instanceCustodian = carried.instanceHarness !== undefined || placements.instance !== undefined;
  // The operator makes the pod of a Query from the converged facts, also in an Instance with no Workspace (ADR-0090).
  const factsNeeded = carried.composesSandbox || hasFunction(placementWalk);
  if (factsNeeded || instanceCustodian) {
    if (belowServiceCidr) {
      activity(io, `refusing: ${context} ${belowServiceCidr}. No object of the Instance was applied.`);
      return 1;
    }
    try {
      const serviceCidrs = await kube.listJson<{ spec?: { cidrs?: unknown } }>({ kind: "servicecidrs", ...ctx });
      clusterNodeList = allNodes.length > 0 ? allNodes : await kube.listJson<NodeObject>({ kind: "node", ...ctx });
      convergedClusterCidrs = clusterCidrsOf(clusterNodeList as never, serviceCidrs);
    } catch (err) {
      if (!(err instanceof ConvergedRefusal)) throw err;
      activity(io, `refusing: ${err.message}`);
      return 1;
    }
  }
  if (factsNeeded) {
    const clusterCidrs = convergedClusterCidrs;
    const builtKeyOf = (url: string): string | undefined => {
      const dir = contexts.find((c: CarriedImage) => c.url === url)?.dir;
      return dir && contextDigests.get(dir);
    };
    const imageOf = (image: string | undefined): ResolvedImageRef => {
      const key = image === undefined ? "default" : builtKeyOf(image);
      if (key !== undefined && converged.sandbox[key] !== undefined) {
        const user = converged.sandboxUser[key];
        return { ref: converged.sandbox[key]!, fallbackUser: user === "", ...(user !== undefined ? { user } : {}) };
      }
      // The stock Sandbox Image declares `USER 1000` (images/sandbox/Dockerfile); a registry ref's `USER` is not read
      // (ADR-0037).
      return { ref: image ?? refs.sandbox, fallbackUser: false };
    };
    const effectValues = Object.fromEntries(
      (config.secrets ?? []).flatMap((e) => (e.value !== undefined ? [[e.name, e.value] as const] : [])),
    );
    convergedInputOf = (gitPushes) => ({
      assembly: assembly.hash,
      config,
      walk: placementWalk,
      sizes,
      placements,
      leftOut: requirements?.leftOutNodes() ?? {},
      heldManifest: held.manifest,
      heldValues: held.values,
      envFromKeys,
      kit: {
        harness: refs.harness,
        proxy: refs.proxy,
        effector: refs.effector,
        // With no Workspace it is a ref only: no pod runs the guest agent, and this converge delivers no such image.
        guest: refs.guest,
        orchestrator: refs.orchestrator,
        ...(converged.dockerd !== undefined ? { dockerd: converged.dockerd } : {}),
      },
      commands: KIT_COMMANDS,
      image: imageOf,
      orchestrator: {
        // The listener for Harnesses (ADR-0058), never the API port: each Harness dials it with mutual TLS.
        address: `${ORCHESTRATOR_SERVICE}.${namespace}.svc:${HARNESS_LISTENER_PORT}`,
        podLabels: { app: ORCHESTRATOR_SERVICE, [LABEL_INSTANCE]: name },
      },
      priorityClass: priorityClassNames(config.priorityClasses).sandbox,
      ...(caPem !== undefined ? { trust: CA_CONFIGMAP } : {}),
      gitPushes,
      gitClones,
      clusterCidrs,
      harnessConfig: JSON.parse(harnessConfigJson(config.harness, config.mcp)) as Record<string, unknown>,
      effectValues,
      // An Agent of the Instance has a guest harness (ADR-0086): each Sandbox's `proxy` serves `model.jr2.internal`.
      ...(guests.length ? { guestModel: true } : {}),
    });
    try {
      const { converged: facts } = convergedOf(convergedInputOf([]));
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

  // --- the Fence (ADR-0084): the namespace's policies, before the first pod of any pair ------------
  // Each pod that runs Workspace code gets no traffic, and each Custodian no connection in, but what the
  // policies of its pair admit; the operator writes those. So a Sandbox or a Command pod whose pair policy
  // is not there yet reaches nothing. Each pod of a function gets no egress, and ingress from the Orchestrator alone: the
  // operator writes no policy for it (ADR-0090). Applied at each converge, after every refusal of the Instance's own inputs
  // (a converge that is refused writes nothing of the Instance) and before the operator and the instance List, so
  // they are in force before any pod that they select can start. `jr2 up` installs no CNI.
  activity(
    io,
    `fence: applying the namespace's NetworkPolicies ${POLICY_DENY_WORKSPACE_CODE}, ${POLICY_DENY_CUSTODIAN}, ` +
      `${POLICY_CUSTODIAN_FROM_ORCHESTRATOR}, ${POLICY_CLOSE_FUNCTION_PODS} and ${POLICY_ORCHESTRATOR}`,
  );
  await kube.apply({ manifest: namespacePolicies({ name, namespace }), ...ctx });
  // --- the Requirements, second point: what holds in this namespace ------------------------------------------
  // Under the policies above, the Fence's Trial runs in the namespace on one proven node of each selection: a policy of
  // another owner can open a pair here and nowhere else. The answer gates this converge and is no Proof (ADR-0089). It also
  // runs with operator.manage: false. The Instance Custodian is an ordinary pod, so its Fence is also tried on each node
  // where such a pod lands and where no Trial above showed that it holds, and its pod stays off the nodes that fail.
  if (requirements !== undefined) {
    if (docker.length === 0 && (await refused(await requirements.askPrivilegeThere()))) return 1;
    if (sandboxNodeList.length > 0 && (await refused(await requirements.tryFenceThere(refs.harness)))) return 1;
    // A policy of another owner can also open a script pod or a query pod here (ADR-0084).
    if (withScript.length > 0 && (await refused(await requirements.tryScriptThere(refs.harness)))) return 1;
    await sayLandings();
  }
  if (queryRequirement !== undefined && (await refused(await queryRequirement.tryThere(refs.harness)))) return 1;
  let custodianOffNodes: readonly string[] = [];
  if (instanceCustodian) {
    const fence = await tryCustodianFence(kube, {
      nodes: clusterNodeList,
      held: requirements?.fenceHeld() ?? new Set(),
      namespace,
      instance: name,
      image: refs.harness,
      ...ctx,
    });
    for (const line of fence.lines) activity(io, line);
    if (fence.refuse) return 1;
    const live = await liveOffNodes(kube, { namespace, ...ctx });
    custodianOffNodes = offNodesOf({
      live,
      off: fence.off,
      holds: fence.holds,
      nodes: clusterNodeList.map((n) => n.metadata.name),
    });
    const kept = custodianOffNodes.filter((n) => !fence.off.includes(n));
    if (kept.length > 0) {
      activity(
        io,
        `fence: the Instance Custodian also stays off ${kept.join(", ")}, as an earlier converge stated: a node ` +
          "leaves the list only when the list must change, because a change restarts the pod and loses its live " +
          "conversations, and only when a Trial then shows that the Fence holds there (ADR-0084, ADR-0060)",
      );
    }
  }

  // --- provider preflight (ADR-0019, ADR-0059, ADR-0079): from a check pod made as a Custodian is made ---------------
  // After the Trial of the Fence and BEFORE anything else that the Instance or the cluster reads is written: the
  // operator, a deploy key, the trust, the held objects, the converged ConfigMap, the instance List. The check pod has
  // its own copies of what it reads, from the values on this host, so a check that fails leaves the Orchestrator, the
  // Instance's pods, its Assembly and the operator as they were.
  const checkPods = checkPodsOf(
    config,
    placementWalk,
    held.objects.pods,
    guests.map((g) => ({
      agent: `"${g.slot}" of workflow "${g.workflow}"${onMachine(g.path)}`,
      model: g.model,
      guestHarness: g.guestHarness,
    })),
    levelUsesOf(workflows),
  );
  const custom = config.harness?.provider;
  if (custom && !checkPods.some((p) => p.providers.some((v) => v.id === custom.id))) {
    activity(
      io,
      `provider: ${custom.baseUrl} configured, but no carried Agent names a "${custom.id}/…" model — skipped`,
    );
  }
  // Each Agent's allowlist of each remote MCP server that it names (ADR-0079): the check pod lists the servers' tools,
  // and each list is held to these.
  const mcpUses: McpUse[] = workflows.flatMap((w) =>
    partsOf([w.machine]).mcpAgents.flatMap((a) =>
      a.mcp.flatMap((e) => {
        const server = config.mcp?.[e.server];
        if (server === undefined || isStdioServer(server)) return [];
        return [{ workflow: w.name, slot: a.slot, server: e.server, tools: e.tools ?? "*" }];
      }),
    ),
  );
  const trustData = trustObject({ name, namespace, caBundle: caPem });
  await preflightProviders(io, kube, {
    checkPods,
    skip: values["skip-provider-preflight"] === true,
    name,
    namespace,
    ctx,
    images: { harness: refs.harness, proxy: refs.proxy },
    config,
    heldValues: held.values,
    envFromKeys,
    harnessJson: harnessConfigJson(config.harness, config.mcp),
    ...(trustData !== undefined
      ? { trust: (JSON.parse(trustData) as { data: { "ca.crt": string; "roots.crt": string } }).data }
      : {}),
    clusterCidrs: convergedClusterCidrs,
    priorityClassName: priorityClassNames(config.priorityClasses).control,
    mcpUses,
  });

  // --- operator (per-cluster, shared): after the provider preflight ------------------------------
  // The public half of the operator's capability key, which the Repo cache's config holds (ADR-0051): the operator
  // signs each pair's capability with the private half, which only its Deployment mounts. With operator.manage: false,
  // jr2 up reads the public half from its ConfigMap alone, so its user needs no right on the Secrets of jr2-system.
  let capabilityKey: string | undefined;
  // The operator's bound in the report. With operator.manage: false jr2 up compared the policy with its own, and ran no
  // Trial of it.
  let boundLine: ReturnType<typeof operatorLine> = {
    name: "operator",
    state: "applied",
    text: `the admission policy ${OPERATOR_BOUNDARY}`,
  };
  if (config.operator?.manage === false) {
    activity(
      io,
      "operator: skipped (operator.manage: false — run the controller loop yourself)" +
        (carried.composesSandbox
          ? "; jr2 up wrote no Proof: the cluster's admin runs `jr2 cluster prove` after a change of " +
            "the nodes (ADR-0089)"
          : ""),
    );
    // The operator's boundary was read before the first write of this converge (above).
    if (carried.composesSandbox) {
      try {
        capabilityKey = await readCapabilityKey(kube, { namespace: OPERATOR_NAMESPACE, ...ctx });
      } catch (err) {
        // The cluster refused the read: the ConfigMap can exist, so the refusal names the right, not an absence.
        activity(io, `refusing: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
      if (capabilityKey === undefined) {
        activity(
          io,
          `refusing: the ConfigMap ${CAPABILITY_KEY_CONFIGMAP} of ${OPERATOR_NAMESPACE} is absent, or its \`public\` ` +
            "is not the base64 of 32 bytes. With operator.manage: false, the cluster's admin makes two objects in " +
            `${OPERATOR_NAMESPACE}: the Secret ${CAPABILITY_KEY_SECRET} with \`private.pem\` (the PKCS #8 PEM of an ` +
            `Ed25519 key), which your operator mounts; and the ConfigMap ${CAPABILITY_KEY_CONFIGMAP} with \`public\` ` +
            "(the base64 of the 32 bytes of its public key), which jr2 up reads for the Repo cache. jr2 up reads no " +
            "Secret there. Or remove operator.manage, and jr2 up makes both (ADR-0051). " +
            operatorPriorityLine(config.priorityClasses),
        );
        return 1;
      }
    }
  } else {
    // The policy that holds the operator's writes to the namespaces of the Instances (ADR-0001), before the operator:
    // so no operator of this converge runs without it. One that the cluster refuses stops here.
    // The Trial of the bound asks the cluster whether the policy is in force (ADR-0089).
    await applyOperatorBoundary(kube, { ...ctx, log: (line) => activity(io, line) });
    const verdict = await trialOperatorBound(kube, ctx);
    if (!("level" in verdict)) {
      activity(
        io,
        `refusing: jr2 cannot show that the operator writes only in the namespaces of Instances (ADR-0001, ADR-0089): ` +
          `${verdict.why}. The operator was not applied.`,
      );
      return 1;
    }
    boundLine = operatorLine(verdict);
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
      capabilityKey = await ensureCapabilityKey(kube, { namespace: OPERATOR_NAMESPACE, ...ctx });
    } else {
      activity(io, `operator: applying v${KIT_VERSION} (${image})${deployed ? ` over v${deployed}` : ""}`);
      await kube.apply({
        manifest: await operatorManifest(image, priorityClassNames(config.priorityClasses).control),
        ...ctx,
      });
      // The operator's pod mounts the key, so it is there before the rollout: made when absent, never replaced.
      capabilityKey = await ensureCapabilityKey(kube, { namespace: OPERATOR_NAMESPACE, ...ctx });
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

  // --- the report of the Requirements (ADR-0089) --------------------------------------------------------
  // After the policy of the operator's bound, the one Requirement that is no node's. `jr2 status` shows it again.
  const bound = [boundLine];
  const query = queryRequirement?.report();
  const report: RequirementsReport = {
    at: requirements?.at ?? new Date().toISOString(),
    lines: requirements?.report(bound, query) ?? [
      "requirements: no Machine has a Workspace, so the Instance needs nothing of a Sandbox",
      ...reportLines({
        record,
        states: [],
        what: "Sandbox node",
        ...(query !== undefined ? { query } : {}),
        also: bound,
      }),
    ],
  };
  for (const line of report.lines) activity(io, line);
  if (requirements !== undefined && ns && owner) {
    for (const line of await requirements.liveUnproven(allNodes)) activity(io, line);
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

  // --- push credentials (ADR-0051): one folder per git.credentials entry, never per pod ----
  // After the deploy keys exist (a generated one included), so that a warning names only a key that is absent.
  const gitPushes = placements.sandbox.some((p) => p.pushes.length > 0)
    ? gitPushesOf(config.git?.credentials ?? [], placements.gitTokens)
    : [];
  await reportGitPushes(io, kube, gitPushes, namespace, ctx);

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
    harness: config.harness,
    ...(config.sandbox ? { sandbox: config.sandbox } : {}),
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
    gitPushes,
    gitClones,
    requirements: report,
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
  // An entry whose clone Secret this converge did not write loses it: a dropped entry, a token that is now a key of
  // the user's Secret, or nothing left that clones.
  const cloneSecrets = new Set(gitClones.filter((c) => c.value !== undefined).map((c) => c.secret));
  for (const secret of await kube.listJson<KubeObject>({
    kind: "secret",
    selector: LABEL_GIT_CLONE,
    namespace,
    ...ctx,
  })) {
    if (cloneSecrets.has(secret.metadata.name)) continue;
    await kube.deleteObject({ kind: "secret", name: secret.metadata.name, namespace, ...ctx });
  }
  // An entry whose push Secret this converge did not write loses it: a dropped entry, or no push left anywhere.
  const pushSecrets = new Set(gitPushes.map((p) => p.folder));
  for (const secret of await kube.listJson<KubeObject>({
    kind: "secret",
    selector: LABEL_GIT_PUSH,
    namespace,
    ...ctx,
  })) {
    if (pushSecrets.has(secret.metadata.name)) continue;
    await kube.deleteObject({ kind: "secret", name: secret.metadata.name, namespace, ...ctx });
  }
  // A pod's literal values go when it holds none any more, or when the pod is gone.
  const literalPods = new Set(held.objects.pods.filter((p) => Object.keys(p.values).length).map((p) => p.pod));
  const stale = await kube.listJson<KubeObject>({ kind: "secret", selector: LABEL_HELD_POD, namespace, ...ctx });
  for (const secret of stale) {
    if (literalPods.has(secret.metadata.labels?.[LABEL_HELD_POD] ?? "")) continue;
    await kube.deleteObject({ kind: "secret", name: secret.metadata.name, namespace, ...ctx });
  }
  // The Secret of a tier's literals (`jr2-harness-env`, `jr2-sandbox-env`) goes when that tier's env has no literal
  // value left (ADR-0076).
  const noLiteral = (tier: JR2Config["harness"] | JR2Config["sandbox"]) =>
    Object.keys(containerEnvLiterals(tier)).length === 0;
  for (const stale of [
    ...(noLiteral(config.harness) ? [HARNESS_ENV_SECRET] : []),
    ...(noLiteral(config.sandbox) ? [SANDBOX_ENV_SECRET] : []),
  ]) {
    await kube.deleteObject({ kind: "secret", name: stale, namespace, ...ctx });
  }

  // --- the converged ConfigMap and the containers' Secrets (ADR-0001, ADR-0059, ADR-0068) --------------------------
  // The Secrets first: the operator mounts each one that the ConfigMap names. The ConfigMap is immutable, and its name
  // is the Assembly's: a ConfigMap of this name with other facts (a change of jr2.config.ts with no change of a
  // Machine) is made again. A Secret that no kept ConfigMap names goes.
  /** Each image that the current Assembly's facts name, for the report of older Workspaces. */
  let assemblyImages: string[] = [];
  if (convergedInputOf !== undefined) {
    const { converged: facts, secrets: containerSecrets } = convergedOf(convergedInputOf(gitPushes));
    assemblyImages = imagesIn(facts);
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
  // No pod mounts a `jr2-held` ConfigMap: one that an earlier converge applied goes, after the rollout, so that no
  // pod of the Orchestrator waits for it.
  await kube.deleteObject({ kind: "configmap", name: "jr2-held", namespace, ...ctx });

  // --- the Repo cache (ADR-0051, ADR-0084) -----------------------------------------------------------------------
  // The Instance's cache, one pod with a volume (`jr2-repo-cache`), for an Instance whose Machines compose a Sandbox.
  // Its objects are the operator's for the same Shape (repo-cache.ts). Its config names the folders of each entry's
  // clone credentials, never a value. Then each Repo that a registered Machine binds is stated to it with `probe`, by `kubectl exec`
  // with the rights of the person who runs `jr2 up`: the cache clones only a stated Repo, and a Repo it cannot reach
  // is said here, not at the first run. `jr2 up` writes nothing on a node (ADR-0019).
  const convergeRepoCache = async (): Promise<void> => {
    if (!carried.composesSandbox) return;
    const cacheLabels = { "app.kubernetes.io/part-of": "jr2", [LABEL_INSTANCE]: name };
    const { credentials, folders } = repoCacheCredentialsOf(config.git?.credentials ?? [], gitClones);
    activity(io, `repo cache: applying ${REPO_CACHE} (image ${refs["repo-cache"]})`);
    await kube.apply({
      manifest: JSON.stringify({
        apiVersion: "v1",
        kind: "List",
        items: [
          repoCacheConfigMap({
            namespace,
            labels: cacheLabels,
            credentials,
            clusterCidrs: convergedClusterCidrs,
            // Set above: by the operator's converge, or read with operator.manage: false (ADR-0051).
            capabilityKey: capabilityKey!,
          }),
          ...repoCacheObjects({
            namespace,
            image: refs["repo-cache"],
            labels: cacheLabels,
            credentials: folders,
            priorityClass: priorityClassNames(config.priorityClasses).control,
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
      // open on the network, and its dial guard refuses a private address, and each of the cluster's pod or Service
      // ranges of its config, for a host that the config does not name exactly, as each Custodian's does (ADR-0051,
      // ADR-0059).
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
  };

  // --- the Instance Custodian (ADR-0031, ADR-0058, ADR-0059, ADR-0068) ----------------------------------------------
  // A Menu-only Agent's Turn runs on the Instance Custodian's Harness, which is converged here when a carried
  // definition declares `workspace: "none"`, or a Chart wrapper's Open body allows it (ADR-0070). Its `proxy` holds the
  // model and MCP keys of those Agents alone. Its `effector` container is the Instance Effector: an `http` Effect with
  // no Worktree file, an `mcp` Effect, a `mac` Hook's check and a Hook kind's follow-up run there, with the secrets
  // they name.
  const convergeInstanceCustodian = async (): Promise<void> => {
    if (custodianKeys === undefined) {
      activity(io, "Instance Effector: none (no Effect is placed there, and no Hook needs it)");
      for (const [kind, n] of [
        ["statefulset", INSTANCE_CUSTODIAN],
        ["service", INSTANCE_CUSTODIAN],
        ["configmap", INSTANCE_CUSTODIAN],
        ["secret", INSTANCE_CUSTODIAN_HARNESS_SECRET],
        ["secret", INSTANCE_CUSTODIAN_EFFECTOR_SECRET],
      ] as const) {
        await kube.deleteObject({ kind, name: n, namespace, ...ctx });
      }
      return;
    }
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
      ...(config.titles ? [`\`titles\` has ${config.titles.model} write the titles of runs`] : []),
    ];
    const effectorPlan = placements.instance;
    if (effectorPlan !== undefined) {
      const names = effectorPlan.secrets.map((s) => `\`${s.name}\``).join(", ") || "none";
      const serves = [...effectorPlan.effects, ...effectorPlan.hooks.map((h) => `hook ${h}`)].join(", ");
      why.push(`the Instance Effector serves ${serves}`);
      activity(
        io,
        `Instance Effector: converging (${serves}; secrets ${names}; grace ${effectorGraceSeconds(effectorPlan)}s)`,
      );
    } else {
      activity(io, "Instance Effector: none (no Effect is placed there, and no Hook needs it)");
    }
    activity(io, `Instance Custodian: needed (${why.join("; ")})`);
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
      harnessEnv: containerEnvOf("harness", config.harness, HARNESS_ENV_SECRET, envFromKeys),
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
      offNodes: custodianOffNodes,
    };
    // The pod reads each input once at its start: a digest of them, keyed, so that a value changed rolls it and the
    // annotation tells nothing of a value.
    const literalDigests = Object.entries({
      ...(part.secret?.data ?? {}),
      ...(placements.instance?.values ?? {}),
      // The literal values of `harness.env`, which its `harness` container reads at its start (ADR-0076).
      ...Object.fromEntries(
        Object.entries(containerEnvLiterals(config.harness)).map(([k, v]) => [`harness.env/${k}`, v]),
      ),
    })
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
      `Instance Custodian: applying ${INSTANCE_CUSTODIAN} (proxy holds ${part.held.map((h) => h.name).join(", ") || "nothing"})`,
    );
    await kube.apply({
      manifest: instanceCustodianObjects({ ...custodianInput, digest }),
      warn: (line) => activity(io, line),
      ...ctx,
    });
    await kube.waitRollout({ kind: "statefulset", name: INSTANCE_CUSTODIAN, namespace, timeoutSeconds: 300, ...ctx });
  };

  // Side by side, because neither reads the other and each is mostly the wait for one pod. Not beside the
  // Orchestrator's rollout above: when that one fails, no newer Custodian or cache stands beside the Orchestrator of
  // before. Both end before a fault of either goes on, so no write of this converge is in flight after it.
  const layers = await Promise.allSettled([convergeRepoCache(), convergeInstanceCustodian()]);
  for (const layer of layers) if (layer.status === "rejected") throw layer.reason;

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

  // --- the ServiceMonitors (ADR-0087): after the publish, as their own List ------------------------------
  // After the Instance's List, whose Service they select, and after the publish: a ServiceMonitor is optional, so a
  // refusal of its apply stops the converge only when the Instance and its Assembly are in place. A cluster with no
  // such CRD refused above. The operator's goes only with the operator that this converge manages, and a
  // converge never deletes it: another Instance can have asked for it.
  if (monitorLabels !== undefined) {
    const operatorMonitor = config.operator?.manage !== false;
    activity(
      io,
      `metrics: applying the ServiceMonitor ${ORCHESTRATOR_MONITOR}` +
        (operatorMonitor ? ` and ${OPERATOR_NAMESPACE}/${OPERATOR_MONITOR}` : ""),
    );
    await kube.apply({
      manifest: serviceMonitorObjects({ name, namespace, labels: monitorLabels, operator: operatorMonitor }),
      ...ctx,
    });
    if (!operatorMonitor) {
      activity(
        io,
        `metrics: the operator's ServiceMonitor is the cluster admin's (operator.manage: false); jr2 up writes none ` +
          `in ${OPERATOR_NAMESPACE}`,
      );
    }
  } else if (await removeOrchestratorMonitor(kube, { namespace, ...ctx })) {
    activity(io, `metrics: deleted the ServiceMonitor ${ORCHESTRATOR_MONITOR} — metrics.serviceMonitor is not set`);
  }

  // --- the Instance manifests whose file is gone (ADR-0019): last, after the publish ------------------
  // A delete takes the Secret that a tool made from the object, and the Assembly of before could still need it.
  if (manifestRecord.length > 0) {
    await pruneManifests(kube, {
      applied,
      record: manifestRecord,
      config,
      held: await heldFacts(io, kube, namespace, staged.hash, ctx),
      name,
      namespace,
      log: (line) => activity(io, line),
      ...ctx,
    });
  }
  for (const c of await manifestConditions(kube, applied, { namespace, ...ctx })) {
    if (c.ready && c.status === "False") activity(io, `warning: manifests: ${c.text}`);
  }

  await reportOlderWorkspaces(io, kube, namespace, ctx, converged, assemblyImages);
  await sweepAfterConverge(io, { build, kube, context, ctx, converged, previous });
  noteDeferred(io, carried.repos);
  activity(io, `converged — \`jr2 run <workflow>\` when ready`);
  // LAST, after the success line (ADR-0047): the converge succeeded and the Repos still cannot be
  // fetched, so the one thing left to do belongs at the bottom of the scroll, not in the middle.
  for (const notice of gitSsh) reportGeneratedKey(io, notice);
  return 0;
}

/** The entries of `git.credentials` whose Secrets this converge reads (ADR-0051), each with the keys that count: the
 * clone key of an entry that a bound ssh Repo matches, and the push and signing keys of one that a bound Repo matches
 * when a Workflow pushes. */
function credentialsInUse(config: JR2Config, carried: CheckedInstance["carried"]): GitCredential[] {
  const pushes = carried.effects.some((e) => e.kind === "push");
  const used = new Map<GitCredential, GitCredential>();
  for (const repo of carried.repos) {
    const entry = matchCredential(repo.identity, config.git?.credentials ?? []);
    if (entry === undefined) continue;
    const { sshKey, push, sign, ...rest } = entry;
    const ssh = isSshUrl(repo.url) || used.get(entry)?.sshKey !== undefined;
    used.set(entry, {
      ...rest,
      ...(ssh && sshKey ? { sshKey } : {}),
      ...(pushes && push ? { push } : {}),
      ...(pushes && sign ? { sign } : {}),
    });
  }
  return [...used.values()];
}

/** The converged facts of each Assembly that the Orchestrator holds (ADR-0069), as their ConfigMaps state them, without
 * `current`: this converge has its config. Undefined when the Orchestrator or the API does not answer, or when one of
 * them has no such ConfigMap. */
async function heldFacts(
  io: Io,
  kube: KubeAdmin,
  namespace: string,
  current: string,
  ctx: { context?: string },
): Promise<string[] | undefined> {
  const asked = await heldAssemblies(io.kube ?? kubectlKube, (io.fetch ?? globalThis.fetch) as typeof fetch, {
    namespace,
    ...ctx,
  });
  if ("error" in asked) return undefined;
  try {
    const maps = await kube.listJson<KubeObject & { data?: Record<string, string> }>({
      kind: "configmap",
      selector: LABEL_CONVERGED,
      namespace,
      ...ctx,
    });
    const facts = new Map(maps.map((m) => [m.metadata.name, m.data?.[CONVERGED_KEY]]));
    const held = [...asked.held].filter((hash) => hash !== current).map((hash) => facts.get(convergedName(hash)));
    return held.every((text) => text !== undefined) ? held : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every image ref one converge resolved. The Orchestrator reads `harness`/`proxy`/`sandbox` from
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
 * would run as root fails the `runAsNonRoot` of the Sandbox's pod at provision.
 */
type ConvergedImages = ImageRefs & {
  operator?: string;
  orchestrator?: string;
  /** Each Kit image this converge deploys, by its name (ADR-0038): the record that a later converge's build skip reads,
   * and a root of the sweep (ADR-0039), which keeps each ref a nested object of the map names. The top-level keys
   * stay for their readers: the Orchestrator reads `harness` and `proxy`. */
  kit?: Partial<Record<KitImageName, string>>;
  sandboxUser: Record<string, string>;
};

/** The map the LAST converge recorded, off the Orchestrator Deployment's annotation. Anything
 * unreadable (absent, hand-edited, a foreign shape) reads as "no record", which costs a rebuild —
 * the safe direction, since the alternative is skipping a build the cluster needs. */
/**
 * Each Workspace whose User Container or Docker daemon shares the Size (ADR-0060), as the refusal of pod-level
 * resources names it: `workflow "<name>"<route>: <containers>`. A container shares it unless its split states both
 * `memory` and `cpu`, as the operator decides when it composes the Sandbox pod.
 */
function sharedBudgetWorkspaces(sizes: CheckedInstance["sizes"]): string[] {
  const unsplit = (split: { limits: { memory?: unknown; cpu?: unknown } } | undefined) =>
    split?.limits.memory === undefined || split.limits.cpu === undefined;
  const named = new Set<string>();
  for (const { workflow, carried } of sizes) {
    const containers = [
      ...(carried.userContainer && unsplit(carried.user) ? ["the User Container"] : []),
      ...(carried.docker && unsplit(carried.dockerResources) ? ["the Docker daemon"] : []),
    ];
    if (containers.length > 0)
      named.add(`workflow "${workflow}"${onMachine(carried.path)}: ${containers.join(" and ")}`);
  }
  return [...named];
}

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
    map.proxy,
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
    // provision after the converge reads it. With no publish, only the digests Secrets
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
 * what only the cluster knows), and each pod's own manifest, values and Custodian config. Each
 * Custodian's `proxy` has a CA of its own (ADR-0084), so `jr2 up` mints none. Narrated one line per
 * secret — its name, its hosts, its source — and never a value.
 */
async function resolveHeld(
  io: Io,
  kube: KubeAdmin,
  opts: {
    /** Each Custodian and the names it holds (`secretPlacementsOf`). */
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
  /** The normalized Held secrets and their literal values: the converged ConfigMap's source. */
  manifest: HeldManifest;
  values: Record<string, string>;
}> {
  const { config } = opts;

  const { manifest, values, warnings } = heldSecretsOf(config, opts.claimed, {
    envFromKeys: opts.envFromKeys,
    secretKeys: opts.secretKeys,
    models: opts.models,
  });
  for (const warning of warnings) activity(io, `warning: ${warning}`);
  const r14 = envFromHeldRefusal(config, manifest, opts.envFromKeys);
  if (r14) throw new Error(r14);
  // Each pod's own: the bindings of the names it holds and their literal values (ADR-0059).
  const pods: HeldPodObjects[] = opts.pods.map((plan) => {
    const secrets = manifest.secrets.filter((b) => plan.names.includes(b.name));
    const literals = Object.fromEntries(
      secrets.filter((b) => b.source.kind === "literal").map((b) => [b.name, values[b.name] as string]),
    );
    return { pod: plan.pod, secrets, values: literals };
  });
  if (manifest.secrets.length === 0) return { objects: { pods }, manifest, values };
  for (const s of manifest.secrets) {
    const where = s.hosts.map((h) => (h.port === 443 ? h.host : `${h.host}:${h.port}`)).join(", ");
    const source = s.source.kind === "literal" ? "literal" : `secret ${s.source.secret}/${s.source.key}`;
    activity(io, `held secret ${s.name} → ${where} (${source})`);
  }

  return { objects: { pods }, manifest, values };
}

/**
 * R14 (ADR-0059): a held secret's name that is also a key of a Secret or a ConfigMap that
 * `harness.envFrom` loads. The source's real value would reach the `harness` container's env under
 * the held secret's own name, and the Harness uses a held secret but never holds it (ADR-0076). The
 * key is compared as the kubelet writes it, `prefix` first. The operator refuses the same name in
 * the converged facts, so `jr2 up` refuses it first. The message names the source, the key and the
 * held secret, and never a value. Exported for its test.
 */
export function envFromHeldRefusal(
  config: JR2Config,
  manifest: HeldManifest,
  envFromKeys: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  const held = new Set(manifest.secrets.map((s) => s.name));
  for (const [i, ref] of (config.harness?.envFrom ?? []).entries()) {
    const source = ref.secretRef
      ? { lookup: `secret/${ref.secretRef.name}`, where: `Secret "${ref.secretRef.name}"` }
      : ref.configMapRef
        ? { lookup: `configmap/${ref.configMapRef.name}`, where: `ConfigMap "${ref.configMapRef.name}"` }
        : undefined;
    if (source === undefined) continue;
    for (const key of envFromKeys.get(source.lookup) ?? []) {
      const name = (ref.prefix ?? "") + key;
      if (!held.has(name)) continue;
      return (
        `harness.envFrom[${i}] loads ${source.where}, whose key "${key}" is the env var ${name} — and ${name} is ` +
        `a held secret. Its Stand-in is a file, so nothing hides that key, and its value would reach the ` +
        `Harness's env. Drop the key from ${source.where}, or rename the held secret (ADR-0059, R14)`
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

/** A container of a pod or a pod template, as the report of older Workspaces reads it. */
type ImageContainer = { name: string; image?: string };
/** A pod spec, as the report of older Workspaces reads it. */
type ImagePodSpec = { containers?: ImageContainer[]; initContainers?: ImageContainer[] };
/** An object of a pair (ADR-0001), as the report of older Workspaces reads it. */
type PairObject = { metadata: { name: string; labels?: Record<string, string> } };

/**
 * Report live Workspaces that keep an image this converge did not resolve — and NEVER re-image one
 * (ADR-0038). The operator makes a Workspace's two pods from its run's Assembly, and makes each once:
 * the Sandbox pod from the Sandbox CR's pod template (`jr2-install`, `preflight`, `sandbox`, `user`,
 * `dockerd`) and the Custodian pod (`harness`, `proxy`, `effector`). Replacing the Sandbox pod would take
 * the worktrees and unpushed commits with it, which is precisely the Continuity break ADR-0021 exists to
 * report rather than cause. So the report reads every image of both: the Sandbox CRs' templates and the
 * Custodian pods, which carry the pair's label (the Instance Custodian has none). An image is current
 * when this converge resolved it (`mapRefs`) or the current Assembly's facts name it (`named`: a
 * registry ref that a Machine names). It counts each pair once per older image.
 *
 * Informational, so a failed look (no RBAC) degrades to a warning: this must never fail a converge that
 * already succeeded. A Sandbox kind that the cluster does not know counts as no Sandbox, with no line:
 * jr2 installs agent-sandbox only for an Instance with a Workspace (ADR-0001), so each converge of an
 * Instance with none meets that cluster.
 */
async function reportOlderWorkspaces(
  io: Io,
  kube: KubeAdmin,
  namespace: string,
  ctx: { context?: string },
  converged: Partial<ConvergedImages>,
  named: Iterable<string>,
): Promise<void> {
  const current = new Set([...mapRefs(converged), ...named]);
  try {
    let sandboxes: Array<PairObject & { spec?: { podTemplate?: { spec?: ImagePodSpec } } }> = [];
    try {
      sandboxes = await kube.listJson({ kind: "sandboxes.agents.x-k8s.io", namespace, ...ctx });
    } catch (err) {
      if (!isMissingResourceType(err)) throw err;
    }
    const custodians = await kube.listJson<PairObject & { spec?: ImagePodSpec }>({
      kind: "pod",
      selector: CUSTODIAN_POD_SELECTOR,
      namespace,
      ...ctx,
    });
    const pairsByImage = new Map<string, Set<string>>();
    const note = (o: PairObject, pod: ImagePodSpec | undefined) => {
      const pair = o.metadata.labels?.[LABEL_PAIR] ?? o.metadata.name;
      for (const c of [...(pod?.initContainers ?? []), ...(pod?.containers ?? [])]) {
        if (c.image === undefined || current.has(c.image)) continue;
        const pairs = pairsByImage.get(c.image) ?? new Set<string>();
        pairsByImage.set(c.image, pairs.add(pair));
      }
    };
    for (const s of sandboxes) note(s, s.spec?.podTemplate?.spec);
    for (const p of custodians) note(p, p.spec);
    if (pairsByImage.size === 0) return;
    for (const [image, pairs] of pairsByImage) {
      activity(io, `${pairs.size} running workspace(s) keep \`${image}\` — delete those runs to re-image them`);
    }
    activity(io, `  new workspaces use the refs this converge resolved`);
  } catch (err) {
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
  opts: { layer: string; namespace: string; selector: string; image: string; context?: string },
): Promise<void> {
  const { layer, image, ...q } = opts;
  const pods = await kube.listJson<PodObject>({ kind: "pod", ...q });
  // Mid-termination pods from the outgoing ReplicaSet still carry the old image and are not the
  // thing serving — the question is what the cluster runs now, not what it is done running.
  const live = pods.filter((p) => !p.metadata.deletionTimestamp);
  const stale = live.filter((p) => p.spec.containers.some((c) => c.image !== image));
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

/**
 * What each `git.credentials` entry pushes and signs with (ADR-0051), and a warning for each key of a Secret of the
 * user's that is absent. A warning, not a refusal: the Secret may be written after `jr2 up` (a human, another
 * controller). The Effector mounts it by reference, so a push that needs it is refused until it exists, and works then
 * with no new `jr2 up`. A token's Secret is not read here: `secretPlacementsOf` refuses an absent one.
 */
async function reportGitPushes(
  io: Io,
  kube: KubeAdmin,
  pushes: readonly GitPush[],
  namespace: string,
  ctx: { context?: string },
): Promise<void> {
  const keys = new Map<string, readonly string[] | undefined>();
  const keysOf = async (secret: string) => {
    if (!keys.has(secret)) {
      const found = await kube.getJson<KubeObject & { data?: Record<string, string> }>({
        kind: "secret",
        name: secret,
        namespace,
        ...ctx,
      });
      keys.set(secret, found && Object.keys(found.data ?? {}));
    }
    return keys.get(secret);
  };
  for (const p of pushes) {
    const warnings = new Set<string>();
    for (const f of p.files) {
      if (f.name in p.data || f.name === GIT_TOKEN_FILE) continue;
      const held = await keysOf(f.secret);
      if (held === undefined) warnings.add(`the Secret "${f.secret}" does not exist in namespace ${namespace}`);
      else if (!held.includes(f.key)) warnings.add(`the Secret "${f.secret}" holds no key ${f.key}`);
    }
    activity(
      io,
      `git.credentials "${p.match}": pushes over ${p.push.map((k) => (k === "ssh" ? "ssh" : "https")).join(" and ")}` +
        `${p.sign ? `; signs with ${p.sign}` : ""}`,
    );
    for (const why of warnings) {
      activity(
        io,
        `warning: git.credentials "${p.match}": ${why} — a push that needs it is refused until it exists (ADR-0051)`,
      );
    }
  }
}

/** Where the git ssh key comes from — the three sources ADR-0047 offers, as a pick. */
type GitSshSource = { kind: "generate" } | { kind: "file"; path: string } | { kind: "paste" };

/**
 * A BOUND ssh url needs a deploy key the CLUSTER holds, and the USER chooses which one
 * (ADR-0047, ADR-0051). The key lives in the Secret that the `sshKey` of the url's `git.credentials`
 * entry refers to — the scaffold's wildcard names `jr2-git-ssh`; an entry may name any — and this asks
 * once per such Secret that does not exist yet, listing the urls it will serve. The sources are
 * ADR-0047's three: a fresh in-cluster deploy keypair (recommended, listed first, and the only
 * thing `--yes` will ever take), a local key — the `~/.ssh` candidates plus a path typed in — or
 * one pasted with echo off. Declining bails, as before: the Repo cache would only fail on an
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
    const key = matchCredential(repo.identity, credentials)?.sshKey?.secretRef.name;
    if (key === undefined) {
      activity(
        io,
        `${repo.url} is an ssh url and no git.credentials entry names a key for it — its cache clone will fail ` +
          "unless the host allows anonymous ssh",
      );
      continue;
    }
    bySecret.set(key, [...(bySecret.get(key) ?? []), repo.url]);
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
      // until it is registered, and the Repo cache's first clone of every one of these Repos will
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
 * existing Secret serves unchanged: `identity` is what the Repo cache authenticates with,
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
 * until it is registered, and who fixes it — the Repo cache, at its next fetch (ADR-0051), so nobody
 * re-runs `jr2 up` looking for a button. */
function reportGeneratedKey(io: Io, notice: GitSshNotice): void {
  activity(
    io,
    `git ssh: a deploy key was generated into "${notice.secret}" this converge and nothing has registered it yet:`,
  );
  activity(io, `  ${notice.publicKey}`);
  activity(io, `  until it is registered, ${notice.urls.join(", ")} will not sync (the Orchestrator serves anyway)`);
  activity(
    io,
    `  the Repo cache tries again at its next fetch — \`jr2 status\` prints each Repo's last fetch or git's error`,
  );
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
  /** Every carried model of it that a Custodian runs: a typo, a retired model or a model the key has no access to
   * is per model. */
  models: string[];
  /** The held secrets that are its keys in the check pod's `proxy`; none when no Custodian holds one, and the check
   * then shows what a Turn meets. */
  keys: string[];
  /** Where the calls go: the keys' bound hosts, else the provider's host as jr2 knows it. */
  hosts: string[];
  /** `harness.catalog.<id>.baseUrl`, when it moves the provider. */
  gateway?: string;
  /** The custom provider (`harness.provider`, ADR-0018): its key is optional, and its causes are
   * its own. */
  custom?: true;
};

/** The check pod: the providers that the Custodians call, and the remote MCP servers that their Agents name
 * (ADR-0019, ADR-0079). */
export type CheckPod = {
  /** The bindings of the keys and of the MCP servers' secrets that the check uses, each one as a held pod binds it:
   * the check pod's `proxy` holds these and nothing else. */
  secrets: HeldManifest["secrets"];
  providers: CheckedProvider[];
  /** The remote MCP servers that an Agent names, by name, sorted (ADR-0079): the check lists each one's tools through
   * its `proxy`, with the Stand-in of its secret. */
  mcp: CheckedMcpServer[];
  /** The guest harnesses of the Agents (ADR-0086), each model and `extraModels` once: the check resolves each one's
   * models with the Harness's catalog, as a Turn does, and checks each model that `providers` does not name. */
  guests: CheckedGuestHarness[];
  /** The thinking levels that the Agents' definitions have, each model and level once: the check calls each model of
   * `providers` at each of its levels too. */
  levels: CheckedLevel[];
};

/** One model at one thinking level that a check pod calls (ADR-0019). */
export type CheckedLevel = {
  model: string;
  level: string;
  /** The Agents whose definitions have it, for a human: `"coder" of workflow "ship"`. */
  agents: string[];
};

/** One Agent whose definition has a thinking level, as the provider preflight reads it. */
export type LevelUse = { agent: string; model: string; level: string };

/**
 * The thinking levels that the provider preflight checks (ADR-0019): that of each Agent's definition, and not `off`,
 * which each model's own check sends. Not of an Agent with a guest harness: the guest harness makes the request of its
 * Turn, and states the level in its own words (ADR-0086). A level that a Turn gets as a Dial is not known here.
 */
export function levelUsesOf(workflows: readonly Pick<LoadedWorkflow, "name" | "machine">[]): LevelUse[] {
  return workflows.flatMap((w) =>
    partsOf([w.machine]).agents.flatMap(({ name, definition }): LevelUse[] => {
      const { model, thinkingLevel: level, guestHarness } = definition;
      if (typeof model !== "string" || level === undefined || level === "off" || guestHarness !== undefined) return [];
      return [{ agent: `"${name}" of workflow "${w.name}"`, model, level }];
    }),
  );
}

/** One guest harness that a check pod resolves (ADR-0019, ADR-0086). */
export type CheckedGuestHarness = {
  /** The argv word of the check: `{"model":…,"extraModels":…}`, JSON with no space. */
  word: string;
  /** The Agent's model, and its `extraModels`. */
  model: string;
  extraModels: GuestHarnessSpec["extraModels"];
  /** The Agents that have it, for a human: `"coder" of workflow "ship"`. */
  agents: string[];
};

/** One Agent with a guest harness, as the provider preflight reads it (ADR-0086): its name for a human, its model and
 * its guest harness in the normal form. */
export type GuestUse = { agent: string; model: string; guestHarness: GuestHarnessSpec };

/** One remote MCP server a check pod lists (ADR-0079). */
export type CheckedMcpServer = {
  server: string;
  url: string;
  /** Its secret, which the check pod holds as a held pod holds it; absent: no credential. */
  secret?: string;
};

/** One Custodian as the walk places it: its held pod key, the models it runs, the MCP servers its Agents name, and
 * the bindings it holds. */
type Seat = {
  pod: string;
  models: readonly string[];
  servers: readonly string[];
  held: HeldManifest["secrets"];
};

/**
 * Which providers and MCP servers the preflight checks (ADR-0019, ADR-0052, ADR-0059, ADR-0079). Each Harness, of a
 * Sandbox's Custodian or of the Instance Custodian, calls out from an ordinary pod of the Instance's namespace through
 * a `proxy` with the same guard, so one check pod stands for all of them: it lands where an ordinary pod lands, and
 * calls out through its own `proxy`. Every carried model that a Harness runs is checked there. The custom provider
 * (`harness.provider`) goes the same way: its key is a Held secret too (`harness.provider.secret`), so the key never
 * enters a pod spec, an argv or a script.
 *
 * A provider's keys are the ones the first pod that runs one of its models holds (`MODEL_KEYS`, claimed by the
 * provider). The check pod holds that pod's bindings of them. A provider no pod holds a key for is checked all the
 * same, with no key: a Turn meets the same, and pi says so (`not configured`). The check container gets `harness.env`,
 * as the `harness` container of each Custodian does, and R1 refuses a model key there (ADR-0059, ADR-0076). Pure, for its
 * test.
 */
export function checkPodsOf(
  config: JR2Config,
  walk: PlacementWalk,
  pods: readonly HeldPodObjects[],
  guestUses: readonly GuestUse[] = [],
  levelUses: readonly LevelUse[] = [],
): CheckPod[] {
  const custom = config.harness?.provider;
  const heldOf = (pod: string) => pods.find((p) => p.pod === pod)?.secrets ?? [];
  const seats: Seat[] = [
    ...walk.workspaces.map((ws) => {
      const pod = workspaceHeldPod({ workflow: ws.workflow, route: ws.pod.route });
      const servers = (ws.pod.mcp ?? []).map((m) => m.entry.server);
      return { pod, models: ws.pod.models, servers, held: heldOf(pod) };
    }),
    ...(walk.instanceHarness
      ? [
          {
            pod: INSTANCE_HARNESS_HELD_POD,
            models: walk.instanceHarness.models,
            servers: walk.instanceHarness.servers ?? [],
            held: heldOf(INSTANCE_HARNESS_HELD_POD),
          },
        ]
      : []),
  ];
  // One check pod for every Custodian, when any Harness runs.
  if (seats.length === 0) return [];
  const models: string[] = [];
  for (const seat of seats) for (const m of seat.models) if (!models.includes(m)) models.push(m);
  // Each guest harness (ADR-0086): a model that its `extraModels` record names is checked as the Agent's model is,
  // and it is on the same provider, so it uses the same keys (the walk refused another provider). The model that
  // `"cheaper"` gives comes from the catalog, which the check pod alone has: the pod resolves it.
  const guests: CheckedGuestHarness[] = [];
  for (const use of guestUses) {
    for (const { model } of namedExtraModels(use.guestHarness.extraModels))
      if (!models.includes(model)) models.push(model);
    const word = JSON.stringify({ model: use.model, extraModels: use.guestHarness.extraModels });
    const known = guests.find((g) => g.word === word);
    if (known) {
      if (!known.agents.includes(use.agent)) known.agents.push(use.agent);
      continue;
    }
    guests.push({ word, model: use.model, extraModels: use.guestHarness.extraModels, agents: [use.agent] });
  }
  const levels: CheckedLevel[] = [];
  for (const use of levelUses) {
    // A model that no Harness runs is not checked, and so its level is not.
    if (!models.includes(use.model)) continue;
    const known = levels.find((l) => l.model === use.model && l.level === use.level);
    if (!known) levels.push({ model: use.model, level: use.level, agents: [use.agent] });
    else if (!known.agents.includes(use.agent)) known.agents.push(use.agent);
  }
  // The keys and the MCP secrets that the check uses join it below, each with a pod's binding.
  const checkPod: CheckPod = { secrets: [], providers: [], mcp: [], guests, levels };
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
        ? [custom.secret].filter((n) => n !== undefined)
        : Object.keys(MODEL_KEYS).filter((name) => MODEL_KEYS[name]!.providers.includes(id));
    const runs = seats.filter((s) => s.models.some((m) => m.startsWith(`${id}/`)));
    const holder = runs
      .map((s) => pods.find((p) => p.pod === s.pod))
      .find((p) => p?.secrets.some((b) => names.includes(b.name)));
    const bindings = holder?.secrets.filter((b) => names.includes(b.name)) ?? [];
    for (const b of bindings) {
      if (checkPod.secrets.some((h) => h.name === b.name)) continue;
      checkPod.secrets.push(b);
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
  // Each remote MCP server that an Agent names (ADR-0079), with its secret's binding from a Custodian that holds
  // it: the check reads the list as a Turn reads it. A stdio server is Workspace code, and the check pod runs none.
  const servers = [...new Set(seats.flatMap((s) => s.servers))].sort();
  for (const name of servers) {
    const declared = config.mcp?.[name];
    if (declared === undefined || isStdioServer(declared)) continue;
    const secret = declared.secret;
    if (secret !== undefined) {
      const binding = seats.map((s) => s.held.find((b) => b.name === secret)).find((b) => b !== undefined);
      if (binding && !checkPod.secrets.some((h) => h.name === secret)) {
        checkPod.secrets.push(binding);
      }
    }
    checkPod.mcp.push({ server: name, url: declared.url, ...(secret !== undefined ? { secret } : {}) });
  }
  return checkPod.providers.length || checkPod.mcp.length ? [checkPod] : [];
}

const hostText = (h: { host: string; port: number }): string => (h.port === 443 ? h.host : `${h.host}:${h.port}`);

/** How long a check pod may take to start: two cold image pulls (the Harness and `proxy`) and
 * the start of `proxy`. The check's own bound starts when its container runs. */
const CHECK_START_SECONDS = 300;
/** Each model's bound in the pod: its own budget in the check (`PREFLIGHT_MODEL_BUDGET_SECONDS` in
 * `@jr2/harness`'s `preflight-line.ts`, which a test holds this to), so one slow model never uses
 * the time of the others. Exported for that test. */
export const CHECK_MODEL_SECONDS = 360;
/** Each MCP server's bound in the pod: its own budget in the check (`PREFLIGHT_MCP_BUDGET_SECONDS`
 * in `preflight-line.ts`, which a test holds this to). Exported for that test. */
export const CHECK_MCP_SECONDS = 60;
const CHECK_RUN_MARGIN_SECONDS = 30;
/** A leftover a run left with no pod, older than this, is a dead run's, not a live one's. */
const CHECK_LEFTOVER_SECONDS = 3600;

/**
 * The provider preflight (ADR-0019, ADR-0059, ADR-0079): each check pod of `checkPodsOf`, one at a time — a pod made
 * as a Custodian is made (`checkPodObjects`), whose `proxy` holds the providers' keys and the MCP servers' secrets, and
 * whose check container runs the stock Harness image's `provider-preflight.ts` — that calls each model and lists each
 * remote MCP server's tools on the path a Turn takes. So no egress to the provider's host, a missing, wrong or empty
 * key, a model that no endpoint serves, a gateway that does not answer, and an allowlisted tool that a server does not
 * list each fail HERE. Every check pod runs, a pod that cannot be applied included, and every failure is in one error.
 * A provider still busy after the retries, and a model that answered but did not call a tool it was not forced to,
 * are warnings (ADR-0064).
 *
 * Each pod reads its own objects, written from the values on this host, and named for this run (`<run>-<n>`), so two
 * converges in one namespace never read or delete each other's. The ones of an earlier run of this Instance that did
 * not end go first (`removeCheckLeftovers`). A failed cleanup is a warning and never hides the check's own answer.
 */
async function preflightProviders(
  io: Io,
  kube: KubeAdmin,
  opts: {
    checkPods: CheckPod[];
    /** `--skip-provider-preflight`: no check pod runs, and one warning line says so. */
    skip: boolean;
    name: string;
    namespace: string;
    ctx: { context?: string };
    images: { harness: string; proxy: string };
    config: JR2Config;
    /** The literal values of the Held secrets, by name (`resolveHeld`). */
    heldValues: Readonly<Record<string, string>>;
    /** The key names of each `envFrom` source (`containerEnvOf`). */
    envFromKeys: EnvFromKeys;
    /** The Instance's harness config (`harnessConfigJson`). */
    harnessJson: string;
    /** The trust ConfigMap's data (`trustObject`), when there is a `caBundle` (ADR-0020). */
    trust?: { "ca.crt": string; "roots.crt": string };
    clusterCidrs: readonly string[];
    priorityClassName: string;
    /** Each Agent's allowlist of each remote server it names: what each listing is held to. */
    mcpUses: readonly McpUse[];
  },
): Promise<void> {
  const { namespace, ctx } = opts;
  // First, and with no check to run too: the leftovers of an earlier run can hold a key.
  await removeCheckLeftovers(io, kube, opts.name, namespace, ctx);
  if (opts.skip) {
    // Never silent: a converge that checked nothing must not read as one that checked.
    const models = [...new Set(opts.checkPods.flatMap((p) => p.providers.flatMap((v) => v.models)))];
    const servers = [...new Set(opts.checkPods.flatMap((p) => p.mcp.map((m) => m.server)))].sort();
    const guests = [...new Set(opts.checkPods.flatMap((p) => p.guests.flatMap((g) => g.agents)))];
    activity(
      io,
      "warning: provider: preflight skipped (--skip-provider-preflight) — " +
        (models.length ? `these models were not checked: ${models.join(", ")}` : "no model was checked") +
        (servers.length ? `; these MCP servers' tool lists were not checked: ${servers.join(", ")}` : "") +
        (guests.length
          ? `; the models of the guest harness of ${guests.join(", ")} were not resolved or checked, and the Harness ` +
            "refuses a Turn whose models a guest harness cannot use, at its admission"
          : ""),
    );
    return;
  }
  if (!opts.checkPods.length) return;
  const run = randomBytes(4).toString("hex");
  const faults: string[] = [];
  /** An MCP result already said: two check pods can list one server, and say it once. */
  const saidMcp = new Set<string>();
  for (const [n, checkPod] of opts.checkPods.entries()) {
    const object = `${PROVIDER_PREFLIGHT}-${run}-${n}`;
    const models = checkPod.providers.flatMap((p) => p.models);
    const servers = checkPod.mcp.map((m) => m.server);
    /** The models whose result is already said, while the pod ran: a final log read that comes back empty must not
     * turn a result already said into "not checked". */
    const said = new Set<string>();
    const live = new Map<string, CheckVerdict>();
    let lastLive = "";
    for (const p of checkPod.providers) {
      const why = p.custom
        ? "harness.provider has no secret"
        : // `harness.env` holds no model key (R1, ADR-0059): pi finds none (ADR-0019).
          `no Harness holds a key of "${p.id}", so pi finds none`;
      const holds = p.keys.length
        ? `through the check pod's proxy, which holds ${p.keys.join(", ")} for ${p.hosts.join(", ")}`
        : `with no held key (${why}), through the check pod's proxy, as a Turn calls it`;
      activity(io, `provider: checking ${p.models.join(", ")}, ${holds}`);
    }
    for (const l of checkPod.levels) {
      activity(
        io,
        `provider: checking ${checkName(l.model, l.level)} too, which ${l.agents.join(", ")} ${l.agents.length === 1 ? "has" : "have"}`,
      );
    }
    for (const g of checkPod.guests) {
      activity(
        io,
        `provider: the guest harness of ${g.agents.join(", ")}, on ${g.model} with extraModels ` +
          `${JSON.stringify(g.extraModels)}: the check pod resolves its models with the Harness's catalog, and checks ` +
          "each one (ADR-0086)",
      );
    }
    for (const m of checkPod.mcp) {
      const holds = m.secret
        ? `through the check pod's proxy, which holds ${m.secret}, with its Stand-in`
        : "with no credential, through the check pod's proxy";
      activity(io, `mcp: listing the tools of "${m.server}" at ${m.url}, ${holds}`);
    }
    activity(
      io,
      `provider: the check pod has up to ${CHECK_START_SECONDS / 60} min to start, then up to ` +
        (models.length
          ? `${CHECK_MODEL_SECONDS / 60} min for ${models.length === 1 ? "its model" : `each of its ${models.length} models`}`
          : "") +
        (checkPod.levels.length ? ", and as long for each thinking level" : "") +
        (models.length && servers.length ? " and " : "") +
        (servers.length
          ? `${CHECK_MCP_SECONDS / 60} min for ${servers.length === 1 ? "its MCP server" : `each of its ${servers.length} MCP servers`}`
          : ""),
    );
    // The model that `"cheaper"` gives is not known here: one more model's time for each such guest harness.
    const guestModels = checkPod.guests.filter((g) => g.extraModels === "cheaper").length;
    const runSeconds =
      CHECK_MODEL_SECONDS * (models.length + guestModels + checkPod.levels.length) +
      CHECK_MCP_SECONDS * servers.length +
      CHECK_RUN_MARGIN_SECONDS;
    // The function that gives each Custodian's `proxy` its rules (ADR-0019): the check pod holds the bindings of the
    // keys and of the MCP servers' secrets that its check uses, and a literal value is in its own Secret.
    const names = checkPod.secrets.map((b) => b.name);
    const part = heldPartOf(
      {
        config: opts.config,
        placements: {
          sandbox: [],
          held: [
            {
              pod: object,
              label: "the check pod",
              names,
              byProvider: [],
              egress: { list: [] },
            },
          ],
        },
        // The check pod's `proxy` has the role `instance`, with no Egress list (ADR-0084).
        heldManifest: { version: 1, secrets: checkPod.secrets },
        heldValues: opts.heldValues,
      },
      { pod: object, where: "the check pod", granted: [], models, mcp: servers },
    );
    const literalSecret = part.secret?.name;
    const held = part.held.map((h) =>
      literalSecret !== undefined && h.secret === literalSecret ? { ...h, secret: checkHeldSecret(object) } : h,
    );
    // Built before the apply: a fault in jr2 here is jr2's, never the cluster's refusal.
    const manifest = checkPodObjects({
      name: opts.name,
      namespace,
      object,
      run,
      images: opts.images,
      proxyProbe: KIT_COMMANDS.proxy.probe,
      proxy: { held, targets: part.targets, harnessHeld: part.harnessHeld },
      literals: part.secret?.data ?? {},
      harnessJson: opts.harnessJson,
      harnessEnv: containerEnvOf("harness", opts.config.harness, checkHarnessEnvSecret(object), opts.envFromKeys),
      containerEnvLiterals: containerEnvLiterals(opts.config.harness),
      ...(opts.trust !== undefined ? { trust: opts.trust } : {}),
      clusterCidrs: opts.clusterCidrs,
      models,
      levels: checkPod.levels.map((l) => `${l.level}:${l.model}`),
      guests: checkPod.guests.map((g) => g.word),
      servers,
      priorityClassName: opts.priorityClassName,
      deadlineSeconds: CHECK_START_SECONDS + runSeconds + 60,
    });
    let end: PodEnd | undefined;
    let refused: string | undefined;
    // A person who stops `jr2 up` (Ctrl-C) or a supervisor (SIGTERM) while the check pod lives: its Secrets can hold a
    // literal model key, so they go first, and not at the next `jr2 up` (`removeCheckLeftovers`).
    const unhook = removeOnSignals(() => removeCheckPod(io, kube, object, namespace, ctx));
    try {
      try {
        // Server-side: the trust ConfigMap carries every root, past client-side apply's annotation.
        await applyFirstContact(kube, { manifest, serverSide: true, warn: (line) => activity(io, line), ...ctx });
      } catch (err) {
        // A quota, a Pod Security level or a webhook that refuses the pod: this check pod's fault alone.
        refused = `the cluster refused the check pod's objects: ${errText(err)}`;
      }
      if (refused === undefined) {
        end = await kube.awaitPodEnd({
          namespace,
          name: object,
          container: CHECK_CONTAINER,
          startSeconds: CHECK_START_SECONDS,
          runSeconds,
          onPending: (line) => activity(io, `provider: the check pod is not running yet — ${line}`),
          // Each model's result as it arrives: a check of several slow models is not silence.
          onLog: (log: string) => {
            lastLive = log;
            for (const [model, verdict] of checkVerdicts(log)) {
              live.set(model, verdict);
              if (said.has(model) || verdict.kind === "fault") continue;
              said.add(model);
              sayVerdict(io, model, verdict);
            }
          },
          ...ctx,
        });
      }
    } finally {
      unhook();
      await removeCheckPod(io, kube, object, namespace, ctx);
    }
    // The last log read while the pod ran stands in for an empty final read.
    const output = end?.output || lastLive;
    const verdicts = checkVerdicts(output);
    const started = checkStarts(output);
    const at = { object, images: opts.images };
    for (const p of checkPod.providers) {
      for (const model of p.models) {
        const verdict = verdicts.get(model) ?? live.get(model);
        if (verdict && verdict.kind !== "fault") {
          if (!said.has(model)) sayVerdict(io, model, verdict);
          continue;
        }
        const pod = () => podFault(end!, at);
        const why =
          verdict?.reason ??
          refused ??
          (started.has(model)
            ? `the check pod stopped while it checked this model: ${pod()}`
            : `not checked: the check pod stopped before it reached this model: ${pod()}`);
        faults.push(providerFault(p, model, why));
      }
    }
    // Each thinking level of an Agent's definition. The pod does not call a model at its levels when the model's own
    // check fails, and that fault is said above.
    for (const l of checkPod.levels) {
      const own = verdicts.get(l.model) ?? live.get(l.model);
      if (own === undefined || own.kind === "fault") continue;
      const name = checkName(l.model, l.level);
      const verdict = verdicts.get(name) ?? live.get(name);
      if (verdict && verdict.kind !== "fault") {
        if (!said.has(name)) sayVerdict(io, name, verdict);
        continue;
      }
      const why =
        verdict?.reason ??
        (started.has(name)
          ? `the check pod stopped while it checked this level: ${podFault(end!, at)}`
          : `not checked: the check pod stopped before it reached this level: ${podFault(end!, at)}`);
      faults.push(levelFault(l, why));
    }
    // Each guest harness (ADR-0086): the models that the check pod resolved, and the check of each one that the list
    // above did not name. A refusal of `guestModelsFor` fails the converge with its text.
    const guestVerdicts = guestCheckVerdicts(output);
    for (const [i, g] of checkPod.guests.entries()) {
      // The check names each guest harness by its place in the argv, from 1.
      const verdict = guestVerdicts.get(i + 1);
      if (verdict === undefined) {
        faults.push(
          `provider preflight did not resolve the models of the guest harness of ${g.agents.join(", ")} ` +
            `(${g.model}): ${refused ?? `the check pod stopped before it reached it: ${podFault(end!, at)}`}`,
        );
        continue;
      }
      if (verdict.kind === "fault") {
        faults.push(
          `provider preflight refused the guest harness of ${g.agents.join(", ")}: ${verdict.reason} — give the ` +
            "Agent a model that its guest harness can use, or no guest harness",
        );
        continue;
      }
      activity(
        io,
        `provider: the guest harness of ${g.agents.join(", ")} uses ${verdict.models.join(", ")} (ADR-0086)`,
      );
      for (const model of verdict.models) {
        if (models.includes(model)) continue;
        const p = checkPod.providers.find((v) => model.startsWith(`${v.id}/`));
        const result = verdicts.get(model) ?? live.get(model);
        if (result && result.kind !== "fault") {
          if (!said.has(model)) sayVerdict(io, model, result);
          continue;
        }
        const why =
          result?.reason ??
          (started.has(model)
            ? `the check pod stopped while it checked this model: ${podFault(end!, at)}`
            : `not checked: the check pod stopped before it reached this model: ${podFault(end!, at)}`);
        const fault = p ? providerFault(p, model, why) : `provider preflight failed for model "${model}": ${why}`;
        if (!faults.includes(fault)) faults.push(fault);
      }
    }
    const listings = mcpCheckVerdicts(output);
    const startedMcp = mcpCheckStarts(output);
    for (const m of checkPod.mcp) {
      const verdict = listings.get(m.server);
      const lines = verdict
        ? mcpVerdictLines(m, verdict, opts.mcpUses, CHECK_POD_WHERE)
        : {
            faults: [
              `mcp: "${m.server}" at ${m.url} was not checked from ${CHECK_POD_WHERE}: ` +
                (refused ??
                  (startedMcp.has(m.server)
                    ? `the check pod stopped while it listed this server: ${podFault(end!, at)}`
                    : `the check pod stopped before it reached this server: ${podFault(end!, at)}`)),
            ],
            said: [],
          };
      for (const line of lines.said) {
        if (saidMcp.has(line)) continue;
        saidMcp.add(line);
        activity(io, line);
      }
      for (const fault of lines.faults) if (!faults.includes(fault)) faults.push(fault);
    }
  }
  if (faults.length) throw new Error(faults.join("\n"));
}

/** Where a check runs, for a human: a Harness calls out from an ordinary pod of the Instance's namespace through a
 * `proxy` (ADR-0019, ADR-0052), so one check pod stands for each of them. */
const CHECK_POD_WHERE = "the check pod";

/** The first apply in a new namespace waits for its `default` ServiceAccount: the namespace controller makes it a
 * moment after the namespace, and until then a pod is refused. */
const FIRST_CONTACT_TRIES = 10;
const FIRST_CONTACT_PAUSE_MS = 1000;

/** `kube.apply`, tried again while the namespace has no `default` ServiceAccount yet. Any other refusal is the
 * answer. */
async function applyFirstContact(kube: KubeAdmin, opts: Parameters<KubeAdmin["apply"]>[0]): Promise<void> {
  for (let n = 1; ; n++) {
    try {
      return await kube.apply(opts);
    } catch (err) {
      if (n >= FIRST_CONTACT_TRIES || !/serviceaccount "default" not found/i.test(errText(err))) throw err;
      await new Promise((resolve) => setTimeout(resolve, FIRST_CONTACT_PAUSE_MS));
    }
  }
}

/**
 * The leftovers of earlier runs of THIS Instance (`preflightProviders`), by label: a check pod past its
 * `activeDeadlineSeconds` and `CHECK_ENDED_MARGIN_SECONDS`, in any phase; a check pod that ended more than
 * `CHECK_ENDED_MARGIN_SECONDS` ago; each with its objects; and each object whose pod is gone and that is older than
 * any check pod lives. A live pod, a pod that ended a short time ago and another Instance's objects stay. Every
 * failure here is a warning.
 */
async function removeCheckLeftovers(
  io: Io,
  kube: KubeAdmin,
  name: string,
  namespace: string,
  ctx: { context?: string },
) {
  const selector = `${LABEL_PROVIDER_PREFLIGHT},${LABEL_INSTANCE}=${name}`;
  const since = (at: string | undefined) => (Date.now() - Date.parse(at ?? "")) / 1000;
  try {
    type CheckObject = KubeObject & {
      metadata: { creationTimestamp?: string };
      spec?: { activeDeadlineSeconds?: number };
      status?: {
        phase?: string;
        containerStatuses?: Array<{ name?: string; state?: { terminated?: { finishedAt?: string } } }>;
      };
    };
    const pods = await kube.listJson<CheckObject>({ kind: "pod", selector, namespace, ...ctx });
    const named = new Set(pods.map((p) => p.metadata.name));
    for (const p of pods) {
      // Past its deadline and the margin, in any phase: a pod that no node took has no start time, so the kubelet
      // never applies `activeDeadlineSeconds` to it, and its Secret can hold a key.
      const deadline = (p.spec?.activeDeadlineSeconds ?? 0) + CHECK_ENDED_MARGIN_SECONDS;
      if (since(p.metadata.creationTimestamp) > deadline) {
        await removeCheckPod(io, kube, p.metadata.name, namespace, ctx);
        continue;
      }
      if (!["Succeeded", "Failed"].includes(p.status?.phase ?? "")) continue;
      const finished = p.status?.containerStatuses?.find((c) => c.name === CHECK_CONTAINER)?.state?.terminated
        ?.finishedAt;
      if (!(since(finished ?? p.metadata.creationTimestamp) > CHECK_ENDED_MARGIN_SECONDS)) continue;
      await removeCheckPod(io, kube, p.metadata.name, namespace, ctx);
    }
    for (const kind of ["configmap", "secret", "networkpolicy"]) {
      for (const o of await kube.listJson<CheckObject>({ kind, selector, namespace, ...ctx })) {
        const owner = checkObjectOwner(o.metadata.name);
        if (named.has(owner) || !(since(o.metadata.creationTimestamp) > CHECK_LEFTOVER_SECONDS)) continue;
        await kube.deleteObject({ kind, name: o.metadata.name, namespace, wait: false, ...ctx });
      }
    }
  } catch (err) {
    activity(io, `warning: provider: the leftovers of an earlier preflight were not removed (${errText(err)})`);
  }
}

/** One check pod's objects, deleted; a failure is a warning, so it hides no check's answer. */
async function removeCheckPod(io: Io, kube: KubeAdmin, object: string, namespace: string, ctx: { context?: string }) {
  for (const { kind, name } of checkPodObjectNames(object)) {
    try {
      await kube.deleteObject({ kind, name, namespace, wait: false, ...ctx });
    } catch (err) {
      activity(
        io,
        `warning: provider: ${kind} ${name} was not deleted (${errText(err)}) — the next \`jr2 up\` removes it`,
      );
    }
  }
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The name of one check of a model, for a human and as the key of its result: the model, or the model at a level. */
const checkName = (model: string, level?: string): string =>
  level === undefined ? model : `${model} at thinkingLevel "${level}"`;

/** One thinking level's preflight failure: the Agents that have it, and what to change. The model's own check did not
 * fail, so the key, the host and the model's id are not the cause. */
function levelFault(l: CheckedLevel, fault: string): string {
  return (
    `provider preflight failed for model ${checkName(`"${l.model}"`, l.level)}, which ${l.agents.join(", ")} ` +
    `${l.agents.length === 1 ? "has" : "have"} (from ${CHECK_POD_WHERE}, as a Turn calls it): ${fault}\n` +
    "  - the same call with no thinkingLevel did not fail, so the key, the host and the model id are not the cause\n" +
    "  - the endpoint may not take this level for the model: set a thinkingLevel that it takes in the Agent's definition"
  );
}

/** One model's result that does not fail the converge, said as it comes. */
function sayVerdict(io: Io, model: string, verdict: CheckVerdict) {
  if (verdict.kind === "ok") activity(io, `provider: ${model} reachable, and it completed a tool call`);
  else if (verdict.kind === "busy") {
    activity(io, `warning: provider: ${model} answered with the key, but is busy — ${verdict.reason} (ADR-0064)`);
  } else if (verdict.kind === "warn") {
    activity(io, `warning: provider: ${model} answered with the key — ${verdict.reason}`);
  }
}

/** One model's preflight failure: the model, the host, and the likely causes. */
function providerFault(p: CheckedProvider, model: string, fault: string): string {
  const hosts = p.hosts.join(", ") || `the host of "${p.id}"`;
  // A model that loads on first use (Ollama, a large vLLM model) can take longer than the bound. Only where jr2 cannot
  // know the endpoint: the custom provider, or a gateway.
  const slow =
    (p.custom || p.gateway) && /no answer in \d+ s|no verdict in \d+ s|time ran out/.test(fault)
      ? "  - a model that loads on first use can take longer than the check waits: run `jr2 up` again once it has loaded\n"
      : "";
  // The Custodian's 502 names a failed TLS handshake (ADR-0059): then the TLS of the host is the likely cause, and
  // comes first.
  const tls = tlsCauses(fault);
  if (p.custom) {
    // The custom provider's own causes (ADR-0018): an endpoint that jr2 knows nothing of but its url.
    return (
      `provider preflight failed for model "${model}" against ${hosts} (from ${CHECK_POD_WHERE}, as a Turn calls it): ` +
      `${fault}\n` +
      slow +
      tls +
      // A refused key: the endpoint answered, so the key comes first and the reach is not it.
      (refusedKey(fault)
        ? (p.keys.length
            ? `  - the held secret ${p.keys.join(" or ")} may be wrong (harness.provider.secret)\n`
            : "  - the endpoint wants a key: set harness.provider.secret\n") +
          "  - the model id must be exactly what the endpoint serves (vLLM: GET /v1/models)"
        : "  - localhost never works from a pod; use a LAN address\n" +
          "  - the model id must be exactly what the endpoint serves (vLLM: GET /v1/models)\n" +
          "  - vLLM needs --enable-auto-tool-choice and a matching --tool-call-parser\n" +
          '  - stop reason "length" means the model ran out of tokens before the call (a thinking model reasons first)' +
          (p.keys.length ? `\n  - the held secret ${p.keys.join(" or ")} may be wrong (harness.provider.secret)` : ""))
    );
  }
  const key = p.keys.length
    ? `  - the held secret ${p.keys.join(" or ")} may be empty, wrong, or without access to this model (\`secrets\` in jr2.config.ts)\n`
    : `  - no Harness holds a key of "${p.id}": add its key to \`secrets\`` +
      (Object.keys(MODEL_KEYS).some((n) => MODEL_KEYS[n]!.providers.includes(p.id))
        ? ` (${Object.keys(MODEL_KEYS)
            .filter((n) => MODEL_KEYS[n]!.providers.includes(p.id))
            .join(" or ")})\n`
        : `; jr2 knows no key name of "${p.id}" ` +
          "(when pi does not know the id either, the line above says that it resolves to nothing)\n");
  // The likely cause first: a provider that refused the key answered, so the egress is not it.
  const egress = `  - the pods may have no egress to ${hosts} (a NetworkPolicy, a firewall, no route out of the cluster)\n`;
  const causes = refusedKey(fault) ? key : egress + key;
  return (
    `provider preflight failed for model "${model}" toward ${hosts} (from ${CHECK_POD_WHERE}, through its proxy, ` +
    `as a Turn calls it): ${fault}\n` +
    slow +
    tls +
    causes +
    (p.gateway
      ? `  - harness.catalog.${p.id}.baseUrl (${p.gateway}) may not answer, or may not serve "${model.slice(p.id.length + 1)}" ` +
        "(a LiteLLM model_name alias)\n"
      : "") +
    // The certificate's cause, first, already names harness.caBundle.
    (tls === CERTIFICATE_CAUSE ? "" : "  - a private CA on that path must be in harness.caBundle\n")
  ).replace(/\n$/, "");
}

/** One Agent's use of one remote MCP server, as the walk read it: the allowlist, or `"*"`. */
export type McpUse = { workflow: string; slot: string; server: string; tools: readonly string[] | "*" };

/** One MCP server's result line (`preflight-line.ts` in `@jr2/harness`). */
type McpCheckVerdict = { kind: "listed"; tools: string[] } | { kind: "refused" | "warn" | "fault"; reason: string };

/** The check container's `jr2.preflight` lines (`preflight-line.ts` in `@jr2/harness`), read in
 * the log form: a line that is not wholly in the form is not a result. */
function preflightLines(output: string): Map<string, string>[] {
  const out: Map<string, string>[] = [];
  for (const line of output.split("\n")) {
    const read = readLogLine(line);
    if (read?.family === "preflight") out.push(read.pairs);
  }
  return out;
}

/** The `<key>1` … `<key><n>` values of a line, `n` from `count`'s value; undefined when the count is
 * not a count, or a value is missing. A value that the writer cut (`cut=`) is undefined too, unless
 * `cutMark` is given: then it is the kept start and the mark. */
function numbered(pairs: Map<string, string>, count: string, key: string, cutMark?: string): string[] | undefined {
  const raw = pairs.get(count);
  if (raw === undefined || !/^\d{1,5}$/.test(raw)) return undefined;
  const cut = new Set((pairs.get("cut") ?? "").split(","));
  const listed: string[] = [];
  for (let i = 1; i <= Number(raw); i++) {
    const value = pairs.get(`${key}${i}`);
    if (value === undefined) return undefined;
    if (cut.has(`${key}${i}`)) {
      if (cutMark === undefined) return undefined;
      listed.push(value + cutMark);
    } else listed.push(value);
  }
  return listed;
}

/** The mark after the kept start of a tool name that the check cut. Such a name is longer than any
 * name an allowlist can hold (an MCP tool name is at most 128 characters), so it matches none. */
const CUT_NAME = "… (cut)";

/** The servers whose listing began (`start` lines). */
export function mcpCheckStarts(output: string): Set<string> {
  const started = new Set<string>();
  for (const pairs of preflightLines(output)) {
    const server = pairs.get("mcp");
    if (server !== undefined && pairs.get("result") === "start") started.add(server);
  }
  return started;
}

/** Each MCP server's verdict, off the check container's output lines (`preflight-line.ts` in
 * `@jr2/harness`, held to this parser by a test). A list that does not read is the check's fault. */
export function mcpCheckVerdicts(output: string): Map<string, McpCheckVerdict> {
  const verdicts = new Map<string, McpCheckVerdict>();
  for (const pairs of preflightLines(output)) {
    const server = pairs.get("mcp");
    const result = pairs.get("result");
    if (server === undefined) continue;
    if (result === "refused" || result === "warn" || result === "fault") {
      verdicts.set(server, { kind: result, reason: joinLogParts(pairs, "reason") ?? "" });
      continue;
    }
    if (result !== "listed") continue;
    const tools = numbered(pairs, "tools", "tool", CUT_NAME);
    verdicts.set(
      server,
      tools !== undefined
        ? { kind: "listed", tools }
        : { kind: "fault", reason: `the check wrote a tool list that is not a list of names — a jr2 defect` },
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
        `warning: mcp: "${m.server}" at ${m.url} did not answer from ${where} (${verdict.reason}) — its ` +
          "tool names are not checked; a Turn of an Agent that names it fails if it does not answer then (ADR-0079)",
      ],
      faults: [],
    };
  }
  if (verdict.kind === "fault") {
    return { said: [], faults: [`mcp: "${m.server}" was not checked from ${where}: ${verdict.reason}`] };
  }
  if (verdict.kind === "refused") {
    return {
      said: [],
      faults: [
        `mcp: "${m.server}" at ${m.url} refused the request from ${where} (HTTP ${verdict.reason}) — ` +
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

/** The models whose check began (`start` lines, `preflight-line.ts`), each level of a model under its own name
 * (`checkName`): a model with a start and no
 * verdict was on when the pod stopped; a model with neither was never reached. */
export function checkStarts(output: string): Set<string> {
  const started = new Set<string>();
  for (const pairs of preflightLines(output)) {
    const model = pairs.get("model");
    if (model !== undefined && pairs.get("result") === "start") started.add(checkName(model, pairs.get("thinking")));
  }
  return started;
}

/** What the check made of each guest harness (`preflight-line.ts` in `@jr2/harness`, held to this parser by a test),
 * by the place of its argv word after `--guest`, from 1: its models, or its fault. */
export function guestCheckVerdicts(
  output: string,
): Map<number, { kind: "models"; models: string[] } | { kind: "fault"; reason: string }> {
  const verdicts = new Map<number, { kind: "models"; models: string[] } | { kind: "fault"; reason: string }>();
  for (const pairs of preflightLines(output)) {
    const raw = pairs.get("guest");
    const result = pairs.get("result");
    if (raw === undefined || !/^[1-9]\d{0,4}$/.test(raw)) continue;
    const guest = Number(raw);
    if (result === "fault") {
      verdicts.set(guest, { kind: "fault", reason: joinLogParts(pairs, "reason") ?? "" });
      continue;
    }
    if (result !== "models") continue;
    const models = numbered(pairs, "models", "model");
    verdicts.set(
      guest,
      models !== undefined
        ? { kind: "models", models }
        : { kind: "fault", reason: "the check wrote a list of models that does not read — a jr2 defect" },
    );
  }
  return verdicts;
}

/** Each model's verdict, and that of each level of it under its own name (`checkName`), off the check container's
 * output lines (`preflight-line.ts` in `@jr2/harness`, held to this parser by a test). A line that is not a result is not a verdict. */
export function checkVerdicts(output: string): Map<string, CheckVerdict> {
  const verdicts = new Map<string, CheckVerdict>();
  for (const pairs of preflightLines(output)) {
    const model = pairs.get("model");
    const result = pairs.get("result");
    if (model === undefined) continue;
    const name = checkName(model, pairs.get("thinking"));
    if (result === "ok") verdicts.set(name, { kind: "ok" });
    else if (result === "fault" || result === "busy" || result === "warn")
      verdicts.set(name, { kind: result, reason: joinLogParts(pairs, "reason") ?? "" });
  }
  return verdicts;
}

/**
 * Why a check pod said nothing of a model, from how it ended (`PodEnd`): the hint follows the reason
 * the kubelet gave. The check pod has no Sandbox placement: it lands where an ordinary pod of the Instance's namespace
 * lands (ADR-0052). Its env names only its own ConfigMap, and its volumes are its own objects (`checkPodObjects`) and
 * the Secret that a Held secret's `valueFrom` names (ADR-0019). Exported for its test.
 */
export function podFault(end: PodEnd, pod: { object: string; images: { harness: string; proxy: string } }): string {
  const said = end.reasons.length ? ` (${end.reasons.join("; ")})` : "";
  const stuck = end.stuck ?? "";
  const o = pod.object;
  if (/ErrImagePull|ImagePullBackOff|InvalidImageName/.test(stuck)) {
    // `stuck` starts with the name of the container that cannot start.
    const image = stuck.startsWith(`${CHECK_PROXY_CONTAINER}:`) ? pod.images.proxy : pod.images.harness;
    return (
      `the check pod cannot start: ${stuck}${said} — a node cannot pull ${image}; the check pod lands where an ` +
      "ordinary pod of the Instance's namespace lands (ADR-0052): check `registry` or `kitRegistry`, and that the " +
      "cluster's nodes can pull from it"
    );
  }
  if (/CreateContainerConfigError/.test(stuck)) {
    // The env of the check container names the harness config in its own ConfigMap, and each Secret and ConfigMap of
    // `harness.env` and `harness.envFrom` (ADR-0076).
    return (
      `the check pod cannot start: ${stuck}${said} — a Secret or a ConfigMap that harness.env or harness.envFrom names ` +
      "is missing, or does not hold the key that harness.env names: make sure that it exists in the Instance's " +
      `namespace. Else the harness config in the ConfigMap ${o} is missing, which \`jr2 up\` wrote before the pod; ` +
      "a jr2 defect, not a fault of the provider: run `jr2 up` again"
    );
  }
  if (stuck.startsWith("FailedMount")) {
    // A volume of the check pod: an object that `jr2 up` wrote before the pod, or the user's Secret of a Held secret.
    return (
      `the check pod cannot start: ${stuck} — a volume of it is missing. The ConfigMaps ${o} and ${o}-trust and ` +
      `the Secret ${checkHeldSecret(o)} (the literal values of the Held secrets) are jr2 up's own: when one is ` +
      "missing, that is a jr2 defect, not a fault of the provider: run `jr2 up` again. A Secret that a Held " +
      "secret's `valueFrom` names is the cluster's: make sure that it exists and holds that key"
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
      : `the check pod did not start in ${CHECK_START_SECONDS}s${said} — no node fits it (it lands where an ordinary ` +
          "pod of the Instance's namespace lands, ADR-0052), or its image pulls are slow";
  }
  if (end.crashed) {
    // A container that crashes at its start: its own last line says why, where the check container wrote nothing.
    return `the check pod ended ${end.phase}${said} — its container ${end.crashed.container} said: ${end.crashed.line}`;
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
      `repos: ${repos.length} bound Repo(s) — the Repo cache clones each one the first time that a Sandbox needs it ` +
        "(`jr2 status` prints each Repo that the cache knows) (ADR-0051)",
    );
  }
}
