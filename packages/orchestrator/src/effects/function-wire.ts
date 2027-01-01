// The wire between the Orchestrator and the pod of a function (ADR-0058, ADR-0090): a script pod or a query
// pod. This file is its one definition. Both ends are TypeScript of this package: the Orchestrator's client,
// and the program that runs in the pod, `src/function/main.ts`, which the Kit image of the Orchestrator holds
// (ADR-0069). So the pod has the packages at the Orchestrator's version, and no copy of this file exists.
// The examples are in `testdata/function-wire.json`.
//
// THE CONNECTION. The Orchestrator dials the IP address in the status of the Function object, on
// FUNCTION_PORT, with mutual TLS 1.3, no early data and no resumed session. It proves the key whose seed is
// `HMAC-SHA256(signing key, "function:" + name of the object)`. The pod sends and reads nothing before that
// key is proven. The Orchestrator does not trust the key of the pod.
//
// THE VALUE COMES FIRST. The pod sends the value of its object: FUNCTION_VALUE_BYTES bytes of ASCII, with no
// length and no frame. The Orchestrator reads exactly that many bytes within VALUE_TIMEOUT_MS and compares
// them in constant time. It sends NOTHING before that. A pod that gives no value, or a wrong one, is lost.
//
// A FRAME comes after it, in both directions: 4 bytes, the length of the head; 4 bytes, the length of the
// body, each an unsigned big-endian number; the head, which is JSON in UTF-8; and the body, which is raw
// bytes. The head is jr2's own and small, and a shape of this file checks it. The body is an author's value
// as JSON, or the bytes of a file or of a program. The reader checks each length before it holds that many
// bytes: the head against MAX_HEAD_BYTES, and the body, after the head, against the bound of its kind.
//
// ONE CONNECTION IS FOR ONE FUNCTION. The first frame of the Orchestrator names it: `start`, or `attach` after
// a connection broke or the Orchestrator started again. A script pod that serves two Scripts at one time has
// two connections. So the bounds of a function are those of a connection, and one Script that does not read
// does not stop another one.
//
//   Orchestrator                         pod
//                                        the value
//   start (the input), or attach
//                                        want-tree, when it does not hold the tree
//   tree, tree, ..., tree-end
//                                        place false, place true: only in a script pod that is full
//                                        started: the clock of the timeout starts
//                                        request 1, request 2, feed, ...
//   answer 2, answer 1, ...
//                                        taken 2, taken 1, ...
//                                        result
//   end
//
// - A `start` whose function the pod holds already starts nothing and attaches. An `attach` to one that the
//   pod does not hold, or that has ended, gets `gone`.
// - After an `attach` the pod sends `started` when the function had started, then each `request` that has no
//   answer yet, with its old number, or the kept `result`. So a program starts one time: the Orchestrator
//   knows the number, and it follows the program that it started for it.
// - A script pod runs MAX_SCRIPTS_AT_ONCE functions at one time. It keeps a `start` above that, says `place` with
//   `has: false`, and starts the function in the order of the starts, when the process of another one ended: it then says
//   `place` with `has: true`. The Orchestrator counts too and sends no such `start`, but its count is lost when it starts
//   again, and only the pod knows which processes live (ADR-0090).
// - `taken` says that the process of the function has an answer. The Orchestrator sends no more than MAX_IN_FLIGHT_BYTES of
//   answers to one pod before it hears that, for all functions of the pod together. The pod says it on the connection that
//   it has then, and one with a number that nobody waits for says nothing.
// - `end` is the Orchestrator's last frame: it has the result, or the Effect ended for another reason (its
//   state exited, its timeout passed, the function broke a rule). The pod ends the process of the function,
//   forgets its result and closes the connection. A pod gives a result until its `end`, and never after it.
//   When jr2 cannot tell how a program ended, no frame says so: the Orchestrator sends `end`, so the function ends with its
//   process and cannot catch it. A `start` of a function that ended gets no frame: the pod closes the connection.
// - Two functions that start at one time in a pod with no tree each send `want-tree`, and each gets the whole tree on its
//   own connection. The pod keeps the first one that is whole. An `attach` before the tree came gets `want-tree` again.
// - A pod holds one tree for its life, and a query pod serves one function: a `start` that wants more gets `no-function`.
// - The Orchestrator reads no frame of a function after its `end`. It counts one as `late`.
//
// THE TRUST. A frame of a pod is hostile (ADR-0090). It holds no url, method, header, secret, run or
// Workspace, and no id but the number of a request. A frame that breaks a rule of this file ends the
// connection and the function: a length past a bound, bytes that are no JSON, a head that no shape takes, a
// value that is no plain tree, a number of a request that is not the last one and 1 more, a request of the
// other kind of pod, a second `result`, or more frames than the rate. A function also ends when it passes a
// bound on what is in flight, because the honest pod waits before it sends.
// A value of an author is a PLAIN TREE before a schema reads it: at most MAX_TREE_DEPTH deep and
// MAX_TREE_VALUES values, with no key `__proto__`, `constructor` or `prototype`. Each head is one too.
// An input can be absent (a function or a call with no `input` schema): its body then has no bytes. A returned
// value is never absent: a function that returns no value gives `invalid`.
// The rate is one over time: the bytes of an honest pod can wait in the network and come together, so a pod can
// send at one time what the rate gives in RATE_BURST_SECONDS.
// The JSON that the Orchestrator reads of one function has a rate too, because the count of the frames does not bound the
// work of its main thread. It is no rule of the wire that a pod can break: above it the Orchestrator reads later, and TCP
// holds the pod.
//
// The schema language is zod, as for the Effector's wire (effector-wire.ts): the two ends are one language and
// one package, so one text gives the type and the check, and a generator would add a step and no safety.

import { z } from "zod";
import { MAX_PROGRAM_OUTPUT_BYTES, ScriptAnswerShape, ScriptCallShape } from "./effector-wire.ts";
import type { Parsed } from "./output-schema.ts";

// --- The connection -------------------------------------------------------------------------------

/** The one port of a script pod and of a query pod. The NetworkPolicy of these pods admits the Orchestrator to it
 * alone (ADR-0084). */
export const FUNCTION_PORT = 8445;
/** The env of the pod, which the operator writes from the Function object. */
export const FUNCTION_ENV = {
  /** `spec.kind`: `script` or `query`. */
  kind: "JR2_FUNCTION_KIND",
  /** `spec.orchestratorKey`: the one key that the pod answers. */
  orchestratorKey: "JR2_ORCHESTRATOR_KEY",
  /** `spec.value`: what the pod gives first. */
  value: "JR2_FUNCTION_VALUE",
} as const;
/** The bytes of the value on the wire: 256 random bits as 64 lowercase hex digits. */
export const FUNCTION_VALUE_BYTES = 64;
export const FUNCTION_VALUE_PATTERN = /^[0-9a-f]{64}$/;
/** How long the Orchestrator waits for the value after the handshake. */
export const VALUE_TIMEOUT_MS = 10_000;

// --- The bounds ------------------------------------------------------------------------------------
//
// ADR-0090 gives the first group. The second group is of this file: the ADR asks for a bound and gives no number.

/** The most bytes of the value that a function returns, as JSON. Above it the outcome is `invalid`. */
export const MAX_VALUE_BYTES = 1 << 20;
/** How many calls of one Query are in flight at one time. */
export const MAX_CALLS_AT_ONCE = 8;
/** How many calls one Query makes, when its `maxCalls` does not raise it. */
export const DEFAULT_MAX_CALLS = 1000;
/** The bound of the body of one call of a Query, when its definition states no `maxBody`. */
export const DEFAULT_QUERY_BODY_BYTES = 4 << 20;
/** The most that a definition in `uses` can raise that bound to. */
export const MAX_QUERY_BODY_BYTES = 16 << 20;
/** The most bytes in flight of one function: the outputs of a Script's programs, or the bodies of a Query's calls. It is
 * also the bound of the answers in one pod, across its functions (pod-bytes.ts). */
export const MAX_IN_FLIGHT_BYTES = 32 << 20;
/** How many functions one script pod runs at one time: the most Scripts with no `pin` of one Workspace. The operator gives the
 * pod the memory for this many (function.go), so the two numbers are one choice (ADR-0060). */
export const MAX_SCRIPTS_AT_ONCE = 4;
/** How many times jr2 runs a Query, or an idempotent Script, in all. */
export const MAX_FUNCTION_RUNS = 3;

/** The most bytes of a head. The head of the request of a program holds its argv and its env. */
export const MAX_HEAD_BYTES = 1 << 20;
/** The most bytes of the head of each other frame that a pod sends. Its longest text is a line of the feed, a message or a
 * path, and JSON writes a character in at most 6 bytes. */
export const MAX_SMALL_HEAD_BYTES = 32 << 10;
/** The bytes of JSON that the Orchestrator reads of one function in one second: each head, and the input of each call of a
 * Query. A pod that sends more is read later, and its function does not end. 1 MiB of short values costs the main thread
 * about 40 ms. */
export const MAX_JSON_BYTES_PER_SECOND = 2 << 20;
/** The most bytes of the input of a function, and of the input of one call, as JSON. */
export const MAX_INPUT_BYTES = 1 << 20;
/** The most bytes of the tree of an Assembly, without `images/` and `jr2.config.ts`. `jr2 up` refuses a larger one. */
export const MAX_ASSEMBLY_TREE_BYTES = 32 << 20;
/** The most bytes of one `tree` frame. */
export const MAX_TREE_CHUNK_BYTES = 1 << 20;
/** The most bytes of the body of an `answer`: what the Orchestrator reads of an answer of an Effector (ADR-0067). */
export const MAX_ANSWER_BYTES = 64 << 20;
/** The depth and the count of the values in one plain tree. */
export const MAX_TREE_DEPTH = 64;
export const MAX_TREE_VALUES = 200_000;
/** The most characters of one line of the feed. The pod cuts a longer one. */
export const MAX_FEED_LINE = 4096;
/** The lines of the feed that the Orchestrator takes of one function in one second. The honest pod drops the rest and
 * says how many it dropped in the next line. */
export const MAX_FEED_LINES_PER_SECOND = 100;
/** The frames that the Orchestrator takes of one function in one second. */
export const MAX_FRAMES_PER_SECOND = 1000;
/** The most characters of the message of a failure. The pod cuts a longer one. */
export const MAX_MESSAGE = 4096;

// --- Shared parts ----------------------------------------------------------------------------------

/** Which kind of function a pod runs: `spec.kind` of the Function object. */
export const FUNCTION_KINDS = ["script", "query"] as const;
export type FunctionKind = (typeof FUNCTION_KINDS)[number];

/** The id of a function: the id of its Effect, which the Orchestrator made (ADR-0067). */
const FunctionIdShape = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
/** The number of a request: 1 for the first one of a function, and 1 more for each later one. */
const RequestNumberShape = z.number().int().min(1).max(0x7fffffff);
const MessageShape = z.string().max(MAX_MESSAGE);

/**
 * One step from a Machine to a part of it. `actor`: a key of the `actors` of its setup, which is an Effect, a child
 * Machine or a Gate. `effect`: a key of `lends.effects` of a Machine that lends to a Chart (ADR-0070). `look`: the
 * `read` of a Gate's look. `source`: the `read` of a Pool's Source. `worker`: the worker Machine of a Pool.
 */
export const AddressStepShape = z.union([
  z.strictObject({ actor: z.string().min(1) }),
  z.strictObject({ effect: z.string().min(1) }),
  z.enum(["look", "source", "worker"]),
]);
export type AddressStep = z.infer<typeof AddressStepShape>;

/** The address of a function (ADR-0090): the workflow file, relative to the root of the Assembly, and the path of the
 * slot from the Machine that it exports. */
export const FunctionAddressShape = z.strictObject({
  file: z
    .string()
    .max(4096)
    .regex(/^workflows\/[^\\\0]+$/)
    .refine((file) => file.split("/").every((part) => part !== "" && part !== "." && part !== "..")),
  path: z.array(AddressStepShape).min(1).max(64),
});
export type FunctionAddress = z.infer<typeof FunctionAddressShape>;

// --- Frames to the pod -----------------------------------------------------------------------------

/** The head of each frame that the Orchestrator sends. */
export const ToFunctionShape = z.discriminatedUnion("frame", [
  /** Start a function. The body is its input as JSON, with no bytes for an absent input. `cwd` is a Script's `$.cwd`. */
  z.strictObject({
    frame: z.literal("start"),
    function: FunctionIdShape,
    kind: z.enum(FUNCTION_KINDS),
    address: FunctionAddressShape,
    /** The Assembly that the run holds: the pod asks for its tree when it does not hold it. */
    assembly: z.string().regex(/^[0-9a-f]{12}$/),
    cwd: z.string().startsWith("/").optional(),
  }),
  /** Go on with a function that the pod holds. */
  z.strictObject({ frame: z.literal("attach"), function: FunctionIdShape }),
  /** The body is the next part of the tree: a ustar archive, as `PUT /assembly` takes one (assembly-tar.ts). */
  z.strictObject({ frame: z.literal("tree") }),
  z.strictObject({ frame: z.literal("tree-end") }),
  /**
   * The answer to a request. For a program or a file call, the head and the body are those of the Effector's routes for
   * a pinned Script, also when the program ran in the Sandbox. For a call of a Query, `answer` is `{ call: "effect" }`
   * and the body is the output of the Effect as JSON, as its Effector gave it: the pod reads the `output` schema of the
   * definition and decides if the call throws.
   */
  z.strictObject({
    frame: z.literal("answer"),
    request: RequestNumberShape,
    answer: z.union([ScriptAnswerShape, z.strictObject({ call: z.literal("effect") })]),
  }),
  /** The Orchestrator made no call for this request: `uses` has no such name, or the input schema refused the input. The
   * call throws in the function. */
  z.strictObject({ frame: z.literal("refused"), request: RequestNumberShape, reason: MessageShape }),
  /** The end of the function, for whatever reason. */
  z.strictObject({ frame: z.literal("end") }),
]);
export type ToFunction = z.infer<typeof ToFunctionShape>;

// --- Frames of the pod -----------------------------------------------------------------------------

/** A call of a Query: a name of `uses`. The body is the input as JSON, with no bytes for an absent input. */
export const EffectCallShape = z.strictObject({ call: z.literal("effect"), name: z.string().min(1).max(256) });

/** What a function asks for. A script pod asks for a program or a file call, and a query pod for a call. */
export const FunctionCallShape = z.discriminatedUnion("call", [...ScriptCallShape.options, EffectCallShape]);
export type FunctionCall = z.infer<typeof FunctionCallShape>;

/** The head of each frame that a pod sends. */
export const FromFunctionShape = z.discriminatedUnion("frame", [
  /** The pod does not hold the tree of the Assembly that `start` names. */
  z.strictObject({ frame: z.literal("want-tree") }),
  /** `false`: the script pod runs its most functions, and this one waits there. `true`: the wait is over, and it starts. */
  z.strictObject({ frame: z.literal("place"), has: z.boolean() }),
  /** The function runs. The first one starts the clock of the timeout. */
  z.strictObject({ frame: z.literal("started") }),
  /** The pod does not hold the function that `attach` names. */
  z.strictObject({ frame: z.literal("gone") }),
  /** The body is the stdin of a program, the content of a write, or the input of a call of a Query. */
  z.strictObject({ frame: z.literal("request"), request: RequestNumberShape, ask: FunctionCallShape }),
  /** The process of the function has this answer, or this refusal: the listener of the pod holds nothing of it any more. The
   * Orchestrator then has place in this pod for the next answer. */
  z.strictObject({ frame: z.literal("taken"), request: RequestNumberShape }),
  /** One line of `$.log` or `console.log`. It has no control character, and none that has no width or that turns the
   * direction of the text: a reader of the feed sees the text that it holds. */
  z.strictObject({
    frame: z.literal("feed"),
    text: z
      .string()
      .max(MAX_FEED_LINE)
      .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u),
  }),
  /** The one result. `returned`: the body is the value as JSON, and the Orchestrator checks it with the `output` schema.
   * `threw`: the function threw. `invalid`: its value has no JSON form or is above MAX_VALUE_BYTES. `no-function`: the
   * workflow file did not load in the pod, or the address leads to no function. Before `started` that is a defect, so the
   * Effect takes the `onError` of its state. After it, the run is lost. */
  z.discriminatedUnion("outcome", [
    z.strictObject({ frame: z.literal("result"), outcome: z.literal("returned") }),
    z.strictObject({
      frame: z.literal("result"),
      outcome: z.enum(["threw", "invalid", "no-function"]),
      message: MessageShape,
    }),
  ]),
]);
export type FromFunction = z.infer<typeof FromFunctionShape>;

/** The most bytes of the body of each frame that a pod sends. A frame that is not here has no body. */
export const FROM_FUNCTION_BODY = {
  /** A stdin or the content of a write. The input of a call of a Query has MAX_INPUT_BYTES. */
  request: MAX_PROGRAM_OUTPUT_BYTES,
  result: MAX_VALUE_BYTES,
} as const satisfies Partial<Record<FromFunction["frame"], number>>;

/** The most bytes of the body of each frame that the Orchestrator sends. A frame that is not here has no body. */
export const TO_FUNCTION_BODY = {
  start: MAX_INPUT_BYTES,
  tree: MAX_TREE_CHUNK_BYTES,
  answer: MAX_ANSWER_BYTES,
} as const satisfies Partial<Record<ToFunction["frame"], number>>;

// --- The bounds of a body ----------------------------------------------------------------------------

/** The bytes that a frame's body can have: from `min` to `max`. */
type BodyBound = { readonly min: number; readonly max: number };
const NO_BODY: BodyBound = { min: 0, max: 0 };
const upTo = (max: number): BodyBound => ({ min: 0, max });

/** The bound of the body of a frame that a pod sends. A request has a body only when its call has bytes to give. */
function fromFunctionBody(head: FromFunction): BodyBound {
  if (head.frame === "result") return head.outcome === "returned" ? upTo(FROM_FUNCTION_BODY.result) : NO_BODY;
  if (head.frame !== "request") return NO_BODY;
  switch (head.ask.call) {
    case "program":
      return head.ask.stdin === true ? upTo(FROM_FUNCTION_BODY.request) : NO_BODY;
    case "write":
      return upTo(FROM_FUNCTION_BODY.request);
    case "effect":
      return upTo(MAX_INPUT_BYTES);
    case "read":
    case "exists":
      return NO_BODY;
  }
}

/** The most bytes of the head of a frame that a pod sends. */
const fromFunctionHead = (head: FromFunction): number =>
  head.frame === "request" && head.ask.call === "program" ? MAX_HEAD_BYTES : MAX_SMALL_HEAD_BYTES;

/** The bound of the body of a frame that the Orchestrator sends. An answer whose head counts its bytes has exactly that
 * many. */
function toFunctionBody(head: ToFunction): BodyBound {
  if (head.frame === "start" || head.frame === "tree") return upTo(TO_FUNCTION_BODY[head.frame]);
  if (head.frame !== "answer") return NO_BODY;
  const { answer } = head;
  if (answer.call === "effect") return upTo(TO_FUNCTION_BODY.answer);
  const exactly = (bytes: number): BodyBound => ({ min: bytes, max: bytes });
  if (answer.call === "read") return exactly(answer.size);
  if (answer.call === "program" && answer.outcome !== "not-started") return exactly(answer.stdout + answer.stderr);
  return NO_BODY;
}

/** Why a head of this length is not one of the frame, or undefined. */
const headFault = (frame: string, bound: number, length: number): string | undefined =>
  length > bound ? `the head of a \`${frame}\` frame has ${length} bytes, and its bound is ${bound}` : undefined;

/** Why a body of this length is not one of the frame, or undefined. */
function bodyFault(frame: string, bound: BodyBound, length: number): string | undefined {
  if (length > bound.max) {
    return bound.max === 0
      ? `a \`${frame}\` frame of this form has no body, and this one has ${length} bytes`
      : `the body of a \`${frame}\` frame has ${length} bytes, and its bound is ${bound.max}`;
  }
  if (length < bound.min)
    return `the head of a \`${frame}\` frame counts ${bound.min} bytes, and its body has ${length}`;
  return undefined;
}

// --- The codec -----------------------------------------------------------------------------------------

/** One frame: its head and its body. */
export type Frame<H> = { readonly head: H; readonly body: Uint8Array };

/** The bytes of the two lengths in front of a frame. */
const PREFIX_BYTES = 8;
const NO_BYTES = new Uint8Array(0);

/** Is this the head of a frame that the Orchestrator sends? The two sides share no name of a frame. */
const isToFunction = (head: ToFunction | FromFunction): head is ToFunction =>
  Object.hasOwn(ORCHESTRATOR_FRAMES, head.frame);
const ORCHESTRATOR_FRAMES = {
  start: true,
  attach: true,
  tree: true,
  "tree-end": true,
  answer: true,
  refused: true,
  end: true,
} satisfies Record<ToFunction["frame"], true>;

/**
 * The bytes of one frame. It throws a `RangeError` for a frame that the other end refuses for its length: a head above
 * its bound, or a body that is not in the bound of its frame. So an end checks a text or a value of an author before
 * it makes a frame of it, and the author gets a message of that end. It does not run the shape: the types hold it.
 */
export function encodeFrame(head: ToFunction | FromFunction, body: Uint8Array = NO_BYTES): Uint8Array {
  const text = Buffer.from(JSON.stringify(head), "utf8");
  const long = headFault(head.frame, isToFunction(head) ? MAX_HEAD_BYTES : fromFunctionHead(head), text.length);
  if (long !== undefined) throw new RangeError(`${long} (ADR-0090)`);
  const fault = bodyFault(head.frame, isToFunction(head) ? toFunctionBody(head) : fromFunctionBody(head), body.length);
  if (fault !== undefined) throw new RangeError(`${fault} (ADR-0090)`);
  const bytes = Buffer.allocUnsafeSlow(PREFIX_BYTES + text.length + body.length);
  bytes.writeUInt32BE(text.length, 0);
  bytes.writeUInt32BE(body.length, 4);
  text.copy(bytes, PREFIX_BYTES);
  bytes.set(body, PREFIX_BYTES + text.length);
  return bytes;
}

/**
 * Why a reader refuses what it got. After it the connection is lost, and the function ends. `reason` is the word of
 * `jr2_function_refusals` (ADR-0087): `frame`, a frame past a bound, in a wrong form or a wrong order; `request`, a request
 * of the other kind of pod; `late`, a frame after the end of the function. `message` is for the log: it is one line, and it
 * holds at most a bounded part of what the other end wrote.
 */
export type FrameFault = { readonly reason: "frame" | "request" | "late"; readonly message: string };

/** What one `push` gives: the frames that are whole now, in order, and the fault that came after them, if one did. */
export type FramesRead<H> = { readonly frames: readonly Frame<H>[]; readonly fault?: FrameFault };

/** What reads the frames of one side, in parts of any size. `push` never throws. After a fault it reads nothing more: each
 * later `push` gives the same fault and no frame. It copies what it keeps, so the caller can use its bytes again. */
export type FrameReader<H> = { push(bytes: Uint8Array): FramesRead<H> };

/** The reader of the Orchestrator. */
export type FunctionFrameReader = FrameReader<FromFunction> & {
  /** The Orchestrator sent `end`: from now on, each byte is a frame after the end of the function (`late`). A caller that
   * ends the function while it goes through the frames of one `push` drops the rest of them. */
  end(): void;
};

/** What a connection opened with, for the reader of the Orchestrator. */
export type FunctionOpened = {
  /** `true` when the first frame was `attach`. The pod then sends again each request with no answer, so the numbers go up
   * and can leave some out. */
  readonly attach?: boolean;
  /** With `attach`: the last number of a request that the Orchestrator got from this function on an earlier connection. A
   * request after it leaves no number out. Absent: the Orchestrator does not know it (it started again). */
  readonly last?: number;
  /** The rates of the function, when it had a connection before this one. Default: new ones. */
  readonly rates?: FunctionRates;
};

/** For how many seconds of the rate a pod can send at one time. The bytes of an honest pod wait in the network while the
 * Orchestrator or the connection stands still, and then come together. */
export const RATE_BURST_SECONDS = 10;

/** A rate, as a store of what can still come: it fills at `perSecond`, up to `most`. It gives what is in the store after
 * `take` more went out of it, which can be less than nothing. */
function storeOf(perSecond: number, most: number, now: () => number): (take: number) => number {
  let left = most;
  let at = now();
  return (take) => {
    const time = now();
    left = Math.min(most, left + (Math.max(0, time - at) / 1000) * perSecond) - take;
    at = time;
    return left;
  };
}

/** True for each one that comes in the rate. */
function rateOf(perSecond: number, now: () => number): () => boolean {
  const store = storeOf(perSecond, perSecond * RATE_BURST_SECONDS, now);
  return () => store(0) >= 1 && store(1) >= 0;
}

/** What can still come of one function. */
export type FunctionRates = {
  /** One more frame, and one more line of the feed. Each gives `false` above the rate. */
  readonly frame: () => boolean;
  readonly feed: () => boolean;
  /** The Orchestrator reads this many bytes of JSON. */
  readonly json: (bytes: number) => void;
  /** For how many milliseconds the caller reads nothing of the function, because of the JSON that it read. */
  readonly wait: () => number;
};

/** The rates of one function. Give them to the reader of each of its connections, so that a new connection does not give
 * the pod a new store. `now` is the clock, in milliseconds. */
export function functionRates(now: () => number = () => performance.now()): FunctionRates {
  // The store holds one second: more of it at one time would hold the main thread for a long time.
  const json = storeOf(MAX_JSON_BYTES_PER_SECOND, MAX_JSON_BYTES_PER_SECOND, now);
  return {
    frame: rateOf(MAX_FRAMES_PER_SECOND, now),
    feed: rateOf(MAX_FEED_LINES_PER_SECOND, now),
    json: (bytes) => void json(bytes),
    wait: () => Math.ceil((Math.max(0, -json(0)) / MAX_JSON_BYTES_PER_SECOND) * 1000),
  };
}

/** The reader of the Orchestrator: it checks the lengths, the shape, the order and the rate of a pod's frames. The body of a
 * frame is bytes: the caller makes a plain tree of an author's value ({@link plainTreeOf}). The bounds on what is in flight
 * are the caller's too, because the reader does not see the answers. The caller waits `rates.wait()` before it reads more. */
export function functionFrames(kind: FunctionKind, opened: FunctionOpened = {}): FunctionFrameReader {
  const attach = opened.attach === true;
  const rates = opened.rates ?? functionRates();
  let phase: "first" | "tree" | "started" | "result" | "gone" = "first";
  let last = 0;
  /** The last `place` said that the function waits. */
  let waits = false;

  const frame = (message: string): FrameFault => ({ reason: "frame", message });
  const numbered = (request: number): FrameFault | undefined => {
    const known = attach ? opened.last : 0;
    const next = Math.max(last, known ?? 0) + 1;
    // An old number that the pod sends again, or, when no last number is known, each higher one.
    const again = attach && request > last && (known === undefined || request <= known);
    if (request !== next && !again) return frame(`request ${request} came after request ${last}, and not ${next}`);
    last = request;
    return undefined;
  };
  const order = (head: FromFunction, bodyLength: number, headLength: number): FrameFault | undefined => {
    const long = headFault(head.frame, fromFunctionHead(head), headLength);
    if (long !== undefined) return frame(long);
    // The body of each other frame is no JSON, but for the one value of a `result`.
    rates.json(headLength + (head.frame === "request" && head.ask.call === "effect" ? bodyLength : 0));
    if (!rates.frame()) return frame(`more than ${MAX_FRAMES_PER_SECOND} frames in one second`);
    if (phase === "result" || phase === "gone") {
      return { reason: "late", message: `a \`${head.frame}\` frame came after the \`${phase}\` of the function` };
    }
    switch (head.frame) {
      case "want-tree":
        if (phase !== "first") return frame("the pod asked for the tree a second time, or after the function started");
        phase = "tree";
        return undefined;
      case "gone":
        if (!attach || phase !== "first")
          return frame("`gone` is the first frame after an `attach`, and this one is not");
        phase = "gone";
        return undefined;
      case "place":
        if (kind !== "script") return frame("a query pod said `place`, and it runs one function");
        if (phase === "started") return frame("a `place` came after `started`");
        if (head.has !== waits) return frame("a `place` said again what the function knows");
        waits = !head.has;
        return undefined;
      case "started":
        if (phase === "started") return frame("a second `started`");
        phase = "started";
        return undefined;
      case "feed":
        if (phase !== "started") return frame("a line of the feed came before `started`");
        return rates.feed()
          ? undefined
          : frame(`more than ${MAX_FEED_LINES_PER_SECOND} lines of the feed in one second`);
      case "request":
        if (phase !== "started") return frame("a request came before `started`");
        if ((head.ask.call === "effect") !== (kind === "query")) {
          return {
            reason: "request",
            message:
              kind === "script"
                ? "a script pod asked for a call of a Query"
                : "a query pod asked for a program or a file",
          };
        }
        return numbered(head.request);
      case "taken":
        return phase === "started" ? undefined : frame("a `taken` came before `started`");
      case "result":
        if (phase !== "started" && head.outcome !== "no-function") return frame("a result came before `started`");
        phase = "result";
        return undefined;
    }
  };
  return readerOf<FromFunction>(FromFunctionShape, fromFunctionBody, order);
}

/** The reader of the pod. It trusts the Orchestrator, whose key was proven, so it checks the lengths, the shape, the first
 * frame, the size of the tree, and that nothing comes after `end`. */
export function orchestratorFrames(): FrameReader<ToFunction> {
  let phase: "first" | "open" | "tree-end" | "end" = "first";
  let tree = 0;
  const frame = (message: string): FrameFault => ({ reason: "frame", message });
  return readerOf<ToFunction>(ToFunctionShape, toFunctionBody, (head, length) => {
    if (phase === "end") return { reason: "late", message: `a \`${head.frame}\` frame came after \`end\`` };
    if ((phase === "first") !== (head.frame === "start" || head.frame === "attach")) {
      return frame(`\`start\` or \`attach\` is the first frame and no other one, and a \`${head.frame}\` frame came`);
    }
    if (phase === "first") phase = "open";
    if (head.frame === "tree" || head.frame === "tree-end") {
      if (phase === "tree-end") return frame(`a \`${head.frame}\` frame came after \`tree-end\``);
      tree += length;
      if (tree > MAX_ASSEMBLY_TREE_BYTES) return frame(`the tree has more than ${MAX_ASSEMBLY_TREE_BYTES} bytes`);
    }
    if (head.frame === "tree-end") phase = "tree-end";
    if (head.frame === "end") phase = "end";
    return undefined;
  });
}

/** Give the memory of these bytes back now: nobody reads them again. The pod of a function calls it for each copy of an
 * answer. The garbage collector would free them later, and the memory of the pod is too small for that (ADR-0060). It does
 * nothing for a part of a larger buffer. */
export function freeBytes(bytes: Uint8Array): void {
  // The `lib` of a tsconfig of this repository is older than `transfer`, which Node has.
  const buffer = bytes.buffer as ArrayBuffer & { transfer(length: number): ArrayBuffer };
  if (buffer.byteLength === bytes.byteLength && bytes.byteLength > 0) buffer.transfer(0);
}

/** The most bytes that a reader takes at one time for a part that it does not have yet. */
const FIRST_ROOM = 64 << 10;

/** Bytes that come in parts, up to a number that is known. It takes room as the bytes come, so a length that the other end
 * only claims costs nothing, and a part of one byte costs one byte. */
class Part {
  readonly #need: number;
  #room: Buffer;
  #have = 0;
  constructor(need: number) {
    this.#need = need;
    this.#room = Buffer.allocUnsafeSlow(Math.min(need, FIRST_ROOM));
  }
  /** Take what this part needs of `bytes` from `at`. It gives how many bytes it took. */
  take(bytes: Uint8Array, at: number): number {
    const count = Math.min(this.#need - this.#have, bytes.length - at);
    if (this.#have + count > this.#room.length) {
      const room = Buffer.allocUnsafeSlow(Math.min(this.#need, Math.max(this.#have + count, this.#room.length * 2)));
      this.#room.copy(room, 0, 0, this.#have);
      freeBytes(this.#room);
      this.#room = room;
    }
    this.#room.set(bytes.subarray(at, at + count), this.#have);
    this.#have += count;
    return count;
  }
  /** The bytes, when each one is here. */
  whole(): Buffer | undefined {
    return this.#have === this.#need ? this.#room : undefined;
  }
}

/** The part of the reader that is the same for the two sides. `order` judges a head whose shape and whose length of the body
 * are good, before the body is read. */
function readerOf<H extends { readonly frame: string }>(
  shape: z.ZodType<H>,
  boundOf: (head: H) => BodyBound,
  order: (head: H, bodyLength: number, headLength: number) => FrameFault | undefined,
): FrameReader<H> & { end(): void } {
  let prefix = new Part(PREFIX_BYTES);
  let part: Part = prefix;
  let bodyLength = 0;
  let head: H | undefined;
  let fault: FrameFault | undefined;
  let ended = false;

  /** The part is whole: go to the next one. It gives the frame that the part ended. */
  const next = (bytes: Buffer): Frame<H> | FrameFault | undefined => {
    if (part === prefix) {
      const headLength = bytes.readUInt32BE(0);
      bodyLength = bytes.readUInt32BE(4);
      if (headLength === 0) return { reason: "frame", message: "a frame has a head of no bytes" };
      if (headLength > MAX_HEAD_BYTES) {
        return { reason: "frame", message: `a head has ${headLength} bytes, and its bound is ${MAX_HEAD_BYTES}` };
      }
      part = new Part(headLength);
      return undefined;
    }
    if (head === undefined) {
      const read = headOf(shape, bytes);
      if ("fault" in read) return { reason: "frame", message: read.fault };
      const length = bodyFault(read.head.frame, boundOf(read.head), bodyLength);
      if (length !== undefined) return { reason: "frame", message: length };
      const wrong = order(read.head, bodyLength, bytes.length);
      if (wrong !== undefined) return wrong;
      head = read.head;
      part = new Part(bodyLength);
      return undefined;
    }
    const frame = { head, body: bytes };
    head = undefined;
    prefix = part = new Part(PREFIX_BYTES);
    return frame;
  };

  return {
    push(bytes) {
      const frames: Frame<H>[] = [];
      if (ended && bytes.length > 0) fault ??= { reason: "late", message: "bytes came after the end of the function" };
      for (let at = 0; fault === undefined; ) {
        const whole = part.whole();
        if (whole === undefined) {
          if (at === bytes.length) break;
          at += part.take(bytes, at);
          continue;
        }
        const got = next(whole);
        if (got === undefined) continue;
        if ("body" in got) frames.push(got);
        else fault = got;
      }
      if (fault === undefined) return { frames };
      // Nothing reads the parts that are here, so do not hold them.
      prefix = part = new Part(0);
      return { frames, fault };
    },
    end() {
      ended = true;
    },
  };
}

// --- The plain tree --------------------------------------------------------------------------------------

/** The most characters of a fault that can hold words of the other end. */
const MAX_FAULT = 300;

/** A text that can hold words of the other end, as one bounded line with no control character. */
const oneLine = (text: string): string => text.slice(0, MAX_FAULT).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?");

/** The head in these bytes, or why there is none. */
function headOf<H>(shape: z.ZodType<H>, bytes: Uint8Array): { head: H } | { fault: string } {
  const tree = plainTreeOf(bytes);
  if ("reason" in tree) return { fault: `a head is no plain tree: ${tree.reason}` };
  const read = shape.safeParse(tree.value);
  if (read.success) return { head: read.data };
  const said = read.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
  return { fault: `no shape takes a head: ${oneLine(said.join("; "))}` };
}

/** The keys that a plain tree does not have: a program that copies them can change a prototype. */
const TRAPS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * The plain tree in the JSON of an author's value, or the reason that there is none. It never throws. A plain tree has
 * objects, arrays, strings, finite numbers, booleans and null: at most MAX_TREE_DEPTH objects and arrays in one another, at
 * most MAX_TREE_VALUES values, and no key `__proto__`, `constructor` or `prototype`. The bytes are UTF-8 with no byte
 * order mark. Of two equal keys in one object the last one counts, as in each JSON parser of JavaScript.
 *
 * The caller bounds the length first: the reader of the frames does it for a frame. No bytes are no value, so a caller that
 * takes an absent input asks for the length before it calls this.
 */
export function plainTreeOf(json: Uint8Array): Parsed {
  let text: string;
  try {
    // `ignoreBOM: true` keeps a byte order mark in the text, and the parse refuses it.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(json);
  } catch {
    return { reason: "the bytes are not UTF-8" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The message of the parser has a part of the text, so it is not repeated.
    return { reason: "the text is not JSON" };
  }
  const reason = notPlainTree(value);
  return reason === undefined ? { value } : { reason };
}

/** Why a value that `JSON.parse` gave, or a schema, is no plain tree. It uses no recursion, so no depth can fill the stack. */
export function notPlainTree(root: unknown): string | undefined {
  let values = 1;
  const open: { value: unknown; depth: number }[] = [{ value: root, depth: 1 }];
  for (let top = open.pop(); top !== undefined; top = open.pop()) {
    const { value, depth } = top;
    if (typeof value === "number" && !Number.isFinite(value)) return "a number is not finite";
    if (typeof value !== "object" || value === null) continue;
    if (depth > MAX_TREE_DEPTH) return `the value is more than ${MAX_TREE_DEPTH} deep`;
    if (!Array.isArray(value)) {
      const trap = Object.keys(value).find((key) => TRAPS.has(key));
      if (trap !== undefined) return `the value has the key ${trap}`;
    }
    const inside: unknown[] = Array.isArray(value) ? value : Object.values(value);
    values += inside.length;
    if (values > MAX_TREE_VALUES) return `the value has more than ${MAX_TREE_VALUES} values`;
    for (const item of inside) open.push({ value: item, depth: depth + 1 });
  }
  return undefined;
}
