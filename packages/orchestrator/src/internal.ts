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
export * from "./agent.ts";
export * from "./effect.ts";
export * from "./http-effect.ts";
export * from "./sandbox-effect.ts";
export * from "./dispatch-effect.ts";
export * from "./mcp-effect.ts";
export type { EffectBinding, OpenEffect, OpenEffectPart } from "./open-effect.ts";
export { openPartsText } from "./open-effect.ts";
export * from "./effector-wire.ts";
export * from "./pick.ts";
export * from "./steer.ts";
export * from "./notices.ts";
export * from "./chart.ts";
export * from "./open-body.ts";
export * from "./charts.ts";
export * from "./parts.ts";
export * from "./guest-harness.ts";
export * from "./size.ts";
export * from "./docker.ts";
export * from "./customize.ts";
export * from "./ambient.ts";
export * from "./config.ts";
export * from "./egress.ts";
export * from "./repo-identity.ts";
export * from "./pool.ts";
export * from "./setup.ts";
export { sentBy } from "./party.ts";
export * from "./vocabulary.ts";
export * from "./tokens.ts";
// What a run records of its Callers (ADR-0078): the CLI's `jr2 status` walks `startedBy`.
export type { CallerRecord, GateAnswer, RunStarter } from "./callers.ts";
export * from "./durability.ts";
export * from "./snapshot-store.ts";
// The run listing of `GET /runs` (ADR-0009): the CLI reads its summary and its query words.
export * from "./run-list.ts";
export * from "./actor.ts";
// The `gate` actor: jr2Setup pre-registers it and a state invokes it as `src: "gate"` (ADR-0015).
// The Authoring surface has `gate({ … })`, a Gate slot that hears a Hook (ADR-0011).
export * from "./gate.ts";
// The Failure's brand stays in fail.ts, and so does the logic that throws it: the kit makes a Failure
// only through `fail()` and `workspace()`, which imports that logic from fail.ts (ADR-0073).
export { failurePayload, isFailSlot } from "./fail.ts";
export type { Failure, FailSlot, FailureInput } from "./fail.ts";
export * from "./workspace.ts";
export * from "./images.ts";
export * from "./content-hash.ts";
export * from "./assembly-tar.ts";
export * from "./assembly.ts";
export * from "./assembly-checks.ts";
export * from "./mount-digest.ts";
export * from "./model-keys.ts";
export * from "./held-secrets.ts";
export * from "./secret-placement.ts";
export * from "./git-push.ts";
export * from "./git-clone.ts";
export * from "./pki.ts";
export * from "./harness-env.ts";
export * from "./workspace-kube.ts";
export * from "./workspace-object.ts";
export * from "./command-object.ts";
export * from "./command-kube.ts";
export * from "./workspace-watch.ts";
// Type-only: what a workflow event delivery looks like (the registration TABLE stays internal
// even here — ADR-0011).
export type {
  ChildErrorMarker,
  DeliveredEvent,
  GateMarker,
  HookRefusedMarker,
  PlacingMarker,
  PoolMarker,
  RunMarker,
  SourceVerdictLine,
  TurnMarker,
} from "./registration.ts";
export type { HookOutcome } from "./hooks.ts";
export type { HookLogLine } from "./snapshot-store.ts";
export * from "./machine-doc.ts";
export * from "./run-host.ts";
export { INCIDENT_KINDS, type Incident, type IncidentKind, type WorkspaceFigures } from "./incidents.ts";
// The Usage of a run as `RunStatus` shows it (ADR-0087): the CLI's mirror and the Console read it.
export { OTHER_MODEL, type ModelUsage, type RunUsage, type UsageRest, type UsageRow } from "./usage.ts";
// The metrics (ADR-0087): the table that the Reference page and the dashboards' test read, the
// registry, the writer, the tap and the listener.
export * from "./metrics.ts";
export * from "./metrics-tap.ts";
export * from "./metrics-listener.ts";
export * from "./tap.ts";
// The spans (ADR-0087): the ids and the table that the Reference page reads.
export * from "./trace.ts";
// The encoder of the OTLP body, which the collector test of e2e/lib reads (ADR-0087).
export { encodeSpans, type TraceResource } from "./trace-export.ts";
export * from "./http.ts";
export * from "./harness-client.ts";
export * from "./stub-harness.ts";
export * from "./instance.ts";
export * from "./server.ts";
export * from "./names.ts";
export * from "./harness-listener.ts";
export * from "./placement-key.ts";
export { KEY_REFUSED, PEER_KEY, isKeyRefusal, peerProved, pinnedFetch, pinnedServerOptions } from "./pinned-tls.ts";
export { makeKeyCert, type KeyCert } from "./key-cert.ts";
