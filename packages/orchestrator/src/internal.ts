// @jr2/orchestrator/internal — NOT for workflow authors. What the kit's own packages share that is
// not on the Authoring surface (index.ts): the run host, the HTTP API, the Harness wire, the
// Custodian, the Effector's wire, the cluster names, the load walk. The CLI, the e2e suite, and any
// other kit package that imports this one use it. No stability promise: any name here can change or
// go in any release, so a workflow or a `jr2.config.ts` that imports it is wrong, whatever compiles.
//
// It also has the names of index.ts that a kit file uses, so a kit file imports one specifier. The
// Orchestrator does NOT speak MCP (ADR-0013): the Harness presents the Menu to its model itself, and
// reaches the surface here through the Custodian in its pod.
//
// Named exports only, never `export *`: a name is here when a file outside this package uses it, or
// when the compiler needs it for one (the last group), and it goes with its last user. The generated
// Reference is such a user: each type that a route of `HTTP_ROUTES` names must be here. A test of this
// package imports the source file.

// The Authoring surface, as far as a kit file uses it.
export {
  agent,
  chartSchemaFor,
  customize,
  defineEvent,
  fail,
  fromPick,
  gate,
  jr2Setup,
  openBody,
  pool,
  source,
  workspace,
} from "./index.ts";
export type { AgentDefinition, EgressEntry, JR2Config, OpenBodyDeclaration, OpenBodyOutput } from "./index.ts";

// lib: hashes, and the CA of an Instance.
export { assemblyHash, contentHash } from "./lib/content-hash.ts";
export { issueCa, issueLeaf } from "./lib/pki.ts";
export type { Pem } from "./lib/pki.ts";

// config: `jr2.config.ts`, the cluster names, the tokens and the credentials of an Instance.
export type { CallerRecord, RunStarter } from "./config/callers.ts";
export {
  CUSTOM_PROVIDER_APIS,
  KIT_VERSION,
  STATE_VOLUME_DEFAULT,
  functionBounds,
  gitCredentialSecrets,
  gitTokenSecretName,
  isSshUrl,
  isStdioServer,
  loadConfig,
  matchCredential,
  mcpTimeoutMs,
  serviceMonitorLabels,
} from "./config/config.ts";
export type {
  GitCredential,
  HarnessConfig,
  PriorityClasses,
  SandboxConfig,
  SandboxPlacement,
  Scopes,
  Toleration,
} from "./config/config.ts";
export { DOCKERD_CONTAINER, SANDBOX_PRIVILEGED_POLICY } from "./config/docker.ts";
export { parseEgressList } from "./config/egress.ts";
export type { EgressItem } from "./config/egress.ts";
export { GIT_TOKEN_FILE, LABEL_GIT_CLONE, gitClonesOf } from "./config/git-clone.ts";
export type { GitClone } from "./config/git-clone.ts";
export { LABEL_GIT_PUSH, gitPushSecretName, gitPushesOf } from "./config/git-push.ts";
export type { GitPush } from "./config/git-push.ts";
export { containerEnvLiterals, containerEnvOf, envFromSkipped } from "./config/harness-env.ts";
export type { ContainerEnvEntry, EnvFromKeys } from "./config/harness-env.ts";
export { heldHostFault, heldHostRefusal, heldSecretsOf, workspaceHeldPod } from "./config/held-secrets.ts";
export type { HeldBinding, HeldManifest } from "./config/held-secrets.ts";
export { imageContextDigest } from "./config/images.ts";
export type { ImageRefs } from "./config/images.ts";
export { MODEL_KEYS } from "./config/model-keys.generated.ts";
export { DIGEST_SECRETS, MOUNTED_CONFIGMAPS, configMapDigest } from "./config/mount-digest.ts";
export {
  ANNOTATION_WORKSPACE_PATH,
  CALLER_DIGESTS_KEY,
  CALLER_DIGESTS_MOUNT,
  CALLER_DIGESTS_SECRET,
  CA_CONFIGMAP,
  GIT_SSH_SECRET,
  HARNESS_CONFIG_KEY,
  HARNESS_ENV_SECRET,
  HOLD_HELD,
  HOLD_RELEASED,
  HOOK_DIGESTS_KEY,
  HOOK_DIGESTS_MOUNT,
  HOOK_DIGESTS_SECRET,
  IMAGES_CONFIGMAP,
  IMAGES_KEY,
  IMAGES_MOUNT,
  INSTANCE_CUSTODIAN_HARNESS_SECRET,
  INSTANCE_HARNESS_HELD_POD,
  INSTANCE_SECRET,
  LABEL_POD_CREATED,
  LABEL_SANDBOX_WORKSPACE,
  METRICS_PORT,
  ORCHESTRATOR_PORT,
  ORCHESTRATOR_SERVICE,
  PRIORITY_CLASS_CONTROL,
  PRIORITY_CLASS_SANDBOX,
  REPO_CACHE,
  SANDBOX_ENV_SECRET,
  SERVICE_ACCOUNT_CA,
  STATE_PVC,
  callerTokenSecret,
  heldSecretsSecret,
  workspaceLabel,
} from "./config/names.ts";
export { repoHostFault, repoIdentity } from "./config/repo-identity.ts";
export { cpuMillis, formatCpu, formatMemory, memoryBytes, resolveSize, splitSize } from "./config/size.ts";
export type { ResolvedSize } from "./config/size.ts";
export {
  CALLER_TOKEN_PREFIX,
  ON_BEHALF_OF_HEADER,
  ON_BEHALF_OF_MAX,
  callerTokenDigest,
  controlToken,
  mintCallerToken,
} from "./config/tokens.ts";
export type { Caller } from "./config/tokens.ts";

// turns: the Agent's actor, the Harness wire and its client, and what a Turn tells of its run.
export { agentActorWith } from "./turns/actor.ts";
export type {
  AgentAdmission,
  AgentAdmitOptions,
  AgentRunInput,
  AgentRunPort,
  AgentTurnInput,
  AgentTurnPlacement,
  MemoryKill,
} from "./turns/actor.ts";
export { isAgent, requireBoundAgent } from "./turns/agent.ts";
export { GUEST_CATALOG } from "./turns/guest-catalog.generated.ts";
export type { GuestHarnessSpec } from "@jr2/agent-protocol/wire";
export { guestHarnessSpecOf, namedExtraModels, onGuestApi } from "./turns/guest-harness.ts";
export { createHarnessClient } from "./turns/harness-client.ts";
export { HARNESS_TLS_PORT } from "./turns/harness-transport.ts";
export { INCIDENT_KINDS } from "./turns/incidents.ts";
export type { Incident, IncidentKind, WorkspaceFigures } from "./turns/incidents.ts";
export { DISPATCHED_BY_HEADER } from "./turns/registration.ts";
export type {
  ChildErrorMarker,
  DispatchedBy,
  GateMarker,
  HookRefusedMarker,
  PlacingMarker,
  PlacingWait,
  ReplacementWait,
  PoolMarker,
} from "./turns/registration.ts";
export { startStubHarness } from "./turns/stub-harness.ts";
export type { Admission, RunningStubHarness, StubScript } from "./turns/stub-harness.ts";
export { CHART_WORD, OTHER_WORD } from "./turns/tap.ts";
export { traceIdOf } from "./turns/trace-id.ts";
export type { RunUsage, UsageRest, UsageRow } from "./turns/usage.ts";
export { inputSchemaOf, seatLine, vocabularyOf } from "./turns/vocabulary.ts";
export type { ModelUsage } from "@jr2/agent-protocol/wire";

// effects: the Effector's wire, and the view of a Command pod.
export type { CommandView } from "./effects/command-pods.ts";
export { targetText } from "./effects/effect.ts";
export { EffectStateShape, MAC_PATH } from "./effects/effector-wire.ts";
export { FUNCTION_PORT, MAX_ASSEMBLY_TREE_BYTES } from "./effects/function-wire.ts";

// authoring: what the load walk reads off a Machine, and the port of a Sandbox.
export { openBodiesOf } from "./authoring/open-body.ts";
export { asMachine, partsOf, withCallsOf } from "./authoring/parts.ts";
export type {
  CarriedEffect,
  CarriedImage,
  CarriedRepo,
  CarriedScript,
  CarriedSize,
  WorkspacePod,
} from "./authoring/parts.ts";
export type { Continuity, PlaceRequest, ProvisionedRepo, SandboxPort } from "./authoring/workspace.ts";

// cluster: the views of the objects, and the listener for Harnesses with its keys.
export { assemblyCommandId, commandView } from "./cluster/command-object.ts";
export { HARNESS_LISTENER_PORT, harnessListener } from "./cluster/harness-listener.ts";
export { placementKey, placementSeed } from "./cluster/placement-key.ts";
export { assemblyWorkspaceId, statusText, workspaceView } from "./cluster/workspace-object.ts";
export type { WorkspaceView } from "./cluster/workspace-object.ts";

// chart: the door of a Chart, and its files.
export { ChartRefusal, chartBriefingOf } from "./chart/chart.ts";
export { CHART_FILE, chartFileRefusals } from "./chart/charts.ts";
export { doorCompat } from "./chart/door-compat.ts";
export { admitWrapperChart, chartWrapperMachineOf } from "./chart/open-body-actor.ts";

// assembly: what `jr2 up` packs and publishes, and the checks of it.
export {
  dispatchRefusals,
  doorRefusals,
  gateLookWarnings,
  gateScopeChecks,
  guestHarnessRefusals,
  mcpRefusals,
  mcpUrlRefusals,
  nodeClassRefusals,
  openPartRefusals,
  placementWalkOf,
  withTitles,
  scheduleRefusals,
  standingPoolLines,
  standingPoolRefusals,
} from "./assembly/assembly-checks.ts";
export type { LoadedWorkflow } from "./assembly/assembly-checks.ts";
export type { EffectMarker, ScriptProgram } from "./effects/effect.ts";
export { functionRefusals, functionViews, scriptNodeClasses } from "./assembly/functions.ts";
export type { QueryView, ScriptView } from "./assembly/functions.ts";
export { packAssembly, packFunctionTree } from "./assembly/assembly-tar.ts";
export type { AssemblyView } from "./assembly/assembly.ts";
export {
  claimedNamesOf,
  refuseEffectSecrets,
  secretPlacementsOf,
  storedValueLength,
  storedValueSha256,
} from "./assembly/secret-placement.ts";
export type {
  EffectorPlan,
  HeldPodPlan,
  PlacementWalk,
  SandboxEffectorPlan,
  SecretPlacements,
} from "./assembly/secret-placement.ts";

// runs: the run host, its store, and its views (ADR-0009).
export { machineBodies, serializeMachine } from "./runs/machine-doc.ts";
export type { MachineBodyDoc, MachineDoc, MachineStateDoc, MachineTransitionDoc } from "./runs/machine-doc.ts";
export { RunHost } from "./runs/run-host.ts";
export type {
  AgentDeliveryReceipt,
  AgentSurfaceView,
  GateInboxEntry,
  GateView,
  RunChild,
  RunEffect,
  RunFunction,
  RunObservation,
  RunStatus,
  RunWaiting,
  StandingView,
  WorkflowDef,
  WorkflowListing,
} from "./runs/run-host.ts";
export { placingOf } from "./runs/run-list.ts";
export type { RunPage, RunSummary, ShownStatus } from "./runs/run-list.ts";
export { SqliteSnapshotStore } from "./runs/snapshot-store.ts";
export type { HookLogLine } from "./runs/snapshot-store.ts";

// telemetry: the tables of the metrics and the spans, which the Reference pages read too (ADR-0087).
export { METRICS_PATH } from "./telemetry/metrics-listener.ts";
export {
  MAX_SERIES,
  METRICS,
  NONE_WORD,
  OPENMETRICS_CONTENT_TYPE,
  UNKNOWN_WORD,
  ZEROED_FOR_WORKFLOW,
  canonicalNumber,
} from "./telemetry/metrics.ts";
export type { LabelName, MetricDef } from "./telemetry/metrics.ts";
export { encodeSpans } from "./telemetry/trace-export.ts";
export { MAX_ATTRIBUTE_CHARS, MAX_SPAN_EVENTS, SPANS } from "./telemetry/trace.ts";
export type { Span, SpanAttrDef, SpanDef } from "./telemetry/trace.ts";

// server: the HTTP API with its route table, and the load of an Instance's modules.
export type { HookOutcome } from "./server/hooks.ts";
export { HTTP_ROUTES, createApp } from "./server/http.ts";
export type { HttpBand, HttpRoute } from "./server/http.ts";
export { defaultImageContext, discoverModules, loadCharts, loadWorkflows } from "./server/instance.ts";

// The types that no file writes and the compiler needs: the inferred type of an export names them, in the
// CLI, `packages/machines`, `e2e` and `evals`. Where a tsconfig.json has `declaration: true`, as that of a
// package of Machines can, such an export (a Machine, for example) is TS2742 without them.
// packages/machines/test/exported-types.ts holds the parts that such a package shares.
export type { AgentLogic, AgentRunReceiveEvent } from "./turns/actor.ts";
export type { EventDef } from "./turns/define-event.ts";
export type { FailSlot, FailureInput } from "./turns/fail.ts";
export type { CommandInput, CommandWorktree, NotWorktreeKeys, OpenCommandInput } from "./effects/command-parts.ts";
export type { Arg, EffectLogic, EffectSnapshot, OnlyReads, Unknown } from "./effects/effect.ts";
export type { HttpOpenParts, OpenSecret, OpenSecretMark, Secret, Text } from "./effects/http-parts.ts";
export type { McpCallOutput } from "./effects/effector-wire.ts";
export type { McpOpenParts } from "./effects/mcp-effect.ts";
export type { OpenEffect } from "./effects/open-effect.ts";
export type { PushInput } from "./effects/sandbox-effect.ts";
export type { NoInput, QueryEffect } from "./effects/query-effect.ts";
export type { ScriptEffect } from "./effects/script-effect.ts";
export type { GateSlot, PlainGate } from "./authoring/gate.ts";
export type { OpenBodyLogic } from "./authoring/open-body.ts";
export type { PoolMachine, StandingPoolMachine } from "./authoring/pool.ts";
export type { WorkflowEvent } from "./authoring/setup.ts";
export type { WorkspaceMachine } from "./authoring/workspace.ts";
export type { EffectorMcpServer, EffectorTargetConfig } from "./assembly/secret-placement.ts";
