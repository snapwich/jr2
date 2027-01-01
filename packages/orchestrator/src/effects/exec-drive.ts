// How an Effect drives the exec of a Harness (ADR-0067): a start that goes out at most one time, a read that is asked
// again, and a kill that is sent until the Harness keeps it. A `command` in the Sandbox, a `worktree()` and each program
// of a Script with no `pin` use it. exec-port.ts has the port and its faults.

import {
  ExecBusy,
  ExecDefect,
  ExecMalformed,
  ExecNotSent,
  ExecRefused,
  type ExecCallAnswer,
  type ExecPort,
} from "../turns/exec-port.ts";
import type { Waits } from "./effect-waits.ts";

/** How long a re-asked request waits, at most, after a transport failure. */
const RETRY_MAX_MS = 10_000;

/**
 * Send the start ONCE where it may have reached the Harness. The Harness runs one id once only
 * inside one process: a start that reached a Harness which then restarted, sent again, would run
 * the command a second time in the new one. So a start is sent again only when it certainly never
 * left (`ExecNotSent`: the connection was refused, the name did not resolve). Any other failure is
 * `uncertain`, and the caller reads by id: found, it follows; unknown, it settles `unknown`.
 * An error that the client of jr2 threw before it dialed is no such failure (`ExecDefect`): nothing left, and nothing
 * mends it. It is a defect, so it rejects, and the state takes `onError` (ADR-0067).
 *
 * `busy`: for a call of an exec. A Harness that runs too many programs of the Effect now, or that has no room for the
 * output of one more (`ExecBusy`), started nothing and is asked again. `waits` hears why, and then that it waits no more.
 */
export async function startOnce(
  start: () => Promise<void>,
  signal: AbortSignal,
  { busy = false, waits }: { busy?: boolean; waits?: Waits } = {},
): Promise<"sent" | "uncertain"> {
  for (let wait = 250; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
    try {
      await start();
      waits?.(undefined);
      return "sent";
    } catch (err) {
      if (signal.aborted) throw err;
      // `ExecBusy` is an `ExecRefused`, so it is read first.
      const again = err instanceof ExecNotSent || (busy && err instanceof ExecBusy);
      waits?.(err instanceof ExecBusy && again ? err.message : undefined);
      if (!again && (err instanceof ExecRefused || err instanceof ExecDefect)) throw err;
      if (!again) return "uncertain";
      await new Promise((resolve) => setTimeout(resolve, wait / 2 + Math.random() * (wait / 2)));
      if (signal.aborted) throw err;
    }
  }
}

/** Follow a program to its end: its stream to the feed, then its answer. No `mark`: nothing of the stream goes to the
 * feed (a command with `tail: 0`, ADR-0067), so nobody asks for it. `never-known`:
 * the Harness did not know it at the first read. `lost`: it knew it, and then it did not. `most`: the most bytes of the
 * output that the call permits. An answer that is not one of the call has the state `unknown`. */
export async function followCall(
  port: Pick<ExecPort, "streamCall" | "readCall">,
  id: string,
  call: number,
  from: number | undefined,
  most: number,
  signal: AbortSignal,
  mark: ((marker: { stage: "output"; text: string; dropped?: number }) => void) | undefined,
): Promise<ExecCallAnswer | "never-known" | "lost"> {
  try {
    return await followed(port, id, call, from, most, signal, mark);
  } catch (err) {
    if (!(err instanceof ExecMalformed)) throw err;
    return { head: { state: "unknown", reason: err.message }, bytes: new Uint8Array(0) };
  }
}

async function followed(
  ...[port, id, call, from, most, signal, mark]: Parameters<typeof followCall>
): ReturnType<typeof followCall> {
  let offset = from;
  let known = false;
  while (mark !== undefined) {
    const read = await retrying(() => port.streamCall(id, call, offset, signal), signal);
    if (signal.aborted || read === undefined) return known ? "lost" : "never-known";
    known = true;
    const { stream: text, dropped = 0 } = read;
    if (text !== "" || dropped > 0) mark({ stage: "output", text, ...(dropped > 0 ? { dropped } : {}) });
    offset = read.next;
    if (read.ended) break;
  }
  for (;;) {
    const answer = await retrying(() => port.readCall(id, call, most, signal), signal);
    if (signal.aborted || answer === undefined) return known ? "lost" : "never-known";
    known = true;
    if ((answer.head as { state?: unknown } | null)?.state !== "running") return answer;
  }
}

/**
 * Send the kill until the Harness keeps it. The start may still be on the wire, so the kill can
 * reach the Harness first — it keeps an unknown id as killed, and that start then runs nothing — or
 * be lost to a transport fault, so it is sent again with backoff. `withinMs` is the
 * timeout of the program: past it the Harness's own timer has ended the group. False when it never reached the Harness.
 */
export async function keptWithin(kill: () => Promise<void>, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  for (let wait = 250; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
    try {
      await kill();
      return true;
    } catch (err) {
      if (err instanceof ExecRefused || err instanceof ExecDefect || Date.now() + wait > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, wait / 2 + Math.random() * (wait / 2)).unref());
    }
  }
}

/** Ask again on a transport failure, with backoff, until it answers or the Effect stops. For a
 * read only: a read runs nothing. A start goes through `startOnce`. */
export async function retrying<T>(call: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let wait = 250; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
    try {
      return await call();
    } catch (err) {
      if (signal.aborted) throw err;
      if (err instanceof ExecRefused || err instanceof ExecDefect || err instanceof ExecMalformed) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait / 2 + Math.random() * (wait / 2)));
      if (signal.aborted) throw err;
    }
  }
}
