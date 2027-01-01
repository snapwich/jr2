// The `query` Effect (ADR-0090): a function of the Workflow that makes calls which only read, decides, and
// returns one value. What it shares with a Script is in function-effect.ts, its start is in
// function-start.ts, and what makes its calls is in query-calls.ts.

import type { ActorLogic, AnyActorLogic, EventObject, InputFrom, OutputFrom } from "xstate";
import type { z } from "zod";
import {
  isEffect,
  type Duration,
  type EffectParts,
  type EffectSnapshot,
  type HttpParts,
  type McpParts,
  type OnlyReads,
} from "./effect.ts";
import {
  argumentsOf,
  functionEffectLogic,
  optionalKeysOf,
  schemaKeysOf,
  timeoutOf,
  type QueryDefinition,
} from "./function-effect.ts";
import { DEFAULT_MAX_CALLS, EffectCallShape } from "./function-wire.ts";
import { openPartsOf, openPartsText } from "./open-effect.ts";
import { maxBodyOf } from "./output-schema.ts";
import { queryHandler } from "./query-calls.ts";
import type { FunctionOutput, Returned } from "./script-effect.ts";

/** The output of a Query. See {@link FunctionOutput}. */
export type QueryOutput<T> = FunctionOutput<T>;

/** The Effects that a Query can call, by name. Each one only reads. */
export type Uses = Readonly<Record<string, AnyActorLogic>>;
/** What the compiler says at an entry of `uses` that does not only read.
 *
 * @internal */
export type NotARead = {
  readonly "a Query makes only calls that read: a GET, a HEAD, an mcp.read or an mcp.prompt with `idempotent: true`, or a POST or an mcp.call with `reads: true`. A write is a state of the Machine, also when it is safe to repeat": never;
};
/** @internal */
export type EachReads<U> = { readonly [N in keyof U]: U[N] extends OnlyReads ? unknown : NotARead };

/** What a call gives when it does not throw. With an `output` schema it has `value`; else an `http` has its whole
 * body.
 *
 * @internal */
export type Succeeded<O> = [Extract<O, { value: unknown }>] extends [never]
  ? O extends { outcome: "response" }
    ? Omit<O, "body" | "truncated"> & { body: string }
    : O extends { outcome: "returned"; isError: true }
      ? never
      : O extends { outcome: "returned" }
        ? O
        : never
  : Extract<O, { value: unknown }>;

/** A response whose status the call takes as data. It has no `value`: the `output` schema reads a good answer only. */
type AsData<O> = Extract<O, { outcome: "response"; body?: string }>;

/** One call of a Query. A failure throws a {@link CallError}. */
export type Call<L extends AnyActorLogic> = {
  (input: InputFrom<L>, options?: { nothrow?: false }): Promise<Succeeded<OutputFrom<L>>>;
  /** With statuses of an `http`, such as `nothrow: [404]`, an answer with one of them is output too. */
  (
    input: InputFrom<L>,
    options: { nothrow: [AsData<OutputFrom<L>>] extends [never] ? never : readonly number[] },
  ): Promise<Succeeded<OutputFrom<L>> | AsData<OutputFrom<L>>>;
  /** With `nothrow: true` the call throws for no output. */
  (input: InputFrom<L>, options: { nothrow: true }): Promise<OutputFrom<L>>;
};
/** The first parameter of the function: one call for each name of `uses`. For a helper in `lib/`, write
 * `Calls<typeof uses>`.
 *
 * `await calls.<name>(input)` makes one call and gives its output. A call that failed throws a {@link CallError}: an
 * outcome that is not `response` or `returned`, a status outside 200 to 299, a result with `isError: true`, or an answer
 * that the `output` schema refuses. With `nothrow: true` it gives each output, and for an `http`, `nothrow: [404]` gives
 * the output for those statuses too.
 *
 * The bounds: 8 calls are open at one time, and the next one waits. What is in flight at one time, with the bound of each
 * answer, has at most 32 MiB. The body of an answer has at most 4 MiB, or the `maxBody` of its definition, to 16 MiB. A
 * longer one is a failure of the call. One Query makes at most `maxCalls`, 1000 by default. The next call throws, with the
 * outcome `refused`: `` this Query made 1000 calls, which is its bound: raise `maxCalls` of the query, or make fewer calls
 * ``. */
export type Calls<U extends Uses> = { readonly [N in keyof U]: Call<U[N]> };

/** What a {@link CallError} has. */
export type CallFailure = {
  /** The name in `uses`. */
  readonly call: string;
  /** The outcome of the call, such as `response`, `returned`, `unreachable` or `invalid`. It is `refused` when jr2 made no
   * call: the input does not match the schema of the call, or the Query is at its `maxCalls`. */
  readonly outcome: string;
  /** Of an `http` that got a response. */
  readonly status?: number;
  /** Of an `http` that got a response: the names are in lowercase. */
  readonly headers?: Readonly<Record<string, string>>;
  /** The body of the response, or the text of the result of an `mcp`. */
  readonly body?: string;
  /** Why it is a failure. */
  readonly reason: string;
};

/**
 * A call of a Query that failed: what `calls.<name>()` throws. The function can catch it and go on, or call again. For a
 * status that you know, `nothrow: [404]` is shorter.
 *
 * @example
 * ```ts
 * import { CallError, http, query } from "@jr2/orchestrator";
 * import { z } from "zod";
 *
 * const Release = z.object({ version: z.string() });
 * const main = http({ method: "GET", url: "https://a.example.com/latest", idempotent: true, output: Release });
 * const mirror = http({ method: "GET", url: "https://b.example.com/latest", idempotent: true, output: Release });
 *
 * export const latest = query(
 *   async (calls) => {
 *     try {
 *       return (await calls.main()).value;
 *     } catch (error) {
 *       if (error instanceof CallError && error.outcome === "unreachable") return (await calls.mirror()).value;
 *       throw error;
 *     }
 *   },
 *   { output: Release, uses: { main, mirror } },
 * );
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/read-with-a-query.md
 */
export class CallError extends Error implements CallFailure {
  override readonly name = "CallError";
  readonly call: string;
  readonly outcome: string;
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly reason: string;
  constructor(failure: CallFailure) {
    super(`calls.${failure.call}: ${failure.reason}`);
    this.call = failure.call;
    this.outcome = failure.outcome;
    this.reason = failure.reason;
    if (failure.status !== undefined) this.status = failure.status;
    if (failure.headers !== undefined) this.headers = failure.headers;
    if (failure.body !== undefined) this.body = failure.body;
  }
}

/** The options of `retry`. It refuses a wrong value: ``retry(call, { tries }): `tries` is a whole number above 0, the first
 * call included`` and ``retry(call, { on }): `on` is a list of statuses, such as [429, 503]``. */
export type RetryOptions = {
  /** How many times it calls, the first one included. Default 4. */
  tries?: number;
  /** The statuses after which it calls again. Default `[429, 502, 503, 504]`. It always calls again after the outcomes
   * `unreachable` and `unknown`. */
  on?: readonly number[];
};
/** The longest wait of `retry`, also when a `retry-after` asks for a longer one. */
export const MAX_RETRY_WAIT_MS = 60_000;

/**
 * Call again after a failure that can pass. It waits 1, 2, 4 seconds and so on, or the time of a `retry-after` that the
 * server gives, and at most 60 seconds each time. The waits count in the timeout of the Query, and each try counts in its
 * `maxCalls`. A call with `nothrow: true` does not throw, so `retry` does not repeat it.
 *
 * @param call - The function that makes the call: `() => calls.runs(input)`.
 * @param options - Optional.
 * @returns What the call gives. After the last try it throws the error of the call.
 *
 * @example
 * ```ts
 * import { http, query, retry } from "@jr2/orchestrator";
 * import { z } from "zod";
 *
 * const Page = z.object({ ids: z.array(z.string()), next: z.number().nullable() });
 * const page = http({
 *   method: "GET",
 *   url: "https://tracker.example.com/issues",
 *   idempotent: true,
 *   input: z.object({ page: z.number() }),
 *   request: ({ page }) => ({ query: { page: String(page) } }),
 *   output: Page,
 * });
 *
 * export const issues = query(
 *   async (calls) => {
 *     const ids: string[] = [];
 *     for (let next: number | null = 1; next !== null; ) {
 *       const input: { page: number } = { page: next };
 *       const { value } = await retry(() => calls.page(input), { tries: 3 });
 *       ids.push(...value.ids);
 *       next = value.next;
 *     }
 *     return ids;
 *   },
 *   { output: z.array(z.string()), uses: { page } },
 * );
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/read-with-a-query.md
 */
export async function retry<T>(call: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const { tries = 4, on = [429, 502, 503, 504] } = options;
  if (typeof call !== "function") {
    throw new Error("retry(call): `call` is a function that makes the call: retry(() => calls.runs(input)) (ADR-0090)");
  }
  if (!Number.isSafeInteger(tries) || tries < 1) {
    throw new Error("retry(call, { tries }): `tries` is a whole number above 0, the first call included (ADR-0090)");
  }
  if (!Array.isArray(on) || !on.every((status) => Number.isInteger(status))) {
    throw new Error("retry(call, { on }): `on` is a list of statuses, such as [429, 503] (ADR-0090)");
  }
  for (let made = 1; ; made++) {
    try {
      return await call();
    } catch (error) {
      if (made >= tries || !(error instanceof CallError) || !canPass(error, on)) throw error;
      const wait = Math.min(MAX_RETRY_WAIT_MS, retryAfterMs(error) ?? 1000 * 2 ** (made - 1));
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** Can this failure pass by itself? */
const canPass = (error: CallError, on: readonly number[]): boolean =>
  error.outcome === "unreachable" ||
  error.outcome === "unknown" ||
  (error.status !== undefined && on.includes(error.status));

/** The wait that the server asks for: a `retry-after` is a number of seconds, or a date. */
function retryAfterMs(error: CallError): number | undefined {
  const asked = error.headers?.["retry-after"]?.trim();
  if (asked === undefined || asked === "") return undefined;
  if (/^\d+$/.test(asked)) return Number(asked) * 1000;
  // `Date.parse` reads a text such as "1.5" as a date too, and each date of HTTP has the name of a day.
  const at = /^[a-z]/i.test(asked) ? Date.parse(asked) : NaN;
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** A `query` Effect's plain data (ADR-0067, ADR-0090): what `jr2 up` and the Machine doc read. The parts of the Effects
 * in `uses` are there by name, so `jr2 up` finds their hosts and their secrets. Each one has its `maxBody`: that of its
 * definition, or the default of a Query. */
export type QueryParts = {
  readonly kind: "query";
  readonly uses: Readonly<Record<string, HttpParts | McpParts>>;
  readonly timeoutMs: number;
  readonly maxCalls: number;
  readonly inputKeys: readonly string[];
  /** Those of them that the state can leave out. Absent: none. */
  readonly optionalKeys?: readonly string[];
  /** Always true: each call only reads. */
  readonly idempotent: true;
  /** Always empty: a Query holds no secret. Those of `uses` are in the parts of each one. */
  readonly secrets: readonly [];
};

declare const none: unique symbol;
/** The input of a Query with no `input` schema.
 *
 * @internal */
export type NoInput = { readonly [none]: true };
/** @internal */
export type QueryInput<I> = [I] extends [NoInput] ? void : I;

/** The timeout of a Query whose definition states none (ADR-0090). */
const DEFAULT_QUERY_TIMEOUT_MS = 10 * 60_000;

/** What a Query does not take, and what to write (ADR-0090). */
const NOT_OF_A_QUERY = {
  idempotent: "a Query only reads, so jr2 always runs it again after a loss",
  secrets:
    'a Query holds no secret: the definition of a call in `uses` names it, such as auth: bearer(secret("<name>"))',
  worktree: "a Query needs no Workspace, and it reaches no file of one: a Script does",
  pin: "a Query starts no program: a Script does",
};

/** The options of `query`. */
export type QueryOptions<S extends z.ZodType, U extends Uses, I = NoInput, In = I> = {
  /** The zod schema of the value that the function returns. It is required: ``query(): `output` is required, and it is a zod
   * schema``. The value is plain JSON of at most 1 MiB. A larger one, and one that the schema refuses, is `invalid`. It refuses
   * a schema that accepts only `undefined`: ``query(): `output` accepts no value, and a function always returns one``. */
  output: S;
  /** The calls of the function, by name: each an `http` or an `mcp` that only reads. At least one. */
  uses: U & EachReads<U>;
  /** The zod schema of the input. The state gives what the schema reads, and the function gets what the schema gives: plain
   * JSON of at most 1 MiB. So a `z.coerce.date()` is `invalid`: give the date as a text. With no schema the function gets
   * no input. */
  input?: z.ZodType<I, In>;
  /** How long the function can run, each run of it together. The wait for its pod does not count. Default `"10m"`,
   * and at most 596 hours. It refuses another value: `query(): timeout "<timeout>" is not a positive duration (like "90s",
   * "10m", "2h") of at most 596 hours`. */
  timeout?: Duration;
  /** The most calls of one Query. Default 1000. It refuses another value than a whole number above 0: ``query(): `maxCalls`
   * is a whole number above 0: the most calls of one Query``. */
  maxCalls?: number;
};

/** The slot logic of a Query. A Gate's look and a Source can read it too. */
export type QueryEffect<I, T> = ActorLogic<
  EffectSnapshot<QueryOutput<T>, QueryInput<I>>,
  EventObject,
  QueryInput<I>
> & {
  readonly effect: QueryParts;
};

/**
 * Make a Query: an Effect whose work is `fn(calls, input)`, a function of the Workflow. It makes only calls that read,
 * decides, and returns one value. It needs no Workspace and holds no secret. A write is a state of the Machine, also when
 * it is safe to repeat.
 *
 * The function runs in a query pod of its own, with Node, the packages of the Instance and a temporary folder, and no
 * network. The Instance Effector makes each call, and holds its secret. {@link Calls} tells what a call gives, and its
 * bounds. A line that the function writes with `console.log` goes to the feed of the run, so do not write what a token of
 * `uses` can read and a reader of the run must not see.
 *
 * `query()` refuses each other definition in `uses`. It takes:
 *
 * - an `http` with `GET` or `HEAD`, and an `mcp.read` or an `mcp.prompt`, marked `idempotent: true`;
 * - an `http` with `POST`, and an `mcp.call`, with `reads: true`: your statement that the call changes nothing. The
 *   function chooses what it sends, so give such a call a token that can only read.
 *
 * It takes no definition with a file as its body, and none with an Open part. The body of an answer has at most 4 MiB, and
 * the `maxBody` of a definition raises that to at most 16 MiB. The refusal names the entry: `` query(): `uses.<name>` is an
 * http with PUT, which a Query never makes. A write is a state of the Machine, also when it is safe to repeat ``. It also
 * refuses an option that it does not know, such as `secrets`, `worktree` or `pin`: `query(): "<option>" is not an option`.
 *
 * Every outcome is output for `onDone`: {@link QueryOutput} tells each one. After an Orchestrator restart, jr2 goes on with
 * the function in its pod. When the pod is gone, jr2 runs the whole function again, at most 3 times in all. When the state
 * exits, jr2 ends the function.
 *
 * @param fn - The function. To end with a failure, throw.
 * @param options - `output` and `uses` are required.
 * @returns An Effect, for a key of `actors`, for the `read` of a Gate's look, or for the `read` of a Source. Its output is a
 *   {@link QueryOutput}.
 *
 * @example
 * ```ts
 * import { bearer, http, jr2Setup, passed, query, secret } from "@jr2/orchestrator";
 * import { z } from "zod";
 *
 * const runs = http({
 *   method: "GET",
 *   url: "https://api.github.com/repos/you/app/actions/runs",
 *   auth: bearer(secret("github-read")),
 *   idempotent: true,
 *   input: z.object({ sha: z.string() }),
 *   request: ({ sha }) => ({ query: { head_sha: sha } }),
 *   output: z.object({ workflow_runs: z.array(z.object({ conclusion: z.string().nullable() })) }),
 * });
 *
 * const ci = query(
 *   async (calls, { sha }) => {
 *     const { value } = await calls.runs({ sha });
 *     return { green: value.workflow_runs.every((run) => run.conclusion === "success") };
 *   },
 *   { input: z.object({ sha: z.string() }), output: z.object({ green: z.boolean() }), uses: { runs } },
 * );
 *
 * export const machine = jr2Setup({
 *   types: {} as { context: { sha: string }; input: { sha: string } },
 *   actors: { ci },
 * }).createMachine({
 *   id: "ci",
 *   context: ({ input }) => ({ sha: input.sha }),
 *   initial: "reading",
 *   states: {
 *     reading: {
 *       invoke: {
 *         src: "ci",
 *         input: ({ context }) => ({ sha: context.sha }),
 *         onDone: [{ guard: ({ event }) => passed(event.output), target: "done" }, { target: "failed" }],
 *       },
 *     },
 *     done: { type: "final" },
 *     failed: { type: "final" },
 *   },
 * });
 * ```
 *
 * @see docs/concepts/effects.md
 * @see docs/guides/read-with-a-query.md
 * @see docs/reference/decisions/0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md
 */
export function query<
  S extends z.ZodType,
  const U extends Uses,
  I = NoInput,
  const V extends Returned<S> = Returned<S>,
  In = I,
>(
  // Only a schema gives the type of the input: a type that the author writes on the parameter is not one that jr2 reads.
  fn: (calls: Calls<U>, input: QueryInput<NoInfer<I>>) => Promise<V>,
  options: QueryOptions<S, U, I, In>,
): QueryEffect<In, z.output<S>> {
  const known = ["output", "uses", "input", "timeout", "maxCalls"];
  const shared = argumentsOf("query", fn, options, known, NOT_OF_A_QUERY);
  const uses = usesOf(options.uses);
  const { maxCalls = DEFAULT_MAX_CALLS } = options;
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 1) {
    throw new Error("query(): `maxCalls` is a whole number above 0: the most calls of one Query (ADR-0090)");
  }
  const parts: QueryParts = {
    kind: "query",
    uses: Object.freeze(
      Object.fromEntries(Object.entries(uses).map(([name, { effect }]) => [name, callParts(effect)])),
    ),
    timeoutMs: timeoutOf("query", options.timeout, DEFAULT_QUERY_TIMEOUT_MS),
    maxCalls,
    inputKeys: schemaKeysOf(shared.input) ?? [],
    ...optionalKeysOf(shared.input),
    idempotent: true,
    secrets: [],
  };
  const definition: QueryDefinition = { kind: "query", fn, ...shared, uses };
  return functionEffectLogic<QueryInput<In>, QueryOutput<z.output<S>>, QueryParts>(
    parts,
    definition,
    queryHandler,
  ) as QueryEffect<In, z.output<S>>;
}

/** The parts of a call, with the bound of its body in a Query. */
const callParts = (parts: HttpParts | McpParts): HttpParts | McpParts =>
  Object.freeze({ ...parts, maxBody: maxBodyOf(parts, "query") });

type UsedCall = AnyActorLogic & { readonly effect: HttpParts | McpParts };

/** The end of each refusal of an entry of `uses` (ADR-0090). */
const A_WRITE = "A write is a state of the Machine, also when it is safe to repeat (ADR-0090)";

/** The entries of `uses`: at least one, each with a name that the wire takes, and each a call that only reads. */
function usesOf(uses: unknown): Readonly<Record<string, UsedCall>> {
  const entries = typeof uses === "object" && uses !== null ? Object.entries(uses) : [];
  if (entries.length === 0) {
    throw new Error(
      'query(): `uses` has at least one call, by name: uses: { runs: http({ method: "GET", url, idempotent: true }) } ' +
        "(ADR-0090)",
    );
  }
  for (const [name, logic] of entries) {
    if (!EffectCallShape.safeParse({ call: "effect", name }).success) {
      throw new Error("query(): a name in `uses` has 1 to 256 characters (ADR-0090)");
    }
    // An object with a `then` is a promise for `await`, so `calls` could not go through an async helper.
    if (name === "then") throw new Error("query(): `uses.then`: give the call another name (ADR-0090)");
    const fault = isEffect(logic) ? writeFault(logic.effect) : "is no Effect, and a Query calls an http or an mcp";
    if (fault !== undefined) throw new Error(`query(): \`uses.${name}\` ${fault}. ${A_WRITE}`);
  }
  return Object.freeze({ ...(uses as Record<string, UsedCall>) });
}

/**
 * Why this Effect is no call of a Query, or undefined when it only reads: the table of ADR-0090. The types say the same
 * for each row ({@link EachReads}), by the marks of `HttpReads` and `McpReads`.
 */
function writeFault(parts: EffectParts): string | undefined {
  if (parts.kind === "query") return "is a Query, and a Query calls no other one: name the calls of that one here";
  if (parts.kind !== "http" && parts.kind !== "mcp") {
    return `is a ${parts.kind} Effect, and a Query makes only calls that read: an http or an mcp`;
  }
  if (parts.kind === "http") {
    const { method } = parts;
    if (method !== "GET" && method !== "HEAD" && method !== "POST") {
      return `is an http with ${method}, which a Query never makes`;
    }
    if (parts.file) return "is an http with a file as its body, and a Query has no Workspace that holds the file";
  }
  const opened = openPartsOf(parts);
  if (opened.length > 0) {
    return `leaves its ${openPartsText(opened)} Open, and a call of a Query is fixed by its definition: state it here`;
  }
  if (parts.kind === "http" ? parts.method === "POST" : parts.op === "call") {
    if (parts.reads === true) return undefined;
    const what = parts.kind === "http" ? "is an http with POST" : "is an mcp.call";
    return (
      `${what}, which a Query makes only with \`reads: true\`: your statement that the call changes nothing, such as a ` +
      "search. If it changes nothing, write `reads: true` in its definition"
    );
  }
  if (parts.idempotent) return undefined;
  const what = parts.kind === "http" ? `is an http with ${parts.method}` : `is an mcp.${parts.op}`;
  return `${what} that is not marked \`idempotent: true\`, and jr2 runs a whole Query again after a loss: mark it`;
}
