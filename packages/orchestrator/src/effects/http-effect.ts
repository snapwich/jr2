// The `http` Effect (ADR-0068): call a URL from the Instance Effector, with a secret the Agent
// never reads. An actor slot beside `command()` (ADR-0067):
//
//   comment: http({
//     method: "POST",
//     url: "https://jira.example.com/rest/api/2/issue",
//     auth: bearer(secret("jira")),
//     input: z.object({ key: z.string(), body: z.string() }),
//     request: ({ key, body }) => ({ path: [key, "comment"], json: { body } }),
//   })
//
// Its body may be a Worktree file instead (ADR-0067), and then it runs in the Effector of the
// Workspace whose body invokes it, which opens the file beneath the Worktree with no symlink:
//
//   report: http({
//     method: "PUT",
//     url: "https://files.example.com/reports",
//     auth: bearer(secret("files")),
//     input: z.object({ marker: z.string() }),
//     body: file("dist/report.pdf", { segments: ({ marker }) => [marker], contentType: "application/pdf" }),
//   })
//
// The definition is plain data `jr2 up` reads without running anything (`HttpParts`): the kind,
// the placement (`instance`, or `sandbox` for a file body), the fixed host, the secret names. `request` is the one function: it
// maps the Effect's typed input to the run's part of the request — `path` segments and a body —
// and nothing else, so an Agent's param reaches a path segment or a body and never the host, a
// header or a secret. The Effector builds the request; the Orchestrator holds no secret.
//
// What this module adds to the Effect's restart safety (effect.ts) for this kind:
//
//   - THE RESTORE RULE. The intent row names the placement and no replica. After an
//     Orchestrator restart, or a start whose answer never came, the Effect asks EVERY replica for
//     its id: one that holds it is followed; when none does, an Effect the author marked
//     `idempotent` is sent again, and any other settles `unknown`. A start that certainly never
//     reached a replica (no connection, a stopping replica) is sent again either way.
//   - A FORGED ANSWER. An answer the placement's key does not verify is not the Effector's: a key
//     that differs from the Effector's, or another process on its address. A poll's is read as a
//     replica gone (its address may be stale), so every replica is asked; when asking every
//     replica gets one, the Effect settles `unknown` and is not sent again — no retry changes the
//     key the answer is checked with, and such a process can make the call fail, never answer it.
//   - D1. When its state exits, the Orchestrator stops polling and records the abort, "outcome
//     unknown", on the ledger and the feed. An http Effect has no stop route: the Effector finishes the call,
//     and the Orchestrator has it drop the outcome then (ADR-0068).
//   - THE DROP. The Effector holds each outcome in a memory that all Effects share. The Orchestrator has it
//     drop the outcome of a state when the row of the state is on the disk, and never before (outcome-drop.ts).

import { randomUUID } from "node:crypto";
import type { ActorLogic, AnyActorRef, EventObject } from "xstate";
import type { z } from "zod";
import type {
  EffectLogic,
  EffectMarker,
  EffectRow,
  EffectParts,
  EffectSnapshot,
  HttpParts,
  SchemaValue,
  Unknown,
} from "./effect.ts";
import {
  EffectorForged,
  EffectorFull,
  EffectorMalformed,
  EffectorNotSent,
  EffectorRefused,
  MAX_START_BYTES,
  effectorClientOf,
  type EffectState,
  type EffectorPort,
  type HttpMethod,
  type HttpOutput,
  type HttpWireOutput,
  type StartRequest,
  type EffectorPortFactory,
} from "./effector-wire.ts";
import { boundRun, type AnyActorSystem } from "../turns/registration.ts";
import { effectWaits, machineOf, type Waits } from "./effect-waits.ts";
import { type OpenOf } from "./open-effect.ts";
import { dropWhenSaved } from "./outcome-drop.ts";
import type { AnswerBounds } from "./output-schema.ts";
import { httpFileWith, sandboxEffectorPort } from "./sandbox-effect.ts";
import {
  openHttpOf,
  httpAnswerOf,
  httpParts,
  startRequestOf,
  type AnyHttpDefinition,
  type HttpDefinition,
  type HttpInput,
  type HttpOpenParts,
  type HttpReads,
  type HttpRequestParts,
  type FileBody,
  type HttpFileInput,
} from "./http-parts.ts";

/** How long a re-asked request waits, at most, after a transport failure. */
const RETRY_MAX_MS = 10_000;
/** How long a start waits, at most, before it asks again an Effector that has no room for its answer. */
const FULL_MAX_MS = 2_000;

// --- The actor logic -----------------------------------------------------------------------------

type Settle = { type: "jr2.effect.settle"; output: unknown };
type Fault = { type: "jr2.effect.error"; error: unknown };

type Running = { controller: AbortController; port?: EffectorPort };
const running = new WeakMap<AnyActorRef, Running>();

/**
 * An `http` Effect's slot logic over an injected port factory — the seam `http()` and the unit
 * tests share, as `commandWith` is for a command.
 */
export function httpWith<
  S extends z.ZodType | undefined = undefined,
  const U extends HttpDefinition<S>["url"] = string,
  const A extends HttpDefinition<S>["auth"] = undefined,
  const H extends HttpDefinition<S>["headers"] = undefined,
  O extends z.ZodType | undefined = undefined,
>(
  portFactory: EffectorPortFactory,
  def: HttpDefinition<S, HttpMethod, O> & { url: U; auth?: A; headers?: H; output?: O },
): EffectLogic<HttpInput<S>, HttpOutput<SchemaValue<O>>, OpenOf<HttpOpenParts<U, A, H>>>;
export function httpWith<S extends z.ZodType | undefined = undefined>(
  portFactory: EffectorPortFactory,
  def: AnyHttpDefinition<S>,
): EffectLogic<HttpInput<S>, HttpOutput<unknown>> {
  const unbound = openHttpOf(def, (bound) => httpWith(portFactory, bound));
  if (unbound) return unbound as EffectLogic<HttpInput<S>, HttpOutput<unknown>>;
  const parts = httpParts(def);
  return instanceEffectLogic<HttpInput<S>, HttpOutput<unknown>>(
    parts,
    {
      kind: "http",
      idempotent: parts.idempotent,
      label: `${parts.method} ${hostText(parts)}`,
      request: (input, slot, maxBody) => {
        if (def.input !== undefined) {
          const parsed = def.input.safeParse(input);
          if (!parsed.success) {
            throw new Error(
              `http "${slot}": its input does not match the definition's input schema — ` +
                parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
            );
          }
          input = parsed.data;
        }
        const runParts = def.request ? (def.request as (i: unknown) => HttpRequestParts)(input) : {};
        return startRequestOf(parts, runParts ?? {}, maxBody);
      },
      answer: (output, bounds) => httpAnswerOf(def.output, parts, output as HttpWireOutput, bounds),
    },
    portFactory,
  );
}

/** The output of an Effect, as its Effector gives it. */
export type EffectorOutput = NonNullable<EffectState["output"]>;

/**
 * What the Instance Effector's driver needs of one kind that runs there and has no stop: `http`
 * and `mcp` (ADR-0068, ADR-0079). The driver is the same for both: the write-ahead intent row, the
 * restore rule, a forged answer, and D1.
 */
export type InstanceKind = {
  readonly kind: "http" | "mcp";
  /** The author's mark: a restore that finds no replica that holds it sends it again. */
  readonly idempotent: boolean;
  /** What the `started` marker says: `POST https://host`, `mcp slack-acme/post_message`. */
  readonly label: string;
  /** The run's start, from the invoke's input. It throws on a defect of the Machine, and then
   * nothing is sent. `maxBody`: the bound of the answer, that of a state when absent. */
  readonly request: (input: unknown, slot: string, maxBody?: number) => StartRequest;
  /** The Machine's output for the Effector's: what an `output` schema makes of it (ADR-0067). It
   * runs before the settled row, so a restore delivers the same output. `bounds`: those of a state when absent. */
  readonly answer: (output: EffectorOutput, bounds?: AnswerBounds) => NonNullable<EffectMarker["output"]>;
};

const INSTANCE_KIND: unique symbol = Symbol.for("jr2.effect.instance-kind");

/**
 * How the slot of an `http` or of an `mcp` makes its request and reads its answer, or undefined for each other logic. A
 * Query calls the Effects of its `uses` with it (ADR-0090): the Orchestrator makes the request, and the pod of the
 * function reads the answer.
 */
export function instanceKindOf(logic: unknown): InstanceKind | undefined {
  if (typeof logic !== "object" || logic === null) return undefined;
  return (logic as { [INSTANCE_KIND]?: InstanceKind })[INSTANCE_KIND];
}

/**
 * The slot logic of an Effect that the Instance Effector runs, over an injected port factory: the
 * seam `httpWith` and `mcpWith` share.
 *
 * @internal
 */
export function instanceEffectLogic<I, O>(
  parts: EffectParts,
  spec: InstanceKind,
  portFactory: EffectorPortFactory,
): EffectLogic<I, O> {
  const logic: ActorLogic<EffectSnapshot<O, I>, EventObject, I> = {
    getInitialSnapshot: (_scope, input) => ({
      status: "active",
      output: undefined,
      error: undefined,
      input,
      effectId: randomUUID(),
    }),
    transition: (snapshot, event, { self, system }) => {
      if (snapshot.status !== "active") return snapshot;
      if (event.type === "jr2.effect.settle") {
        return { ...snapshot, status: "done", output: (event as Settle).output as O, input: undefined };
      }
      if (event.type === "jr2.effect.error") {
        return { ...snapshot, status: "error", error: (event as Fault).error, input: undefined };
      }
      if (event.type === "xstate.stop") {
        stopped(self, system, snapshot.effectId, spec.kind);
        return { ...snapshot, status: "stopped", input: undefined };
      }
      return snapshot;
    },
    start: (snapshot, { self, system }) => {
      if (snapshot.status !== "active") return;
      const run: Running = { controller: new AbortController() };
      running.set(self, run);
      void drive(self, system, snapshot, spec, portFactory, run).catch((error: unknown) => {
        if (run.controller.signal.aborted) return;
        if (self.getSnapshot().status === "active") self.send({ type: "jr2.effect.error", error } as Fault);
      });
    },
    getPersistedSnapshot: (snapshot) => snapshot,
  };
  Object.defineProperty(logic, INSTANCE_KIND, { value: spec, enumerable: false });
  return Object.assign(logic, { effect: parts });
}

const slotOf = (self: AnyActorRef): string => (typeof self.src === "string" ? self.src : self.id);

async function drive<I, O>(
  self: AnyActorRef,
  system: AnyActorSystem,
  snapshot: EffectSnapshot<O, I>,
  spec: InstanceKind,
  portFactory: EffectorPortFactory,
  run: Running,
): Promise<void> {
  const binding = boundRun(system);
  const id = snapshot.effectId;
  const slot = slotOf(self);
  const signal = run.controller.signal;
  const now = (): string => new Date().toISOString();
  const mark = (marker: Omit<EffectMarker, "kind" | "slot" | "effect">): void =>
    binding?.marker?.({ kind: "effect", slot, ...machineOf(self), effect: id, ...marker });
  const settle = (output: NonNullable<EffectMarker["output"]>): void => {
    if (signal.aborted || self.getSnapshot().status !== "active") return;
    // The settled row first, saved at the write: a restart before the transition is saved delivers
    // this output, and sends nothing.
    const saved = binding?.recordEffect?.(id, {
      state: "settled",
      kind: spec.kind,
      slot,
      ...machineOf(self),
      output,
      at: now(),
    });
    if (run.port !== undefined) dropWhenSaved(run.port, id, saved);
    mark({ stage: "settled", output });
    self.send({ type: "jr2.effect.settle", output } satisfies Settle);
  };

  const row = binding?.effectRow?.(id);
  if (row?.state === "settled") {
    await Promise.resolve();
    if (!signal.aborted && self.getSnapshot().status === "active") {
      self.send({ type: "jr2.effect.settle", output: row.output } satisfies Settle);
    }
    return;
  }
  if (row?.state === "aborted") {
    settle({ outcome: "unknown", reason: "its state exited while it ran; not sent again" });
    return;
  }

  const target = binding?.effector?.("instance");
  if (!target) {
    throw new Error(
      `${spec.kind} "${slot}" runs in the Instance Effector, and this Orchestrator knows none — \`jr2 up\` ` +
        `converges it when a registered Machine carries an ${spec.kind} Effect (ADR-0068)`,
    );
  }
  const port = portFactory(target);
  const waits = effectWaits(binding, { self, id, slot });
  signal.addEventListener("abort", () => waits(undefined), { once: true });
  const followed = { id, idempotent: spec.idempotent, signal, waits };

  if (row?.state === "intent") {
    // In flight at an Orchestrator restart: ask every replica, follow the one that holds it, and
    // when none does, send it again only if the author marked it idempotent.
    run.port = port;
    const output = await followEffect(port, {
      ...followed,
      request: requestFor,
      held: spec.idempotent ? "or-send" : "or-unknown",
      sends: () => mark({ stage: "started", text: `${spec.label} (sent again: it is idempotent)` }),
    });
    settle(spec.answer(output));
    return;
  }

  // Fresh: nothing was sent. The run's part of the request is built before the intent row, so a
  // defect in `request` is the Machine's error and sends nothing.
  const req = requestFor();
  // A start the Effector would not read is refused here, before the intent row: nothing is sent.
  const big = tooLarge(req);
  if (big) {
    settle(big);
    return;
  }
  // Write-ahead: the intent row is saved, with the snapshot that holds this child, before the
  // request leaves.
  binding?.recordEffect?.(id, {
    state: "intent",
    kind: spec.kind,
    slot,
    ...machineOf(self),
    placement: "instance",
    idempotent: spec.idempotent,
    at: now(),
  });
  mark({ stage: "started", text: spec.label });
  run.port = port;
  settle(spec.answer(await followEffect(port, { ...followed, request: () => req })));

  function requestFor(): StartRequest {
    return spec.request(snapshot.input, slot);
  }
}

/** One Effect that the Instance Effector runs, for {@link followEffect}. */
export type FollowedEffect = {
  readonly id: string;
  /** Makes the request, only when it is sent. */
  readonly request: () => StartRequest;
  /** Send it again when the replica that held it is gone, or when its start got no answer and no replica holds it. */
  readonly idempotent: boolean;
  readonly signal: AbortSignal;
  /** A replica can hold it already, from before a restart: ask every replica first. When none does, send it, or settle
   * `unknown`. */
  readonly held?: "or-send" | "or-unknown";
  /** No replica held it, and it is sent now (`or-send`). */
  readonly sends?: () => void;
  /** It waits, because the Effector has no room for its answer. */
  readonly waits?: Waits;
};

/**
 * Send one request to the Instance Effector and follow it to its output: the one way of a state and of a call of a Query
 * (ADR-0068, ADR-0090). It keeps no row and tells no feed. It rejects for a defect ({@link EffectorRefused},
 * {@link EffectorMalformed}, or a throw of `request`), and when `signal` aborts. Each other end is an output.
 */
export async function followEffect(port: EffectorPort, effect: FollowedEffect): Promise<EffectorOutput> {
  const { id, idempotent, signal, held } = effect;
  const unknown = (reason: string): Unknown => ({ outcome: "unknown", reason });
  /** The state on the replica that holds it, or undefined when none does. */
  const find = (): Promise<EffectState | undefined> => retrying(() => port.find(id, signal), signal);
  let request: StartRequest | undefined;

  /** Send the start. A start that never reached a replica is sent again; one whose answer did not come is looked for on
   * every replica, never sent blind. */
  const send = async (): Promise<EffectState | { over: EffectorOutput }> => {
    const req = (request ??= effect.request());
    const big = tooLarge(req);
    if (big) return { over: big };
    for (let wait = 250, most = RETRY_MAX_MS; ; wait = Math.min(wait * 2, most)) {
      try {
        const state = await port.start(id, req, signal);
        effect.waits?.(undefined);
        return state;
      } catch (err) {
        const full = err instanceof EffectorFull;
        effect.waits?.(full && !signal.aborted ? err.message : undefined);
        most = full ? FULL_MAX_MS : RETRY_MAX_MS;
        if (signal.aborted || err instanceof EffectorRefused || err instanceof EffectorMalformed) throw err;
        if (!(err instanceof EffectorNotSent)) {
          // It may have started — a lost answer, or a forged one: ask every replica first.
          const found = await find();
          if (found) return found;
          if (!idempotent) {
            return {
              over: unknown("its start may have reached the Effector, and no replica holds it now; not sent again"),
            };
          }
        }
        await sleep(wait, signal);
        signal.throwIfAborted();
      }
    }
  };

  try {
    let state = held === undefined ? undefined : await find();
    if (state === undefined && held === "or-unknown") {
      return unknown(
        "it was in flight when the Orchestrator restarted, and no Effector replica holds it; not sent again " +
          "(it is not marked idempotent)",
      );
    }
    if (state === undefined && held === "or-send") effect.sends?.();
    for (;;) {
      if (state === undefined) {
        const sent = await send();
        if ("over" in sent) return sent.over;
        state = sent;
      }
      // Poll the replica that holds it to its outcome.
      const { replica } = state;
      while (state.state !== "unknown") {
        if (state.state === "settled" && state.output) return state.output;
        try {
          state = await port.poll(replica, id, signal);
        } catch (err) {
          if (signal.aborted || err instanceof EffectorRefused || err instanceof EffectorMalformed) throw err;
          // The replica did not answer, or not with the Effector's signature (its address may be
          // stale): every replica is asked.
          state = { effect: id, replica, state: "unknown" };
        }
        signal.throwIfAborted();
      }
      // It is gone, or it restarted. None holding it is the restore rule.
      state = await find();
      if (state === undefined && !idempotent) {
        return unknown("the Effector replica that held it no longer knows it (it restarted); not sent again");
      }
    }
  } catch (err) {
    if (signal.aborted || !(err instanceof EffectorForged)) throw err;
    return unknown(
      `${err.message}: the Orchestrator's key for this Effector is not the Effector's, or another process ` +
        "answered; not sent again",
    );
  }
}

/**
 * The state that invoked this Effect exited (D1) — or the host is parking the run. Parking keeps
 * the call for the restore to find. An exit stops the polling and records the abort, "outcome
 * unknown": an http Effect has no stop route, so the Effector finishes the call. The Orchestrator has
 * it drop the outcome after that, when the row of the abort is on the disk (ADR-0068). The Machine never
 * hears it.
 */
function stopped(self: AnyActorRef, system: AnyActorSystem, effectId: string, kind: "http" | "mcp"): void {
  const run = running.get(self);
  running.delete(self);
  run?.controller.abort();
  const binding = boundRun(system);
  if (binding?.hostStopping) return;
  const row = binding?.effectRow?.(effectId);
  if (row?.state !== "intent" || row.kind !== kind) return;
  const aborted: EffectRow = { state: "aborted", kind, slot: row.slot, at: new Date().toISOString() };
  const saved = binding?.recordEffect?.(effectId, aborted, "with-transition");
  if (run?.port !== undefined) dropWhenSaved(run.port, effectId, saved);
  binding?.marker?.({
    kind: "effect",
    slot: row.slot,
    ...machineOf(self),
    effect: effectId,
    stage: "aborted",
    text: "its state exited while it ran: no longer followed; the Effector may still send it; outcome unknown",
  });
}

/** A start over the bytes the Effector reads is output `refused` (ADR-0068): the Effector could not
 * verify it, and a body built from context or a pick's param can reach the bound. */
export function tooLarge(req: StartRequest): { outcome: "refused"; reason: string } | undefined {
  const bytes = Buffer.byteLength(JSON.stringify(req), "utf8");
  if (bytes <= MAX_START_BYTES) return undefined;
  return {
    outcome: "refused",
    reason: `the request is ${bytes} bytes, over the ${MAX_START_BYTES} bytes an Effector reads; nothing was sent`,
  };
}

function hostText(parts: HttpParts): string {
  const { scheme, host, port } = parts.target;
  const standard = (scheme === "https" && port === 443) || (scheme === "http" && port === 80);
  return `${scheme}://${host}${standard ? "" : `:${port}`}`;
}

async function retrying<T>(call: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let wait = 250; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
    try {
      return await call();
    } catch (err) {
      // A refusal and a malformed answer are defects; a forged one would be forged again.
      if (
        signal.aborted ||
        err instanceof EffectorRefused ||
        err instanceof EffectorMalformed ||
        err instanceof EffectorForged
      ) {
        throw err;
      }
      await sleep(wait, signal);
      if (signal.aborted) throw err;
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms / 2 + Math.random() * (ms / 2));
    signal.addEventListener("abort", done);
  });
}

/**
 * Make an `http` Effect: a call to a URL, with Effect secrets that the Agent does not read. Put it
 * in `actors`, and invoke it by its key: `actors: { comment: http({ ... }) }`, then `invoke: {
 * src: "comment" }`.
 *
 * It runs in the Instance Effector, which `jr2 up` deploys when a Machine has an `http` Effect.
 * With `body: file(...)`, it runs in the Effector of the Workspace whose body invokes it,
 * and under Repo Slots its input names the Worktree in `worktree`. The Effector makes the call. The
 * Orchestrator holds no secret.
 *
 * Every outcome is output (`HttpOutput`): `response`, `unreachable`, `refused` or `unknown`. A 4xx
 * or 5xx status is output too. With an `output` schema, a good answer has a typed `value`, and one
 * that the schema refuses is `invalid`. Guard with `passed(event.output)`. jr2 sends the call at
 * most one time, unless you mark it `idempotent`. When its state exits while the call runs, jr2
 * stops waiting for it. The Effector can still send it.
 *
 * Each field of {@link HttpDefinition} tells what it refuses. `createMachine` also refuses an
 * Effect written directly in an `invoke`: `machine "<id>": state "<state>" invokes an Effect
 * inline — a Part is a key of actors, so it has a name that the ledger, the report and
 * customize() share: actors: { <name>: http(...) }, then invoke: { src: "<name>" }`.
 *
 * @param def - The definition. Each field tells what it does.
 * @returns An Effect, for `actors`.
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * import { bearer, http, jr2Setup, secret } from "@jr2/orchestrator";
 *
 * const comment = http({
 *   method: "POST",
 *   url: "https://jira.example.com/rest/api/2/issue",
 *   auth: bearer(secret("jira")),
 *   input: z.object({ key: z.string(), body: z.string() }),
 *   request: ({ key, body }) => ({ path: [key, "comment"], json: { body } }),
 * });
 *
 * export const machine = jr2Setup({
 *   types: {} as { context: { key: string }; input: { key: string } },
 *   actors: { comment },
 * }).createMachine({
 *   id: "comment",
 *   context: ({ input }) => input,
 *   initial: "commenting",
 *   states: {
 *     commenting: {
 *       invoke: {
 *         src: "comment",
 *         input: ({ context }) => ({ key: context.key, body: "The build passed." }),
 *         onDone: "done",
 *       },
 *     },
 *     done: { type: "final" },
 *   },
 * });
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/run-a-command-or-call-a-url.md
 * @see docs/concepts/secrets-and-trust.md
 * @see docs/reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md
 * @see docs/reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md
 */
export function http<
  const M extends HttpMethod,
  S extends z.ZodType | undefined = undefined,
  const U extends HttpDefinition<S>["url"] = string,
  const A extends HttpDefinition<S>["auth"] = undefined,
  const H extends HttpDefinition<S>["headers"] = undefined,
  O extends z.ZodType | undefined = undefined,
  B extends FileBody<S> | undefined = undefined,
  const I extends boolean | undefined = undefined,
  const R extends boolean | undefined = undefined,
>(
  def: HttpDefinition<S, M, O> & {
    method: M;
    url: U;
    auth?: A;
    headers?: H;
    output?: O;
    body?: B;
    idempotent?: I;
    reads?: R;
  },
): EffectLogic<
  B extends object ? HttpFileInput<S> : HttpInput<S>,
  HttpOutput<SchemaValue<O>>,
  OpenOf<HttpOpenParts<U, A, H>> &
    ([HttpOpenParts<U, A, H>] extends [never] ? HttpReads<{ method: M; idempotent: I; reads: R; body: B }> : unknown)
>;
export function http<S extends z.ZodType | undefined = undefined>(
  def: AnyHttpDefinition<S>,
): EffectLogic<HttpInput<S>, HttpOutput<unknown>> {
  // The Orchestrator sends the start, and the Effector builds the request: the definition's parts,
  // and `request`'s from the input (ADR-0068).
  if (def.body !== undefined) return httpFileWith(sandboxEffectorPort, def);
  return httpWith(effectorClientOf, def);
}
