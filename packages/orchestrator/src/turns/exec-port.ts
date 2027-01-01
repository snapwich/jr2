// The port of the Harness's exec (ADR-0067): what a `command` Effect in the Sandbox and a `worktree()`
// ask of a Workspace's Harness, and the faults that tell the Effect if it can ask again.
// harness-client.ts is the port on the wire.

import type { ExecCall, ExecRequest, ExecRead, ExecStream } from "@jr2/agent-protocol/wire";
import type { HarnessPinned } from "./harness-transport.ts";

/** The answer of a call: its head, which is parsed JSON and not checked yet, and its bytes. */
export type ExecCallAnswer = { head: unknown; bytes: Uint8Array };

/** The Harness's exec, as the Effect drives it. `start`, `read`, `kill` and `forget` are of the cut of a
 * `worktree()`. The others are of the calls: a `command` has one, call 1. A read answers undefined for an exec the Harness
 * does not know (404): it restarted, and jr2 settles `unknown`. A start rejects with `ExecNotSent`
 * only when the request certainly never reached the Harness — the one failure it is sent again on — and with `ExecDefect`
 * when this side could not make the request.
 */
export interface ExecPort {
  start(id: string, req: ExecRequest, signal: AbortSignal): Promise<void>;
  /** The stream from `offset`, and how it ended. `tail`: that of its request. The read holds no more than an exec with
   * that tail can have, and an answer that is longer or of another shape is an `ExecMalformed`. */
  read(id: string, offset: number | undefined, tail: number, signal: AbortSignal): Promise<ExecRead | undefined>;
  kill(id: string): Promise<void>;
  forget(id: string): Promise<void>;
  startCall(id: string, call: number, req: ExecCall, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  /** The state of a call, once it ended, or after the long poll. `most`: the most bytes after its head that this call can
   * have. The read holds no more, and a longer answer is an `ExecMalformed`. */
  readCall(id: string, call: number, most: number, signal: AbortSignal): Promise<ExecCallAnswer | undefined>;
  /** What a program wrote from `offset` on. With none, from the end, for an Effect that attaches again. */
  streamCall(
    id: string,
    call: number,
    offset: number | undefined,
    signal: AbortSignal,
  ): Promise<ExecStream | undefined>;
  /** Forget one call, so that the Harness holds its answer no more. A program that still runs is killed first. */
  forgetCall(id: string, call: number): Promise<void>;
  /** The Effect ended: kill what runs, and forget each call. A start that arrives after it runs
   * nothing. */
  endCalls(id: string): Promise<void>;
}
/** An exec port for one Workspace's Harness: on its mutual TLS when `pinned` is given, otherwise
 * on the plain path (ADR-0058). */
export type ExecPortFactory = (endpoint: string, pinned?: HarnessPinned) => ExecPort;

/** The Harness refused the request itself (a 4xx other than 404): a jr2 defect, never retried. */
export class ExecRefused extends Error {}

/** The Harness started nothing, because `MAX_EXEC_PROGRAMS` programs of the Effect run now, or because the outputs that it
 * holds for all Effects leave no room for this one (429, ADR-0067). It left no mark, so the same call can start later. */
export class ExecBusy extends ExecRefused {}

/** The answer to a read is not the wire's shape, or it is longer than the exec or the call permits. The Harness is the word of
 * the Sandbox, so it is no defect of jr2, and no other read mends it: jr2 cannot tell how the call ended. */
export class ExecMalformed extends Error {}

/** The request certainly never reached the Harness (the connection was refused, the name did not
 * resolve): a start that failed so is safe to send again. Any other transport failure may have
 * reached it. */
export class ExecNotSent extends Error {}

/** The client of jr2 threw before it dialed, because a value that jr2 gave it is wrong. Nothing left, and no retry mends
 * it: it is a defect of jr2 or of the config, so the state takes `onError` (ADR-0067). */
export class ExecDefect extends Error {}
