// The three helpers that read the output of each Effect (ADR-0067): `passed`, `returnedOf` and `faultOf`.
// Each one reads the output alone, so it takes an output that a Machine kept in its context too.

/** An output of an Effect, whatever its kind. */
type AnyOutput = { readonly outcome: string };

declare const good: unique symbol;
/** A status of 200 to 299, or an exit code of 0. The type of the output has each number, so the mark keeps a failed
 * output in the type where `passed` is false.
 *
 * @internal */
type GoodNumber = number & { readonly [good]: true };

/** What an output is when its Effect did its work and has no `output` schema.
 *
 * @internal */
type Good<O> =
  | (Extract<O, { outcome: "exited"; code: number }> & { code: GoodNumber })
  | (Extract<O, { outcome: "response" }> & { status: GoodNumber })
  | Exclude<Extract<O, { outcome: "returned" | "pushed" | "started" | "ready" }>, { isError: true }>
  | (Extract<O, { outcome: "settled" }> & { status: "done" });

/** The members of an output for which `passed` is true. With an `output` schema it is the one member that has `value`.
 *
 * @internal */
export type Passed<O> = [Extract<O, { value: unknown }>] extends [never] ? Good<O> : Extract<O, { value: unknown }>;

/** The `value` of an output, or `undefined` for a kind that has none.
 *
 * @internal */
export type ValueOf<O> = [Extract<O, { value: unknown }>] extends [never]
  ? undefined
  : Extract<O, { value: unknown }>["value"] | undefined;

/**
 * Did the Effect do its work? Use it in a guard, for the output of each kind of Effect. It is true for:
 *
 * - a `command`: `exited` with code 0;
 * - an `http`: `response` with a status of 200 to 299;
 * - an `mcp`: `returned` with a result that is not an error;
 * - a Script and a Query: `returned`;
 * - a `push`: `pushed`, also when it is `unchanged`;
 * - a `dispatch`: `started`; with `wait: true`, `settled` with the status `done`;
 * - `worktree()`: `ready`.
 *
 * It is never true for `invalid`. So for an Effect with an `output` schema it also says that the schema accepted the
 * answer, and the output has `value`.
 *
 * @param output - The output of an Effect: `event.output` in the `onDone` of its state.
 * @returns `true` when the Effect did its work.
 *
 * @example
 * ```ts
 * import { command, jr2Setup, passed } from "@jr2/orchestrator";
 *
 * export const machine = jr2Setup({
 *   actors: { tests: command(["npm", "test"]) },
 * }).createMachine({
 *   id: "tests",
 *   initial: "testing",
 *   states: {
 *     testing: {
 *       invoke: {
 *         src: "tests",
 *         onDone: [{ guard: ({ event }) => passed(event.output), target: "green" }, { target: "red" }],
 *       },
 *     },
 *     green: { type: "final" },
 *     red: { type: "final" },
 *   },
 * });
 * ```
 *
 * @see docs/concepts/effects.md
 */
export function passed<O extends AnyOutput>(output: O): output is O & Passed<O> {
  const o = output as AnyOutput & Readonly<Record<string, unknown>>;
  switch (o.outcome) {
    case "exited":
      return o.code === 0;
    case "response":
      return typeof o.status === "number" && o.status >= 200 && o.status <= 299;
    case "returned":
      return o.isError !== true;
    case "settled":
      return o.status === "done";
    case "pushed":
    case "started":
    case "ready":
      return true;
    default:
      return false;
  }
}

/**
 * The `value` of an output: what a Script or a Query returned, or what the `output` schema of another Effect gave. It is
 * `undefined` when `passed(output)` is false, and for an Effect with no `output` schema. Use it in an `assign`, which
 * does not keep what the guard found.
 *
 * @param output - The output of an Effect.
 * @returns The value, or `undefined`.
 *
 * @example
 * ```ts
 * import { http, jr2Setup, passed, query, returnedOf } from "@jr2/orchestrator";
 * import { assign } from "xstate";
 * import { z } from "zod";
 *
 * const Health = z.object({ up: z.boolean() });
 * const web = http({ method: "GET", url: "https://web.example.com/health", idempotent: true, output: Health });
 * const api = http({ method: "GET", url: "https://api.example.com/health", idempotent: true, output: Health });
 * const status = query(
 *   async (calls) => {
 *     const answers = await Promise.all([calls.web(), calls.api()]);
 *     return { up: answers.every(({ value }) => value.up) };
 *   },
 *   { output: Health, uses: { web, api } },
 * );
 *
 * export const machine = jr2Setup({
 *   types: {} as { context: { up: boolean } },
 *   actors: { status },
 * }).createMachine({
 *   id: "status",
 *   context: { up: false },
 *   initial: "reading",
 *   states: {
 *     reading: {
 *       invoke: {
 *         src: "status",
 *         onDone: [
 *           {
 *             guard: ({ event }) => passed(event.output),
 *             actions: assign({ up: ({ event }) => returnedOf(event.output)?.up ?? false }),
 *             target: "done",
 *           },
 *           { target: "done" },
 *         ],
 *       },
 *     },
 *     done: { type: "final" },
 *   },
 * });
 * ```
 *
 * @see docs/concepts/effects.md
 */
export function returnedOf<O extends AnyOutput>(output: O): ValueOf<O> {
  return (passed(output) ? (output as { value?: unknown }).value : undefined) as ValueOf<O>;
}

/** The most characters of a reason, or of what another program said, that a fault repeats. */
const MAX_SAID = 1000;

/**
 * Why the Effect did not do its work, as text for a person or an Agent: at most 1000 characters of the `reason` of the
 * output, or of the `message` of a function that threw or whose value the schema refused; or the exit code, the status
 * or the error of a tool, with at most 1000 characters of what the program or the server said. For a Script or a Query
 * that ran too long, it is `it ran past its timeout`. It is `undefined` exactly when `passed(output)` is true.
 *
 * @param output - The output of an Effect.
 * @returns The reason, or `undefined`.
 *
 * @example
 * ```ts
 * import { command, faultOf, jr2Setup } from "@jr2/orchestrator";
 * import { assign } from "xstate";
 *
 * export const machine = jr2Setup({
 *   types: {} as { context: { fault?: string } },
 *   actors: { tests: command(["npm", "test"]) },
 * }).createMachine({
 *   id: "tests",
 *   context: {},
 *   initial: "testing",
 *   states: {
 *     testing: {
 *       invoke: {
 *         src: "tests",
 *         onDone: { target: "done", actions: assign({ fault: ({ event }) => faultOf(event.output) }) },
 *       },
 *     },
 *     done: { type: "final" },
 *   },
 * });
 * ```
 *
 * @see docs/concepts/effects.md
 */
export function faultOf(output: AnyOutput): string | undefined {
  if (passed(output)) return undefined;
  const o = output as AnyOutput & Readonly<Record<string, unknown>>;
  if (typeof o.reason === "string" && o.reason !== "") return bounded(o.reason, "start");
  // What the function of a Script or of a Query threw, or why its value is `invalid`.
  if (typeof o.message === "string" && o.message !== "") return bounded(o.message, "start");
  // The end of what a program wrote, and the start of what a server said: each is where the reason is.
  const wrote = said(o.stderr, "end");
  switch (o.outcome) {
    case "exited":
      return (typeof o.code === "number" ? `exit code ${o.code}` : `ended by ${String(o.signal)}`) + wrote;
    case "threw":
      return "the function threw an error with no message";
    case "timeout":
      return `it ran past its timeout${wrote}`;
    case "killed":
      return `killed by ${String(o.signal)}${wrote}`;
    case "response":
      return `status ${String(o.status)}${said(o.body, "start")}`;
    case "returned":
      return `the tool gave an error${said(o.text, "start")}`;
    case "refused":
      return `refused with status ${String(o.status)}${said(Array.isArray(o.report) ? o.report.join("\n") : "", "start")}`;
    case "settled":
      return o.status === "live"
        ? `the run ${String(o.run)} did not end before the timeout`
        : `the run ${String(o.run)} ended ${String(o.status)}${said((o.output as { reason?: unknown } | null | undefined)?.reason, "start")}`;
    default:
      return `the outcome is ${o.outcome}`;
  }
}

/** What a program or a server said, after a colon and bounded, or nothing. */
function said(text: unknown, keep: "start" | "end"): string {
  const words = typeof text === "string" ? text.trim() : "";
  return words === "" ? "" : `: ${bounded(words, keep)}`;
}

/** At most `MAX_SAID` characters of a text, with a mark where it is cut. */
function bounded(text: string, keep: "start" | "end"): string {
  if (text.length <= MAX_SAID) return text;
  return keep === "end" ? `…${text.slice(-MAX_SAID)}` : `${text.slice(0, MAX_SAID)}…`;
}
