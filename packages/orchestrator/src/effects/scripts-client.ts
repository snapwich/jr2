// The client of an Effector's routes for a pinned Script (ADR-0068, ADR-0090): the open of its Command pod, and each program
// and each file call in it. The routes, their shapes and their rules are in effector-wire.ts. A request goes over the mutual
// TLS of the Workspace's placement, as each request to that Effector, and to its one replica.
//
// A POST can be sent again: the Effector starts nothing for an id or for a number that it holds or that was deleted. So a
// POST whose answer was lost needs no read first. An Effector that started again holds no Script, and it says `unknown`.

import { HEAD_AND_BYTES, headAndBytes, readHeadAndBytes } from "@jr2/agent-protocol/head-and-bytes";
import {
  EffectorMalformed,
  EffectorNotSent,
  EffectorRefused,
  MAX_SCRIPT_HEAD_BYTES,
  RefusalShape,
  SCRIPTS_PATH,
  ScriptCallStateShape,
  ScriptStateShape,
  effectorFault,
  parseJson,
  provenTransport,
  streamPartOf,
  streamPath,
  transportOf,
  type EffectorTarget,
  type EffectorTransport,
  type ScriptCall,
  type ScriptCallState,
  type ScriptOpen,
  type ScriptState,
  type StreamPart,
} from "./effector-wire.ts";

/** The Effector started nothing and took no number, because the calls of the Script are at one of their bounds (429). The
 * same POST can start later. */
export class EffectorBusy extends Error {}

/** The state of a call, and the bytes of its answer. */
export type ScriptCallRead = { readonly state: ScriptCallState; readonly bytes: Uint8Array };

/** The routes of a pinned Script. `id` names one run of it. A rejection is a fault of effector-wire.ts, `EffectorBusy`, or an
 * error of the transport after which nobody knows if the Effector read the request. */
export interface ScriptsPort {
  /** Take the Command pod and check out the commit. A second one attaches. */
  open(id: string, req: ScriptOpen, signal: AbortSignal): Promise<ScriptState>;
  /** The state of the Script, after the long poll while it opens. `unknown`: the Effector does not hold it. */
  poll(id: string, signal: AbortSignal): Promise<ScriptState>;
  /** The Script ended: each program is killed, each call is forgotten, and a POST that comes after it starts nothing. */
  end(id: string, signal: AbortSignal): Promise<void>;
  startCall(id: string, n: number, call: ScriptCall, bytes: Uint8Array, signal: AbortSignal): Promise<ScriptCallRead>;
  /** The state of a call, after the long poll while it runs. */
  readCall(id: string, n: number, signal: AbortSignal): Promise<ScriptCallRead>;
  /** The part of a program's stream at a position, after the long poll. `offset` undefined: at the last position that a
   * reader gave. Undefined: the Effector does not hold the program. */
  stream(id: string, n: number, offset: number | undefined, signal: AbortSignal): Promise<StreamPart | undefined>;
  /** Forget a call, so that its answer holds none of the bytes that the calls can hold together. */
  forgetCall(id: string, n: number, signal: AbortSignal): Promise<void>;
}
export type ScriptsPortFactory = (target: EffectorTarget) => ScriptsPort;

/** The client of a target, over its mutual TLS. */
export const scriptsClientOf: ScriptsPortFactory = (target) => createScriptsClient(transportOf(target));

export function createScriptsClient(given: EffectorTransport): ScriptsPort {
  const transport = provenTransport(given);

  /** One request, and its answer of a status that the routes have for an answer. */
  const ask = async (
    method: "POST" | "GET" | "DELETE",
    route: string,
    signal: AbortSignal,
    make: () => { type: string; body: string | Uint8Array<ArrayBuffer> } = () => ({ type: JSON_TYPE, body: "" }),
  ): Promise<{ status: number; bytes: Uint8Array }> => {
    const [address] = await transport.replicas(signal);
    if (address === undefined) throw new EffectorNotSent("no Effector is serving");
    const what = `${method} ${route}`;
    const answer = await (async () => {
      const { type, body } = make();
      return transport.sendBytes(address, method, route, { "content-type": type }, body, signal);
    })().catch((err: unknown) => {
      throw effectorFault(err, address, what);
    });
    if (answer.status === 200 || answer.status === 202 || answer.status === 404) return answer;
    const refusal = RefusalShape.safeParse(parseJson(textOf(answer.bytes)));
    const why = refusal.success ? refusal.data.error : `status ${answer.status}`;
    if (answer.status === 429) throw new EffectorBusy(`the Effector started nothing for ${what}: ${why}`);
    if (answer.status === 503) throw new EffectorNotSent(`the Effector at ${address} is stopping`);
    if (answer.status === 400) throw new EffectorRefused(`the Effector refused ${what}: ${why}`);
    throw new Error(`the Effector answered ${what} with ${answer.status}: ${why}`);
  };
  const scriptState = ({ bytes }: { bytes: Uint8Array }): ScriptState => {
    const parsed = ScriptStateShape.safeParse(parseJson(textOf(bytes)));
    if (!parsed.success) throw new EffectorMalformed("the Effector's state of a Script is not the wire's shape");
    return parsed.data;
  };
  const callState = ({ bytes: body }: { bytes: Uint8Array }): ScriptCallRead => {
    const read = readHeadAndBytes(body, MAX_SCRIPT_HEAD_BYTES);
    const parsed = "fault" in read ? undefined : ScriptCallStateShape.safeParse(read.head);
    if ("fault" in read || parsed?.success !== true) {
      throw new EffectorMalformed("the Effector's state of a call is not the wire's shape");
    }
    return { state: parsed.data, bytes: read.bytes };
  };
  const script = (id: string): string => `${SCRIPTS_PATH}${encodeURIComponent(id)}`;
  const call = (id: string, n: number): string => `${script(id)}/calls/${n}`;

  return {
    open: async (id, req, signal) =>
      scriptState(await ask("POST", script(id), signal, () => ({ type: JSON_TYPE, body: JSON.stringify(req) }))),
    poll: async (id, signal) => scriptState(await ask("GET", script(id), signal)),
    end: async (id, signal) => void (await ask("DELETE", script(id), signal)),
    startCall: async (id, n, req, bytes, signal) =>
      callState(
        await ask("POST", call(id, n), signal, () => ({ type: HEAD_AND_BYTES, body: headAndBytes(req, [bytes]) })),
      ),
    readCall: async (id, n, signal) => callState(await ask("GET", call(id, n), signal)),
    stream: async (id, n, offset, signal) => {
      const answer = await ask("GET", streamPath(call(id, n), offset), signal);
      return answer.status === 404 ? undefined : streamPartOf(answer.bytes, offset);
    },
    forgetCall: async (id, n, signal) => void (await ask("DELETE", call(id, n), signal)),
  };
}

const JSON_TYPE = "application/json";
const textOf = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
