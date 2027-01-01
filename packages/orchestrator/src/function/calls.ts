// `calls`, the first parameter of the function of a Query (ADR-0090): one call for each name of `uses`. A call sends its
// name and its input, and nothing else: the Orchestrator makes the request from its own definition of the same name. The
// answer is the output of the Effect as its Effector gave it, and here the `output` schema reads it and a failure throws.

import type { QueryDefinition } from "../effects/function-effect.ts";
import { instanceKindOf, type InstanceKind } from "../effects/http-effect.ts";
import type { HttpWireOutput, McpWireOutput } from "../effects/effector-wire.ts";
import { DEFAULT_QUERY_BODY_BYTES, MAX_INPUT_BYTES, freeBytes, plainTreeOf } from "../effects/function-wire.ts";
import { faultOf } from "../effects/outcome.ts";
import { CallError, type Calls, type CallFailure, type QueryParts, type Uses } from "../effects/query-effect.ts";
import type { Asks } from "./asks.ts";

/** The wire has an output for each kind of Effect, and `uses` takes these two. */
type Output = HttpWireOutput | McpWireOutput;
/** `nothrow` of a call: each failure is data, or the statuses that are. */
type Taken = true | readonly number[];

const NO_BYTES = new Uint8Array(0);

/** Make `calls`. */
export function callsOf(definition: QueryDefinition, parts: QueryParts, asks: Asks): Calls<Uses> {
  let made = 0;
  const calls: Record<string, unknown> = {};
  for (const [name, logic] of Object.entries(definition.uses)) {
    const kind = instanceKindOf(logic);
    const used = parts.uses[name];
    if (kind === undefined || used === undefined) {
      throw new Error(`uses.${name} is not an http or an mcp Effect that jr2 can call (ADR-0090)`);
    }
    const maxBody = used.maxBody ?? DEFAULT_QUERY_BODY_BYTES;
    calls[name] = async (input: unknown, options: { nothrow?: unknown } = {}) => {
      const taken = takenOf(name, kind, options);
      const body = inputOf(name, input);
      if (made >= parts.maxCalls) {
        const reason = `this Query made ${parts.maxCalls} calls, which is its bound: raise \`maxCalls\` of the query, or make fewer calls (ADR-0090)`;
        throw new CallError({ call: name, outcome: "refused", reason });
      }
      made += 1;
      const got = await asks.ask({ call: "effect", name }, body, maxBody);
      if ("refused" in got) throw new CallError({ call: name, outcome: "refused", reason: got.refused });
      const { body: bytes } = got;
      const output = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString("utf8")) as Output;
      freeBytes(bytes);
      return read(name, kind, output, maxBody, taken);
    };
  }
  return Object.freeze(calls) as Calls<Uses>;
}

/** What a call gives for an output, or the throw of a {@link CallError} for a failure. */
function read(name: string, kind: InstanceKind, output: Output, maxBody: number, taken: Taken): unknown {
  // The value of a call is in no row of the ledger, so the bound of the body alone holds for it.
  const bounds = { maxBody, maxValue: Number.POSITIVE_INFINITY };
  if (taken === true) return kind.answer(output, bounds);

  const failure = (reason: string, outcome: string = output.outcome): CallError => {
    const said: { -readonly [K in keyof CallFailure]: CallFailure[K] } = { call: name, outcome, reason };
    if (output.outcome === "response") {
      said.status = output.status;
      said.headers = output.headers;
      if (output.body !== undefined) said.body = output.body;
    } else if (output.outcome === "returned") said.body = output.text;
    return new CallError(said);
  };

  if (output.outcome === "response" && taken.includes(output.status)) {
    // A status that the call takes as data: the `output` schema reads a good answer only.
    if (output.status < 200 || output.status > 299) return output;
  }
  const fault = faultOf(output);
  if (fault !== undefined) throw failure(fault);
  if ("truncated" in output && output.truncated === true) {
    throw failure(
      `the answer was cut: it is longer than maxBody (${maxBody} bytes), or it stopped before its end. Raise ` +
        "`maxBody` of the definition, to at most 16 MiB, or ask for less (ADR-0090)",
    );
  }
  const answer = kind.answer(output, bounds) as { outcome: string; reason?: string };
  if (answer.outcome === "invalid") throw failure(answer.reason ?? "the output schema refused the answer", "invalid");
  if (answer.outcome !== "response" || "value" in answer) return answer;
  // A body that is not text is not on the wire. `contentType` and `size` tell of it.
  return { ...answer, body: (answer as { body?: string }).body ?? "" };
}

function takenOf(name: string, kind: InstanceKind, options: { nothrow?: unknown }): Taken {
  const unknown = Object.keys(options).find((key) => key !== "nothrow");
  if (unknown !== undefined) throw new Error(`calls.${name}: "${unknown}" is not an option; the option is nothrow`);
  const { nothrow } = options;
  if (nothrow === undefined || nothrow === false) return [];
  if (nothrow === true) return true;
  if (kind.kind === "http" && Array.isArray(nothrow) && nothrow.every((status) => Number.isInteger(status))) {
    return nothrow as number[];
  }
  throw new Error(
    `calls.${name}: \`nothrow\` is true${kind.kind === "http" ? ", or a list of statuses, such as [404]" : ""} (ADR-0090)`,
  );
}

/** The input as JSON. No input has no bytes. */
function inputOf(name: string, input: unknown): Uint8Array {
  if (input === undefined) return NO_BYTES;
  let json: string | undefined;
  try {
    json = JSON.stringify(input);
  } catch (error) {
    throw new Error(`calls.${name}: the input has no JSON form: ${(error as Error).message}`);
  }
  if (json === undefined) throw new Error(`calls.${name}: the input has no JSON form: it is a ${typeof input}`);
  const bytes = Buffer.from(json, "utf8");
  if (bytes.length > MAX_INPUT_BYTES) {
    throw new Error(`calls.${name}: the input has ${bytes.length} bytes as JSON, and its bound is 1 MiB (ADR-0090)`);
  }
  const tree = plainTreeOf(bytes);
  if ("reason" in tree) throw new Error(`calls.${name}: the input is no plain JSON: ${tree.reason} (ADR-0090)`);
  return bytes;
}
