// What a function asks the Orchestrator for (ADR-0090): the program or the file call of a Script, or the call of a Query.
// Each one is one `request` frame, and its answer comes in any order. The Orchestrator ends a function that has too much
// in flight, so what is above a bound waits here: 8 at one time, and MAX_IN_FLIGHT_BYTES together. These bounds protect
// nothing: the Orchestrator holds the same ones, and it reads each request as hostile.

import {
  FunctionCallShape,
  MAX_CALLS_AT_ONCE,
  MAX_FRAMES_PER_SECOND,
  MAX_HEAD_BYTES,
  MAX_IN_FLIGHT_BYTES,
  encodeFrame,
  plainTreeOf,
  type FunctionCall,
  type ToFunction,
} from "../effects/function-wire.ts";

type AnswerHead = Extract<ToFunction, { frame: "answer" }>["answer"];
/** What the Orchestrator gives for a request: an answer with its bytes, or the reason that it made no call. */
export type Answered = { readonly answer: AnswerHead; readonly body: Uint8Array } | { readonly refused: string };

export type Asks = {
  /**
   * Ask, and wait for the answer. `most`: the most bytes that this request can have in flight. It throws an error of the
   * author for a request that the wire does not take, and then it asks for nothing.
   */
  ask(call: FunctionCall, body: Uint8Array, most: number): Promise<Answered>;
  /** The frame that answers a request came. */
  settle(request: number, answered: Answered): void;
};

/** The requests in one second. Each one is two frames of what the Orchestrator takes, the `request` and the `taken`, and the
 * feed has a part of the rest. */
const REQUESTS_PER_SECOND = MAX_FRAMES_PER_SECOND * 0.4;
/** The bytes of a head that are not the call. */
const HEAD_ROOM = 128;

export function asksOf(send: (frame: Uint8Array) => void): Asks {
  const waits = new Map<number, (answered: Answered) => void>();
  const queue: { most: number; go: () => void }[] = [];
  let last = 0;
  let running = 0;
  let inFlight = 0;
  /** When the request after the last one can go, if the rate were even. */
  let due = 0;

  // First come, first served: a large request that waits is not passed by the small ones after it.
  const next = (): void => {
    for (let head = queue[0]; head !== undefined; head = queue[0]) {
      if (running >= MAX_CALLS_AT_ONCE || inFlight + head.most > MAX_IN_FLIGHT_BYTES) return;
      queue.shift();
      running += 1;
      inFlight += head.most;
      head.go();
    }
  };

  return {
    async ask(call, body, most) {
      // Checked before the wait, so that no request which has a number can fail.
      const fault = faultOf(call);
      if (fault !== undefined) throw new Error(`${fault} (ADR-0090)`);

      const held = Math.min(most, MAX_IN_FLIGHT_BYTES);
      await new Promise<void>((go) => {
        queue.push({ most: held, go });
        next();
      });
      try {
        const now = performance.now();
        due = Math.max(due, now - 1000) + 1000 / REQUESTS_PER_SECOND;
        if (due > now) await new Promise((resolve) => setTimeout(resolve, due - now));
        const request = ++last;
        const answered = new Promise<Answered>((resolve) => waits.set(request, resolve));
        send(encodeFrame({ frame: "request", request, ask: call }, body));
        return await answered;
      } finally {
        running -= 1;
        inFlight -= held;
        next();
      }
    },
    settle(request, answered) {
      waits.get(request)?.(answered);
      waits.delete(request);
    },
  };
}

/** Why the Orchestrator would refuse this request as one that breaks the wire, or undefined. The caller checks the length
 * of the body, because its message names what the author wrote. */
function faultOf(call: FunctionCall): string | undefined {
  const read = FunctionCallShape.safeParse(call);
  if (!read.success) {
    const said = read.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
    return said.join("; ");
  }
  const json = Buffer.from(JSON.stringify(call), "utf8");
  if (json.length > MAX_HEAD_BYTES - HEAD_ROOM) {
    return (
      `it has ${json.length} bytes, and its bound is 1 MiB: give a long text to a program on its \`stdin\`, or write a ` +
      "file with $.write"
    );
  }
  const tree = plainTreeOf(json);
  return "reason" in tree ? tree.reason : undefined;
}

/** A text of at most `max` characters, with a mark where it is cut: its start, or its end. */
export function cutText(text: string, max: number, keep: "start" | "end" = "start"): string {
  if (text.length <= max) return text;
  return keep === "start" ? `${text.slice(0, max - 1)}…` : `…${text.slice(1 - max)}`;
}
