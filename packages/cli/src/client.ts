// The shared HTTP client every `jr2` verb sits on (ADR-0009). One thin class over the orchestrator's
// REST + SSE surface (`createApp`) — the SAME wire the deployed orchestrator serves, so `jr2` against
// the e2e tier's host-booted fixture and against a cluster are one code path. It carries no folder/CLI concerns (those
// live in `instance.ts`); it is just "talk to a base URL".
//
// `fetchImpl` is injectable so tests drive it with a hono `app.request` (no socket) the same way the
// orchestrator's own http tests do; in production it defaults to the global `fetch`.

import {
  ON_BEHALF_OF_HEADER,
  type CallerRecord,
  type ChildErrorMarker,
  type EffectMarker,
  type GateMarker,
  type HookLogLine,
  type HookRefusedMarker,
  type Incident,
  type IncidentKind,
  type PoolMarker,
  type DispatchedBy,
  type GateInboxEntry,
  type MachineDoc,
  type ModelUsage,
  type PlacingMarker,
  type RunChild,
  type RunEffect,
  type RunFunction,
  type RunPage,
  type RunSummary,
  type RunStarter,
  type RunWaiting,
  type Scopes,
  type RunUsage,
  type ShownStatus,
  type UsageRest,
  type UsageRow,
  type WorkspaceFigures,
} from "@jr2/orchestrator/internal";
import { parseSSE } from "./sse.ts";

/** The query of `GET /runs` (ADR-0009): `status` is `live` (the default), `ended`, `all`, or a comma
 * list; `since` a duration back from now or an ISO-8601 time; `cursor` a page's `next`. */
export type RunsQuery = { status?: string; workflow?: string; since?: string; cursor?: string; limit?: number };

export type {
  Incident,
  IncidentKind,
  ModelUsage,
  RunPage,
  RunSummary,
  RunUsage,
  UsageRest,
  UsageRow,
  WorkspaceFigures,
};

/** A run's current observable state — mirrors the orchestrator's `RunStatus` (run-host.ts). */
export type RunStatus = {
  runId: string;
  workflow: string;
  instanceId: string;
  /** The run's title (ADR-0009), and whether the model of `titles` wrote it. Absent when it has none. */
  title?: string;
  titleGenerated?: true;
  /** `active` while the run is live, else how it ended (ADR-0025): never xstate's `stopped`. */
  status: ShownStatus;
  value: unknown;
  context: unknown;
  /** The live child machines beneath the root, context-free — where most of a run is. */
  children?: RunChild[];
  /** Every Workspace waiting for capacity (ADR-0064), or for a Sandbox that is made again (ADR-0021), and every Effect that
   * waits for its pod or for a bound (ADR-0068, ADR-0090), and why.
   * Optional: an orchestrator older than ADR-0064 does not send it. */
  waiting?: RunWaiting[];
  /** Why the host set this status, for statuses the Machine did not choose — `drifted` names the
   * Assembly hash and why this Orchestrator cannot read it: not on the volume, published for
   * another Kit version, or does not load (ADR-0030, ADR-0069). */
  reason?: string;
  /** The hash of the Assembly the run started under, and holds while it is live (ADR-0069).
   * Absent for a run no Assembly started. */
  assembly?: string;
  /** The run binds at least one Chart (ADR-0070): its Machine is the Chart wrapper's with each bound
   * Open body's Chart compiled in, which `GET /workflows/:name/runs/:runId/machine` serves.
   * Absent when the run binds none. */
  bound?: true;
  /** The hashes of the Charts the run binds now, distinct and sorted (ADR-0070). */
  chartHashes?: string[];
  /** The run that dispatched this one through a `dispatch` Effect, the caller's slot, its ledger
   * row id (the idempotency key) and this run's depth in the chain (ADR-0071); `instance` names a
   * foreign caller, as opaque text. Absent for a run nobody dispatched. */
  dispatchedBy?: DispatchedBy;
  /** The Machine's output, for a run that is no longer live (ADR-0071): what a `dispatch` with
   * `wait` settles with. Never for a live run. */
  output?: unknown;
  /** The runs this run's `dispatch` Effects started, oldest first: the slot, the run, and when its
   * ledger row was written (ADR-0071). Absent when it started none. */
  dispatched?: Array<{ slot: string; run: string; at: string }>;
  /** The Worktrees this run's cuts made, oldest first: the Repo Slot, the path, and the branch,
   * `null` when detached (ADR-0075). Absent when it cut none. */
  worktrees?: Array<{ slot: string; path: string; branch: string | null }>;
  /** The Scripts and the Queries of the run, oldest first: how each one ended, the runs that it used, and the programs of a
   * Script with how each ended (ADR-0090). Absent when the run started none. */
  functions?: RunFunction[];
  /** How many older ones that ended `functions` leaves out. */
  functionsDropped?: number;
  /** The other Effects of the run, oldest first: how each one ended (ADR-0067). Absent when the run started none. */
  effects?: RunEffect[];
  /** How many older ones that ended `effects` leaves out. */
  effectsDropped?: number;
  /** Who started the run (ADR-0078): a Caller, a run through a local `dispatch`, or jr2. Behind the
   * token; absent for a run that a host started with no starter. */
  startedBy?: RunStarter;
  /** The Caller that cancelled the run (ADR-0078). */
  cancelledBy?: CallerRecord;
  /** The Caller whose `jr2 run` resumed this standing run (ADR-0017, ADR-0078). */
  resumedBy?: CallerRecord;
  /** The run that took over from this standing run at a hand-over (ADR-0017). */
  handedOverTo?: string;
  /** What went wrong under the run, in the order that jr2 recorded them, at most 50 (ADR-0087). Absent when nothing did,
   * and from an Orchestrator older than ADR-0087. */
  incidents?: Incident[];
  /** How many Incidents of each kind the bound of 50 dropped (ADR-0087). */
  incidentsDropped?: Partial<Record<IncidentKind, number>>;
  /** The figures of each Sandbox of the run's Workspaces, as their Harnesses reported them
   * (ADR-0087). */
  workspaces?: WorkspaceFigures[];
  /** The Usage of the run (ADR-0087): the tokens and the cost of its counted Submissions, by Agent
   * and model. `complete` is false while a Submission's Usage is not known or a read of a
   * Settlement is open. Absent when the run has counted no Submission and knows of none, and from an
   * Orchestrator older than this field. */
  usage?: RunUsage;
};

/** A request's Caller, as `GET /whoami` gives it (ADR-0078): how jr2 knows it, its name, the name
 * jr2 shows, what it may do, and the party it says it acts for. */
export type WhoAmI = CallerRecord & { may: Scopes };

/** Where a Workflow came from (ADR-0070): a Machine in the Assembly, a Chart file in the Assembly, or
 * a runtime Chart put by `PUT /workflows/:wrapper/charts/:name`. */
export type WorkflowOrigin = "machine" | "file" | "runtime";

/** One entry of `GET /workflows` (ADR-0070) — mirrors the orchestrator's `WorkflowListing`
 * (run-host.ts). A Chart wrapper's entry carries its Open body slot, whether its door takes a Chart
 * one-shot, and its named Charts, inside its entry and not beside it. `unrunnable` is why a
 * Workflow cannot start now (a runtime Chart a publish no longer admits). */
export type WorkflowListing = {
  name: string;
  origin: WorkflowOrigin;
  wrapper?: {
    body: string;
    oneShot: boolean;
    charts: Array<{ name: string; origin: "file" | "runtime"; unrunnable?: string }>;
  };
  unrunnable?: string;
};

/** One item on a run's observation feed — mirrors the orchestrator's `RunFeedEvent`. */
export type RunFeedEvent =
  | { kind: "status"; status: RunStatus }
  | { kind: "emit"; event: { type: string } & Record<string, unknown> }
  | { kind: "retry"; child: string; attempt: number; reason: string }
  | PlacingMarker
  | ChildErrorMarker
  | GateMarker
  | HookRefusedMarker
  | PoolMarker
  | EffectMarker
  /** The feed ended before the run did, and the client attached to it again: only with `effects`. */
  | { kind: "reattached" };

/** A Hook's log, as `GET /hooks/:name` gives it (ADR-0011): whether the current config declares the
 * Hook, and its lines, newest first. */
export type HookLog = { hook: string; declared: boolean; lines: HookLogLine[] };

/** A run-control event posted to a live run (ADR-0013): CANCEL is the vocabulary that is left.
 * `keep` leaves a cancelled run's Workspaces instead of destroying them (ADR-0025). */
export type RunEvent = { type: string; keep?: boolean };

/** One kept conversation, as `GET /runs/:runId/conversations` lists it (ADR-0023). `slot` is the
 * Agent slot from the run's admission ledger. */
export type KeptConversationView = {
  agent: string;
  slot?: string;
  instanceId: string;
  open: boolean;
  bytes: number;
  cut: boolean;
  swept?: string;
};

/** One entry of a kept conversation (ADR-0023): one body of the print, its label as `kind`. */
export type ConversationEntryView = { id: string; seq: number; at: string; agent: string; kind: string; text: string };

/** One Agent slot of a live run, as `GET /runs/:runId/agents` lists it (ADR-0002). */
export type RunAgentView = { agent: string; open: boolean; steerable: boolean };

/** The subset of `fetch` the client uses. `globalThis.fetch` and hono's `app.request` both satisfy it. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const JSON_HEADERS = { "content-type": "application/json" };

/** The prefix-resolution route. Named because `run-id.ts` matches on it to tell "no run by that
 * prefix" apart from "this instance predates the route entirely" (ADR-0009). */
export const RESOLVE_PATH = "/runs/resolve";

/** What an orchestrator says it is (`GET /healthz`). Both fields are optional because an instance
 * deployed before `/healthz` grew them answers a bare `{ ok: true }` — the absence is itself skew
 * evidence, so it must not be an error. */
export type InstanceIdentity = { version?: string; hash?: string };

/**
 * A non-2xx from the orchestrator, with the status code and path KEPT (ADR-0009). The bare `Error`
 * this replaces flattened every failure to a message string, which made "unknown run" and "this
 * instance has no such route" indistinguishable — the difference between a real 404 and version
 * skew. Callers branch on `status`/`path`; `instance` is the best-effort identity probed at throw
 * time, while the transport (a port-forward that the command's `finally` is about to close) is
 * still open.
 */
export class JR2HttpError extends Error {
  readonly status: number;
  readonly path: string;
  readonly instance?: InstanceIdentity;
  /** The door's report lines, when the answer carried them: a refused Chart is
   * `422 { error: "refused", report }` (ADR-0070), one line per rule it fails. */
  readonly report?: string[];

  constructor(message: string, status: number, path: string, instance?: InstanceIdentity, report?: string[]) {
    super(message);
    this.name = "JR2HttpError";
    this.status = status;
    this.path = path;
    this.instance = instance;
    if (report) this.report = report;
  }
}

/** The path of a Workflow's routes. The name is ONE path segment, encoded: a named Chart's
 * `<wrapper>/<name>` rides as `<wrapper>%2F<name>` (ADR-0070), which the Orchestrator reads as the
 * same Workflow as `/workflows/<wrapper>/charts/<name>`. */
export function workflowPath(workflow: string): string {
  return `/workflows/${encodeURIComponent(workflow)}`;
}

export class JR2Client {
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  /** The Caller's credential (ADR-0078): the Instance token, or any Caller's. The run and gate
   * surfaces are authenticated; without it every call below is a 401. Absent only for an
   * unauthenticated surface (a test's in-process app). */
  private readonly token?: string;
  /** The party the Caller says it acts for, sent as `jr2-on-behalf-of` with the bearer (ADR-0078). */
  private readonly onBehalfOf?: string;

  constructor(baseUrl: string, fetchImpl: FetchLike = globalThis.fetch, token?: string, onBehalfOf?: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this.token = token;
    this.onBehalfOf = onBehalfOf;
  }

  /** Request headers: the bearer and the party it acts for, plus whatever the call adds. */
  private headers(extra: Record<string, string> = {}): Record<string, string> {
    if (!this.token) return extra;
    return {
      ...extra,
      authorization: `Bearer ${this.token}`,
      ...(this.onBehalfOf ? { [ON_BEHALF_OF_HEADER]: this.onBehalfOf } : {}),
    };
  }

  /** `GET /whoami` — the Caller this credential is (ADR-0078). It needs no scope, so a credential
   * that may do nothing still learns why. */
  async whoami(): Promise<WhoAmI> {
    const res = await this.fetchImpl(`${this.baseUrl}/whoami`, { headers: this.headers() });
    return (await this.json(res, "/whoami")) as WhoAmI;
  }

  /** `GET /hooks/:name` — a Hook's log, newest first (ADR-0011). The Instance token alone. */
  async hookLog(name: string, limit?: number): Promise<HookLog> {
    const query = limit === undefined ? "" : `?limit=${limit}`;
    const res = await this.fetchImpl(`${this.baseUrl}/hooks/${encodeURIComponent(name)}${query}`, {
      headers: this.headers(),
    });
    return (await this.json(res, "/hooks/:name")) as HookLog;
  }

  /** `GET /workflows` — every registered Workflow with its origin, each Chart wrapper's Charts inside
   * its entry (ADR-0070). An orchestrator older than ADR-0070 answers bare names; each reads as a
   * Machine, so the listing has one shape for every caller. */
  async workflows(): Promise<WorkflowListing[]> {
    const body = await this.json(await this.fetchImpl(`${this.baseUrl}/workflows`), "/workflows");
    // An answer that is no listing is not "none registered": say what came back (`jr2 runs` prints
    // `workflows: unknown — ...` for it, never "none registered").
    if (!Array.isArray(body)) throw new Error("GET /workflows: the answer is not a listing");
    return body.map((w: unknown) =>
      typeof w === "string" ? { name: w, origin: "machine" as const } : (w as WorkflowListing),
    );
  }

  /** `GET /workflows/:name/machine` — the workflow's Machine as the Console's DTO. */
  async machine(workflow: string): Promise<MachineDoc> {
    const res = await this.fetchImpl(`${this.baseUrl}${workflowPath(workflow)}/machine`);
    return (await this.json(res, "/workflows/:name/machine")) as MachineDoc;
  }

  /** `GET /workflows/:name/runs/:runId/machine` — the run's bound Machine (ADR-0070): the Chart
   * wrapper's Machine with each bound Open body's Chart compiled in. An unknown run → undefined. */
  async runMachine(workflow: string, runId: string): Promise<MachineDoc | undefined> {
    const res = await this.fetchImpl(
      `${this.baseUrl}${workflowPath(workflow)}/runs/${encodeURIComponent(runId)}/machine`,
    );
    if (res.status === 404) return undefined;
    return (await this.json(res, "/workflows/:name/runs/:runId/machine")) as MachineDoc;
  }

  /** `POST /workflows/:name/runs` — start a run; unknown workflow → 404 → throws. A named Chart's
   * name `<wrapper>/<name>` rides the path as one encoded segment (ADR-0070); a refused Chart in
   * the input → 422 → throws with the door's `report`. */
  async start(
    workflow: string,
    input: Record<string, unknown> = {},
    opts: { dropHeld?: boolean; title?: string } = {},
  ): Promise<{ runId: string; instanceId: string; resumed?: true }> {
    // `drop-held` resumes a paused standing Workflow with no held item (ADR-0017).
    const query = opts.dropHeld ? "?drop-held=true" : "";
    const res = await this.fetchImpl(`${this.baseUrl}${workflowPath(workflow)}/runs${query}`, {
      method: "POST",
      headers: this.headers({
        ...JSON_HEADERS,
        // The body is the input, whole, so the title rides beside it (ADR-0009).
        ...(opts.title !== undefined ? { "jr2-title": encodeURIComponent(opts.title) } : {}),
      }),
      body: JSON.stringify(input),
    });
    return (await this.json(res, "/workflows/:name/runs")) as { runId: string; instanceId: string; resumed?: true };
  }

  /** `GET /runs` — one page of the run listing (ADR-0009): live runs when `query` names no
   * `status`, newest start first, and the cursor of the next page when there is one. */
  async runs(query: RunsQuery = {}): Promise<RunPage> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
    const qs = params.size ? `?${params}` : "";
    const res = await this.fetchImpl(`${this.baseUrl}/runs${qs}`, { headers: this.headers() });
    const page = (await this.json(res, "/runs")) as RunPage;
    if (typeof page !== "object" || page === null || !Array.isArray(page.runs)) {
      throw new Error("GET /runs: the answer is not a page of runs");
    }
    return page;
  }

  /** `GET /gates` — the Gate inbox (ADR-0011): the open Gates of every live run that this Caller
   * may answer, oldest first, of one Workflow when `workflow` names it. */
  async gates(workflow?: string): Promise<GateInboxEntry[]> {
    const qs = workflow !== undefined ? `?${new URLSearchParams({ workflow })}` : "";
    const res = await this.fetchImpl(`${this.baseUrl}/gates${qs}`, { headers: this.headers() });
    const body = (await this.json(res, "/gates")) as { gates?: unknown };
    if (typeof body !== "object" || body === null || !Array.isArray(body.gates)) {
      throw new Error("GET /gates: the answer is not a list of Gates");
    }
    return body.gates as GateInboxEntry[];
  }

  /** Every run that `query` selects: each page of `GET /runs`, in turn, until a page has no `next`. */
  async allRuns(query: Omit<RunsQuery, "cursor"> = {}): Promise<RunSummary[]> {
    const runs: RunSummary[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.runs({ ...query, ...(cursor !== undefined ? { cursor } : {}) });
      runs.push(...page.runs);
      cursor = page.next;
    } while (cursor !== undefined);
    return runs;
  }

  /** `GET /runs/resolve?prefix=` — run ids sharing a prefix, live and settled. The wire half of
   * abbreviated run ids; the policy (floor, uuid fast path, ambiguity) lives in `run-id.ts`. */
  async candidates(prefix: string): Promise<{ runIds: string[]; truncated: boolean }> {
    const res = await this.fetchImpl(`${this.baseUrl}/runs/resolve?prefix=${encodeURIComponent(prefix)}`, {
      headers: this.headers(),
    });
    const body = (await this.json(res, RESOLVE_PATH)) as { runIds: string[]; truncated: boolean };
    return { runIds: body.runIds, truncated: body.truncated };
  }

  /** `GET /runs/:runId` (read-through) — terminal runs included; a genuinely unknown run → undefined. */
  async read(runId: string): Promise<RunStatus | undefined> {
    const res = await this.fetchImpl(`${this.baseUrl}/runs/${encodeURIComponent(runId)}`, {
      headers: this.headers(),
    });
    if (res.status === 404) return undefined;
    return (await this.json(res, "/runs/:runId")) as RunStatus;
  }

  /** `POST /runs/:runId/gates/:gate/events` — deliver a workflow-defined event to an open gate
   * (ADR-0011). The body is `{ type, ...input }`, validated against the event's schema host-side;
   * an unknown gate (404), a rejected payload (400) or an answer the run would not take now (409,
   * ADR-0013) surfaces as a throw. */
  async sendToGate(runId: string, gate: string, event: { type: string } & Record<string, unknown>): Promise<void> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/runs/${encodeURIComponent(runId)}/gates/${encodeURIComponent(gate)}/events`,
      { method: "POST", headers: this.headers(JSON_HEADERS), body: JSON.stringify(event) },
    );
    await this.json(res, "/runs/:runId/gates/:gate/events"); // surface { error }; ignore { ok:true }
  }

  /** `GET /runs/:runId/agents` — the Agent slots a Steering message can go to (ADR-0002). */
  async agents(runId: string): Promise<RunAgentView[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/runs/${encodeURIComponent(runId)}/agents`, {
      headers: this.headers(),
    });
    return (await this.json(res, "/runs/:runId/agents")) as RunAgentView[];
  }

  /** `POST /runs/:runId/steering` — a Steering message to one Agent slot of a live run (ADR-0002).
   * Answers its id, and whether a Turn of the slot is open now. */
  async steer(runId: string, agent: string, text: string): Promise<{ id: string; agent: string; open: boolean }> {
    const res = await this.fetchImpl(`${this.baseUrl}/runs/${encodeURIComponent(runId)}/steering`, {
      method: "POST",
      headers: this.headers(JSON_HEADERS),
      body: JSON.stringify({ agent, text }),
    });
    return (await this.json(res, "/runs/:runId/steering")) as { id: string; agent: string; open: boolean };
  }

  /** `POST /runs/:runId/events` — feed one run-control event into a live run. */
  async send(runId: string, event: RunEvent): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/runs/${encodeURIComponent(runId)}/events`, {
      method: "POST",
      headers: this.headers(JSON_HEADERS),
      body: JSON.stringify(event),
    });
    await this.json(res, "/runs/:runId/events"); // surface { error }; ignore { ok:true }
  }

  /**
   * `GET /runs/:runId/events` — the SSE feed as an async-iterable of `RunFeedEvent`. The current status
   * is replayed first (attach), then deltas + author `emit`s until the terminal status (or the consumer
   * breaks, which cancels the stream). A settled run streams its final status once and ends.
   *
   * A feed that ends BEFORE a terminal status is re-attached, never read as the run's end: the
   * server closes a reader that fell behind (a paused pager on `jr2 run | less`), and the feed is
   * level-triggered, so the re-attach opens with where the run stands now (ADR-0022). What falls in
   * the gap is activity — Emits, retries — never state. The one end that IS the run's own without
   * a terminal status is `gone`: the run was stopped and is parked (ADR-0025); the generator ends.
   *
   * `effects`: also the `effect` events, which hold the output of each Effect (ADR-0067). Without it they are not read,
   * because one can hold a whole answer of an `http`. With it, a feed that is attached again gives `reattached` first: the
   * output in the gap is lost, and the feed does not say so.
   */
  async *events(runId: string, { effects = false }: { effects?: boolean } = {}): AsyncGenerator<RunFeedEvent> {
    for (let again = false; ; again = true) {
      const res = await this.fetchImpl(`${this.baseUrl}/runs/${encodeURIComponent(runId)}/events`, {
        headers: this.headers({ accept: "text/event-stream" }),
      });
      if (res.status === 404) {
        throw new JR2HttpError(`no run "${runId}"`, 404, "/runs/:runId/events", await this.identify());
      }
      if (!res.body) return;
      if (again && effects) yield { kind: "reattached" };
      let settled = false;
      for await (const frame of parseSSE(res.body)) {
        if (frame.event === "emit") {
          yield { kind: "emit", event: JSON.parse(frame.data) as { type: string } & Record<string, unknown> };
        } else if (frame.event === "retry") {
          yield { kind: "retry", ...(JSON.parse(frame.data) as { child: string; attempt: number; reason: string }) };
        } else if (frame.event === "status") {
          const status = JSON.parse(frame.data) as RunStatus;
          settled = status.status !== "active";
          yield { kind: "status", status };
        } else if (frame.event === "placing" || frame.event === "placed" || frame.event === "replacing") {
          // A wait for capacity starting and ending (ADR-0064), and a Sandbox that is made again
          // (ADR-0021) — activity, never a status.
          yield { ...(JSON.parse(frame.data) as object), kind: frame.event } as PlacingMarker;
        } else if (frame.event === "child-error") {
          // A child's error below an Agent's state, which the Agent's answer does not carry (ADR-0024).
          yield { ...(JSON.parse(frame.data) as object), kind: "child-error" } as ChildErrorMarker;
        } else if (frame.event === "looked") {
          // A Gate's look gave its event, and the run took it (ADR-0011).
          yield { ...(JSON.parse(frame.data) as object), kind: "looked" } as GateMarker;
        } else if (frame.event === "hook-refused") {
          // A Hook's delivery reached an open Gate, and the Gate did not take it (ADR-0011).
          yield { ...(JSON.parse(frame.data) as object), kind: "hook-refused" } as HookRefusedMarker;
        } else if (frame.event === "pool") {
          // What a Pool of runs did with an item (ADR-0017).
          yield { ...(JSON.parse(frame.data) as object), kind: "pool" } as PoolMarker;
        } else if (effects && frame.event === "effect") {
          yield { ...(JSON.parse(frame.data) as object), kind: "effect" } as EffectMarker;
        } else if (frame.event === "gone") {
          // The run left the live set without settling — stopped, parked for the next boot's
          // restore (ADR-0025). This end is the run's own (ADR-0022): nothing to re-attach to.
          return;
        }
        // Any other frame (a Turn marker — ADR-0023 — or a kind this CLI predates) is skipped, not
        // misread as a status: `jr2 watch` decides "settled" off `status.status`, and a marker
        // parsed as a status would end the follow mid-run.
      }
      if (settled) return;
    }
  }

  /** `GET /runs/:runId/conversations` — the run's kept conversations (ADR-0023), the first first. */
  async conversations(runId: string): Promise<KeptConversationView[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/runs/${encodeURIComponent(runId)}/conversations`, {
      headers: this.headers(),
    });
    return (await this.json(res, "/runs/:runId/conversations")) as KeptConversationView[];
  }

  /** `GET /runs/:runId/conversations/:instanceId` — one page of a kept conversation's entries after
   * `after` (-1: from the first). */
  async conversationEntries(
    runId: string,
    instanceId: string,
    after: number,
    limit = 1000,
  ): Promise<ConversationEntryView[]> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/runs/${encodeURIComponent(runId)}/conversations/${encodeURIComponent(instanceId)}` +
        `?after=${after}&limit=${limit}`,
      { headers: this.headers() },
    );
    return (await this.json(res, "/runs/:runId/conversations/:instanceId")) as ConversationEntryView[];
  }

  /** `GET /runs/:runId/conversations/:instanceId/events` — follow one kept conversation: its entries
   * after `after`, then each new one, until the server ends the feed (the conversation is not open,
   * or it is cut or swept). A feed that ends with no `end` frame is opened again after the last
   * entry read. */
  async *followConversation(runId: string, instanceId: string, after: number): AsyncGenerator<ConversationEntryView> {
    let last = after;
    for (;;) {
      const res = await this.fetchImpl(
        `${this.baseUrl}/runs/${encodeURIComponent(runId)}/conversations/${encodeURIComponent(instanceId)}/events` +
          `?after=${last}`,
        { headers: this.headers({ accept: "text/event-stream" }) },
      );
      if (!res.ok) {
        await this.json(res, "/runs/:runId/conversations/:instanceId/events");
        return;
      }
      if (!res.body) return;
      for await (const frame of parseSSE(res.body)) {
        if (frame.event === "entry") {
          const entry = JSON.parse(frame.data) as ConversationEntryView;
          if (entry.seq > last) last = entry.seq;
          yield entry;
        } else if (frame.event === "end") {
          return;
        }
      }
    }
  }

  /**
   * `GET /healthz` — what this orchestrator says it is. Unauthenticated (it is the readiness probe),
   * best-effort by contract: an unreachable or older instance answers `undefined`/`{}` rather than
   * throwing, because this is only ever called to EXPLAIN another failure and must never replace it.
   */
  async identify(): Promise<InstanceIdentity | undefined> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/healthz`);
      if (!res.ok) return undefined;
      const body = (await res.json()) as InstanceIdentity;
      return { version: body.version, hash: body.hash };
    } catch {
      return undefined; // the probe is a courtesy; its failure is not the user's error
    }
  }

  /** Parse a JSON response, turning a non-2xx `{ error }` body into a thrown `JR2HttpError`. */
  private async json(res: Response, path: string): Promise<unknown> {
    const text = await res.text();
    const body = text ? JSON.parse(text) : undefined;
    if (!res.ok) {
      const { error, report } = (body ?? {}) as { error?: string; report?: unknown };
      const message = error ?? `HTTP ${res.status}`;
      const lines = Array.isArray(report) ? report.map(String) : undefined;
      // Probe HERE, not at the catch site: by the time the error reaches `cli.ts` the command's
      // `finally` has closed the port-forward, and there is nothing left to ask.
      throw new JR2HttpError(message, res.status, path, await this.identify(), lines);
    }
    return body;
  }
}
