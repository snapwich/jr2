// The process of one function (ADR-0090): it imports the workflow file, walks to the slot, and runs `fn($, input)` or
// `fn(calls, input)` one time. The listener starts it (held.ts) and speaks the frames of function-wire.ts with it on file
// descriptor 3: it gives the `start` and each answer, and this process gives `started`, each request, the lines of the
// feed and the one result. Nothing runs after the result: the listener then kills this process.
//
//   node process.ts <kind of the pod> <the folder of the tree>

import { Socket } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { addressText, functionAt } from "../authoring/function-address.ts";
import {
  MAX_MESSAGE,
  MAX_VALUE_BYTES,
  encodeFrame,
  freeBytes,
  orchestratorFrames,
  plainTreeOf,
  type FromFunction,
  type FunctionKind,
  type ToFunction,
} from "../effects/function-wire.ts";
import type { QueryParts } from "../effects/query-effect.ts";
import type { ScriptParts } from "../effects/script-effect.ts";
import { asksOf, cutText } from "./asks.ts";
import { callsOf } from "./calls.ts";
import { consoleToFeed, feedOf } from "./feed.ts";
import { shellOf } from "./shell.ts";

type Start = Extract<ToFunction, { frame: "start" }>;
type NoValue = "threw" | "invalid" | "no-function";

const [kindOfThePod, root] = process.argv.slice(2) as [FunctionKind, string];
// The allocator read it when this process started. The author's function and what it starts do not get it.
delete process.env["MALLOC_MMAP_THRESHOLD_"];
const wire = new Socket({ fd: 3, readable: true, writable: true });

let started = false;
let ended = false;
const send = (head: FromFunction, body?: Uint8Array): void => {
  if (!ended) wire.write(encodeFrame(head, body));
};
const feed = feedOf((text) => send({ frame: "feed", text }));
const asks = asksOf((frame) => {
  if (!ended) wire.write(frame, () => freeBytes(frame));
});

/** The one result. */
function end(head: Extract<FromFunction, { frame: "result" }>, body?: Uint8Array): void {
  if (ended) return;
  feed.close();
  send(head, body);
  ended = true;
}
const fail = (outcome: NoValue, message: string): void =>
  end({ frame: "result", outcome, message: cutText(message, MAX_MESSAGE) });

/** The message of what was thrown. */
const messageOf = (error: unknown): string => {
  try {
    return error instanceof Error ? error.message || error.name : `it threw ${String(error)}`;
  } catch {
    return "it threw a value that has no text";
  }
};

async function run(start: Start, input: Uint8Array): Promise<void> {
  const { address } = start;
  let exports: unknown;
  try {
    exports = await import(pathToFileURL(join(root, address.file)).href);
  } catch (error) {
    return fail("no-function", importFault(address.file, messageOf(error)));
  }
  const at = functionAt(exports, address);
  if ("fault" in at) return fail("no-function", at.fault);
  const { definition, effect } = at;
  if (definition.kind !== kindOfThePod) {
    const is = definition.kind === "script" ? "a Script" : "a Query";
    return fail("no-function", `${addressText(address)} is ${is}, and this is a ${kindOfThePod} pod (ADR-0090)`);
  }
  if (definition.kind === "script" && start.cwd === undefined) {
    return fail("no-function", `${addressText(address)}: the start of a Script names no working directory (ADR-0090)`);
  }

  let first: unknown;
  if (definition.kind === "script") {
    const { timeoutMs } = effect as ScriptParts;
    const from = performance.now();
    const leftMs = (): number => timeoutMs - (performance.now() - from);
    first = shellOf({ asks, log: feed.write, cwd: start.cwd!, leftMs });
  } else {
    try {
      first = callsOf(definition, effect as QueryParts, asks);
    } catch (error) {
      return fail("no-function", `${addressText(address)}: ${messageOf(error)}`);
    }
  }
  // A Script with no `input` schema has the input {}, and a Query with none has no input.
  const value = input.length > 0 ? JSON.parse(Buffer.from(input).toString("utf8")) : undefined;
  const given = value === undefined && definition.kind === "script" ? {} : value;

  // The top of a file can fail after the import, in a timer or a promise that nobody holds. The result is out then.
  if (ended) return;
  started = true;
  send({ frame: "started" });
  feed.open();
  let returned: unknown;
  try {
    returned = await definition.fn(first as never, given as never);
  } catch (error) {
    return fail("threw", messageOf(error));
  }
  give(returned);
}

/** The value that the function returned, as JSON, or `invalid`. */
function give(value: unknown): void {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    return fail("invalid", `the value has no JSON form: ${messageOf(error)}`);
  }
  if (json === undefined) {
    const what = value === undefined ? "the function returned no value" : `the value is a ${typeof value}`;
    return fail("invalid", `${what}, and a value has a JSON form (ADR-0090)`);
  }
  const bytes = Buffer.from(json, "utf8");
  if (bytes.length > MAX_VALUE_BYTES) {
    return fail("invalid", `the value has ${bytes.length} bytes as JSON, and its bound is 1 MiB (ADR-0090)`);
  }
  const tree = plainTreeOf(bytes);
  if ("reason" in tree) return fail("invalid", `the value is no plain JSON: ${tree.reason} (ADR-0090)`);
  end({ frame: "result", outcome: "returned" }, bytes);
}

/** Why a workflow file did not load. The pod does not get two parts of the Assembly, and a file that needs one at its top
 * loads in the Orchestrator and not here. */
function importFault(file: string, message: string): string {
  const said = message.replaceAll(`${root}/`, "").replaceAll(pathToFileURL(root).href + "/", "");
  const needs = message.includes(`${root}/jr2.config`)
    ? "jr2.config.ts"
    : message.includes(`${root}/images/`)
      ? "a file of images/"
      : undefined;
  if (needs === undefined) return `${file} did not load in the pod of the function: ${said}`;
  return (
    `${file} needs ${needs} when it loads, and the pod of a function does not get it. The top of a workflow file runs ` +
    "in the Orchestrator and in each pod: put what both need into a file of lib/, or read it in the function that uses " +
    `it (ADR-0090). ${said}`
  );
}

// An error that no part of the function catches (a rejected call with no `await`, a throw in a timer) is its failure.
process.on("uncaughtException", (error) => fail(started ? "threw" : "no-function", messageOf(error)));

consoleToFeed(feed);
const reader = orchestratorFrames();
wire.on("data", (bytes: Buffer) => {
  const { frames, fault } = reader.push(bytes);
  freeBytes(bytes);
  for (const { head, body } of frames) {
    if (head.frame === "start") void run(head, body);
    else if (head.frame === "answer" || head.frame === "refused") {
      const { request } = head;
      asks.settle(request, head.frame === "answer" ? { answer: head.answer, body } : { refused: head.reason });
      // After this turn `$` or `calls` made its value of the bytes, and freed them.
      setImmediate(() => send({ frame: "taken", request }));
    }
  }
  if (fault !== undefined) fail(started ? "threw" : "no-function", `the wire of the function broke: ${fault.message}`);
});
// The listener is gone, so nobody can read a result. Its end is the end of this process.
wire.on("error", () => process.exit(1));
wire.on("close", () => process.exit(1));
