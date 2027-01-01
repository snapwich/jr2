// What does the calls of a Query (ADR-0090): the FunctionHandler of `query()`. The pod of the function names a call and gives
// an input, and it is hostile. The Instance Effector accepts each pair of host and secret of the Instance, so this file is
// the only guard between the pod and the Effect secrets:
//
//   - The name is an own key of the `uses` that the Machine of the run has. No other word of the pod decides which request
//     goes out: the definition makes it, with the code of an `http` and of an `mcp` state (`instanceKindOf`).
//   - The input becomes a plain tree, and the input schema of the definition reads it here, also when the pod did so.
//   - What throws on that input (the schema, or `request` of the definition) is a refusal of the call, and nothing is sent.
//
// The request goes to the Effector on the way of a state (`followEffect`), and the pod gets the output unchanged: the
// `calls` of the function (function/calls.ts) reads the `output` schema and throws.
//
// NO ROW, AND NO SECOND TRY. A call has no row in the ledger. The Effector knows it by the run of the function, the number
// of the request, and a hash of the name and the input: no call of one run gets the answer of another one, and a pod that
// asks a number again with another name or input gets no outcome of the first. As soon as the Orchestrator has an outcome,
// the Effector drops it: a Query can make 1000 calls, and the memory of the Effector is that of each `http`, `mcp` and
// `dispatch` state too. A pod that asks again for an answer that it lost then makes the call again. When the Effector lost a call that it had,
// the output is `unknown`, and the function decides if it calls again. After a restart of the Orchestrator, or a lost
// connection to the pod, the pod asks again for what it got no answer to: the Orchestrator follows the call that the
// Effector still holds, and makes the call when it holds none.

import { createHash } from "node:crypto";
import { errorOf } from "../lib/log.ts";
import {
  EffectorMalformed,
  EffectorRefused,
  effectorClientOf,
  type EffectorPort,
  type StartRequest,
} from "./effector-wire.ts";
import type { FunctionHandler, FunctionRequest } from "./function-run.ts";
import type { HandlerOf } from "./function-start.ts";
import { MAX_MESSAGE, plainTreeOf } from "./function-wire.ts";
import { followEffect, instanceKindOf, tooLarge, type EffectorOutput, type InstanceKind } from "./http-effect.ts";
import { maxBodyOf } from "./output-schema.ts";
import { dropOutcome } from "./outcome-drop.ts";
import type { QueryParts } from "./query-effect.ts";

/** One call of `uses`: how its Effect makes a request, and the bound of its body. */
type UsedCall = { readonly kind: InstanceKind; readonly maxBody: number };

/** The handler of a Query, in a state, or as the read of a look or of a Source. It throws before a pod is asked for when the
 * Orchestrator has no Instance Effector. */
export const queryHandler: HandlerOf<QueryParts> = (seat) => {
  const { slot, parts, definition, binding } = seat;
  const target = binding.effector?.("instance");
  if (target === undefined) {
    throw new Error(
      `query "${slot}": its calls run in the Instance Effector, and this Orchestrator knows none — \`jr2 up\` ` +
        "converges it when a registered Machine has a Query (ADR-0068, ADR-0090)",
    );
  }
  return queryCalls(usesOf(parts, definition), effectorClientOf(target), toldCalls(seat));
};

/** The calls by name. A map has no name but those of `uses`: `constructor` or `__proto__` finds nothing. */
function usesOf(
  parts: QueryParts,
  definition: Parameters<typeof queryHandler>[0]["definition"],
): Map<string, UsedCall> {
  const uses = new Map<string, UsedCall>();
  if (definition.kind !== "query") return uses;
  for (const [name, used] of Object.entries(parts.uses)) {
    const kind = Object.hasOwn(definition.uses, name) ? instanceKindOf(definition.uses[name]) : undefined;
    // `query()` takes only an http and an mcp that the Instance Effector runs.
    if (kind !== undefined) uses.set(name, { kind, maxBody: maxBodyOf(used, "query") });
  }
  return uses;
}

/** The calls for the tap (ADR-0087). A call has no row, so what a restart of the Orchestrator interrupts is told when the pod
 * asks for it again, as a new call. */
type CallTells = {
  /** jr2 makes this call. It gives what tells its end, and a second end is none. */
  readonly made: (asked: FunctionRequest, kind: InstanceKind["kind"]) => (output: EffectorOutput) => void;
  /** This run of the function ended: each call of it that has no end is `aborted`. */
  readonly over: (of: string) => void;
};

function toldCalls({ id, binding, part }: Parameters<typeof queryHandler>[0]): CallTells {
  /** The calls with no end, by the run of the function: what says that each one is `aborted`. */
  const open = new Map<string, Set<() => void>>();
  return {
    made: ({ function: of, request, ask }, kind) => {
      const name = ask.call === "effect" ? ask.name : "";
      const startedAt = Date.now();
      const nth = part();
      const calls = open.get(of) ?? new Set();
      open.set(of, calls);
      const tell = (outcome: string, status?: number): void => {
        if (!calls.delete(aborted)) return;
        const call = { effectId: id, function: of, request, nth, name, ...(status !== undefined ? { status } : {}) };
        binding.tap?.({ type: "call-ended", at: Date.now(), startedAt, ...call, labels: { kind, outcome } });
      };
      const aborted = (): void => tell("aborted");
      calls.add(aborted);
      return (output) => tell(output.outcome, output.outcome === "response" ? output.status : undefined);
    },
    over: (of) => {
      for (const aborted of [...(open.get(of) ?? [])]) aborted();
      open.delete(of);
    },
  };
}

function queryCalls(uses: ReadonlyMap<string, UsedCall>, port: EffectorPort, tells: CallTells): FunctionHandler {
  /** The calls of each run that the Effector can hold, by their ids. */
  const sent = new Map<string, Set<string>>();
  return {
    ask: async (asked) => {
      const made = requestOf(uses, asked);
      if ("refused" in made) return { refused: made.refused.slice(0, MAX_MESSAGE) };
      const ended = tells.made(asked, made.kind);
      let { output } = made as { output?: EffectorOutput };
      if ("request" in made) {
        const id = idOf(asked);
        const ids = sent.get(asked.function) ?? new Set();
        sent.set(asked.function, ids.add(id));
        output = await outputOf(port, id, asked, made.request);
        ids.delete(id);
        // These two have no body, and the Effector can hold none of them.
        if (output.outcome !== "unknown" && output.outcome !== "refused") void dropOutcome(port, id, () => ids.has(id));
      }
      ended(output!);
      return { answer: { call: "effect" }, body: Buffer.from(JSON.stringify(output), "utf8") };
    },
    bodyBound: (name) => uses.get(name)?.maxBody ?? 0,
    // A Query started nothing in a Sandbox. The runner aborts the signal of each call that is in flight, and takes no answer
    // of an earlier run. The Effector finishes such a call, and its outcome goes then. When the Orchestrator stops, the runner
    // does not call this, so the next one finds the call.
    end: async (of) => {
      tells.over(of);
      const ids = sent.get(of) ?? [];
      sent.delete(of);
      for (const id of ids) void dropOutcome(port, id);
    },
  };
}

/** The request of the Orchestrator's own definition for what the pod asks, or why there is none: the pod puts
 * `calls.<name>: ` before that reason. A request that is too large
 * for the Effector has its output already, as in a state. It never throws. */
function requestOf(
  uses: ReadonlyMap<string, UsedCall>,
  { ask, body }: FunctionRequest,
): (({ request: StartRequest } | { output: EffectorOutput }) & Pick<InstanceKind, "kind">) | { refused: string } {
  if (ask.call !== "effect") return { refused: "a Query makes calls, and starts no program and reads no file" };
  const used = uses.get(ask.name);
  if (used === undefined) return { refused: `\`uses\` of this Query has no call ${JSON.stringify(ask.name)}` };
  let input: unknown;
  if (body.length > 0) {
    const tree = plainTreeOf(body);
    if ("reason" in tree)
      return { refused: `${used.kind.kind} "${ask.name}": its input is no plain JSON: ${tree.reason}` };
    input = tree.value;
  }
  try {
    const request = used.kind.request(input, ask.name, used.maxBody);
    // The measure is in the `try`, because JSON can refuse what `request` of the definition made.
    const large = tooLarge(request);
    const { kind } = used.kind;
    return large === undefined ? { kind, request } : { kind, output: large };
  } catch (err) {
    return { refused: errorOf(err) };
  }
}

/** The id of a call on the Effector. The pod chooses the number, so the id has a hash of what it asked for: an honest pod
 * asks again with the same bytes. */
function idOf({ function: of, request, ask, body }: FunctionRequest): string {
  const name = ask.call === "effect" ? ask.name : "";
  const asked = createHash("sha256").update(name).update("\0").update(body).digest("hex").slice(0, 16);
  return `${of}.call-${request}.${asked}`;
}

/** Send the request, and give the output of the Effector. */
async function outputOf(
  port: EffectorPort,
  id: string,
  { again, signal, waits }: FunctionRequest,
  request: StartRequest,
): Promise<EffectorOutput> {
  try {
    return await followEffect(port, {
      id,
      request: () => request,
      idempotent: false,
      signal,
      waits,
      ...(again ? { held: "or-send" as const } : {}),
    });
  } catch (err) {
    // Two defects of jr2 or of its config, which are the `onError` of a state. A next run of the function would meet each
    // one again, so here it is an output, and the call throws.
    if (!signal.aborted && err instanceof EffectorRefused) return { outcome: "refused", reason: err.message };
    if (!signal.aborted && err instanceof EffectorMalformed) return { outcome: "unknown", reason: err.message };
    throw err;
  }
}
