// @jr2/orchestrator/internal — NOT for workflow authors. Everything the kit's own packages share
// that is not on the Authoring surface (index.ts): the run host, the HTTP API, the Harness wire,
// the Custodian, the Effector wire, the cluster names, the load walk. The CLI, the e2e suite,
// and any other kit package that imports this one use it. No stability promise: any
// name here can change or go in any release, so a workflow or a `jr2.config.ts` that imports it
// is wrong, whatever compiles.
//
// It is the whole of index.ts plus the rest, so a kit file imports one specifier. The Orchestrator
// does NOT speak MCP (ADR-0013): the Harness presents the Menu to its model itself, and reaches the
// surface here through the Custodian in its pod.

export * from "./index.ts";

// The wire contract (ADR-0011): `defineEvent` is on the surface; the rest is the kit's.
export * from "@jr2/agent-protocol";
export * from "./turns/agent.ts";
export * from "./effects/effect.ts";
export * from "./effects/command-pods.ts";
export * from "./turns/exec-port.ts";
export * from "./effects/command-effect.ts";
export * from "./effects/http-parts.ts";
export * from "./effects/http-effect.ts";
export * from "./effects/sandbox-effect.ts";
export * from "./effects/dispatch-effect.ts";
export * from "./effects/mcp-effect.ts";
export type { EffectBinding, OpenEffect, OpenEffectPart } from "./effects/open-effect.ts";
export { openPartsText } from "./effects/open-effect.ts";
export * from "./effects/effector-wire.ts";
export * from "./turns/pick.ts";
export * from "./authoring/steer.ts";
export * from "./turns/notices.ts";
export * from "./chart/chart.ts";
// The Open body and the Chart by name: a helper that these files share with each other stays in them.
export {
  ChartSizeFault,
  jsonOver,
  jsonSize,
  MAX_CONTEXT_SIZE,
  MAX_PATH_INDEX,
  pathSegments,
  referencesOf,
  resolveReferences,
  resolveSource,
} from "./chart/references.ts";
export {
  CHART_INPUT_KEY,
  chartInputOf,
  compileChart,
  PLACEMENT_KEYS,
  READY_GUARD,
  slotFolderFault,
  type CompileOptions,
  type OpenBodyOptions,
} from "./chart/compile.ts";
export * from "./chart/open-body-actor.ts";
export {
  attachLent,
  declarationFaults,
  durationMs,
  GENERIC_ACTIONS,
  isOpenBody,
  lentIn,
  lentOf,
  MAX_CHART_SIZE,
  openBodiesOf,
  openBodyDeclarationOf,
  type Ceilings,
  type Lends,
  type LentParts,
  type OpenBodyDeclaration,
  type OpenBodyInput,
  type OpenBodyLogic,
  type OpenBodyOutput,
  type OpenBodySlot,
} from "./authoring/open-body.ts";
export * from "./chart/charts.ts";
export * from "./authoring/parts.ts";
export * from "./turns/guest-harness.ts";
export * from "./config/size.ts";
export * from "./config/docker.ts";
export * from "./authoring/customize.ts";
export * from "./turns/ambient.ts";
export * from "./config/config.ts";
export * from "./config/egress.ts";
export * from "./config/repo-identity.ts";
export * from "./authoring/pool.ts";
export * from "./authoring/setup.ts";
export { sentBy } from "./turns/party.ts";
export * from "./turns/vocabulary.ts";
export * from "./config/tokens.ts";
// What a run records of its Callers (ADR-0078): the CLI's `jr2 status` walks `startedBy`.
export type { CallerRecord, GateAnswer, RunStarter } from "./config/callers.ts";
export * from "./runs/durability.ts";
export * from "./runs/snapshot-store.ts";
// The run listing of `GET /runs` (ADR-0009): the CLI reads its summary and its query words.
export * from "./runs/run-list.ts";
export * from "./turns/actor.ts";
// The `gate` actor: jr2Setup pre-registers it and a state invokes it as `src: "gate"` (ADR-0015).
// The Authoring surface has `gate({ … })`, a Gate slot that hears a Hook (ADR-0011).
export * from "./authoring/gate.ts";
// The Failure's brand stays in fail.ts, and so does the logic that throws it: the kit makes a Failure
// only through `fail()` and `workspace()`, which imports that logic from fail.ts (ADR-0073).
export { failurePayload, isFailSlot } from "./turns/fail.ts";
export type { Failure, FailSlot, FailureInput } from "./turns/fail.ts";
export * from "./authoring/workspace.ts";
export * from "./config/images.ts";
export * from "./lib/content-hash.ts";
export * from "./assembly/assembly-tar.ts";
export * from "./assembly/assembly.ts";
export * from "./assembly/assembly-checks.ts";
export * from "./config/mount-digest.ts";
export * from "./config/model-keys.ts";
export * from "./config/held-secrets.ts";
export * from "./assembly/secret-placement.ts";
export * from "./config/git-push.ts";
export * from "./config/git-clone.ts";
export { DURABLE_TMP, fsyncPath, writeDurably } from "./lib/durable-file.ts";
export * from "./lib/pki.ts";
export * from "./config/harness-env.ts";
export * from "./cluster/workspace-kube.ts";
export * from "./cluster/workspace-object.ts";
export * from "./cluster/command-object.ts";
export * from "./cluster/command-kube.ts";
export * from "./cluster/workspace-watch.ts";
// Type-only: what a workflow event delivery looks like (the registration TABLE stays internal
// even here — ADR-0011).
export type {
  ChildErrorMarker,
  DeliveredEvent,
  GateMarker,
  HookRefusedMarker,
  PlacingMarker,
  PlacingWait,
  PoolMarker,
  RunMarker,
  SourceVerdictLine,
  TurnMarker,
} from "./turns/registration.ts";
export type { HookOutcome } from "./server/hooks.ts";
export type { HookLogLine } from "./runs/snapshot-store.ts";
export * from "./runs/machine-doc.ts";
export * from "./runs/run-host.ts";
export { INCIDENT_KINDS, type Incident, type IncidentKind, type WorkspaceFigures } from "./turns/incidents.ts";
// The Usage of a run as `RunStatus` shows it (ADR-0087): the CLI's mirror and the Console read it.
export { OTHER_MODEL, type ModelUsage, type RunUsage, type UsageRest, type UsageRow } from "./turns/usage.ts";
// The metrics (ADR-0087): the table that the Reference page and the dashboards' test read, the
// registry, the writer, the tap and the listener.
export * from "./telemetry/metrics.ts";
export * from "./telemetry/metrics-tap.ts";
export * from "./telemetry/metrics-listener.ts";
export * from "./turns/tap.ts";
// The spans (ADR-0087): the ids and the table that the Reference page reads.
export * from "./telemetry/trace.ts";
export { traceIdOf } from "./lib/trace-id.ts";
// The encoder of the OTLP body, which the collector test of e2e/lib reads (ADR-0087).
export { encodeSpans, type TraceResource } from "./telemetry/trace-export.ts";
export * from "./server/http.ts";
export * from "./turns/harness-client.ts";
export * from "./turns/stub-harness.ts";
export * from "./server/instance.ts";
export * from "./server/server.ts";
export * from "./config/names.ts";
export * from "./cluster/harness-listener.ts";
export * from "./cluster/placement-key.ts";
export { KEY_REFUSED, PEER_KEY, isKeyRefusal, peerProved, pinnedFetch, pinnedServerOptions } from "./lib/pinned-tls.ts";
export { makeKeyCert, type KeyCert } from "./lib/key-cert.ts";
