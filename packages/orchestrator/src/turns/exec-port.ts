// The port of the Harness's exec (ADR-0067): what a `command` Effect asks of a Workspace's Harness, and
// the two faults that tell the Effect if it can ask again. harness-client.ts is the port on the wire.

import type { ExecRequest, ExecRead } from "@jr2/agent-protocol/wire";
import type { HarnessPinned } from "./harness-transport.ts";

/** The Harness's exec, as the Effect drives it. `read` answers undefined for an exec the Harness
 * does not know (404): it restarted, and jr2 settles `unknown`. `start` rejects with `ExecNotSent`
 * only when the request certainly never reached the Harness — the one failure it is sent again on.
 */
export interface ExecPort {
  start(id: string, req: ExecRequest, signal: AbortSignal): Promise<void>;
  read(id: string, offset: number | undefined, signal: AbortSignal): Promise<ExecRead | undefined>;
  kill(id: string): Promise<void>;
  forget(id: string): Promise<void>;
}
/** An exec port for one Workspace's Harness: on its mutual TLS when `pinned` is given, otherwise
 * on the plain path (ADR-0058). */
export type ExecPortFactory = (endpoint: string, pinned?: HarnessPinned) => ExecPort;

/** The Harness refused the request itself (a 4xx other than 404): a jr2 defect, never retried. */
export class ExecRefused extends Error {}

/** The request certainly never reached the Harness (the connection was refused, the name did not
 * resolve): a start that failed so is safe to send again. Any other transport failure may have
 * reached it. */
export class ExecNotSent extends Error {}
