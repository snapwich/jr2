// The Orchestrator's end of the connection to the pod of a function (ADR-0058, ADR-0090). function-wire.ts has its rules.
//
// It dials an IP address on FUNCTION_PORT with mutual TLS 1.3 and proves the key of that one pod. It does not trust the key
// of the pod: the pod gives the value of its object first, and this end sends nothing before it has it. After that, this
// file moves bytes and reads no frame.

import { timingSafeEqual } from "node:crypto";
import net, { isIP } from "node:net";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import { connected, dialUnproven, PINNED_CONNECT_MS } from "@jr2/agent-protocol/pinned-tls";
import type { FunctionPod } from "./function-pods.ts";
import {
  encodeFrame,
  FUNCTION_PORT,
  FUNCTION_VALUE_BYTES,
  VALUE_TIMEOUT_MS,
  type ToFunction,
} from "./function-wire.ts";

/** The pod gave no value or a wrong one, so it is not the pod of the object: it is lost (ADR-0058). Each other failure of a
 * dial is an error of the transport, and the caller can dial again. */
export class FunctionValueFault extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FunctionValueFault";
  }
}

export type FunctionDialOptions = {
  readonly signal: AbortSignal;
  /** Makes the TCP connection. For a test. Default: `net.createConnection`. */
  readonly connect?: (ip: string, port: number) => Duplex;
  /** Default VALUE_TIMEOUT_MS. For a test. */
  readonly valueTimeoutMs?: number;
};

/** One connection to a pod that gave its value. */
export interface FunctionConnection {
  /** The next bytes; `undefined` when the connection ended, for whatever reason; or `"woken"` after {@link wake}. */
  next(): Promise<Uint8Array | undefined | "woken">;
  /** End a `next` that waits now, or the next one. */
  wake(): void;
  /** Send bytes of frames. It resolves when they left this process, and rejects when the connection ended. */
  send(frames: Uint8Array): Promise<void>;
  /** Send `end`, and close when the pod closes, or after 2 seconds. `late` hears each byte that comes before that. `left`
   * resolves when `end` left, or cannot leave. `taken` says if the pod closed: it does that when it ended the function. */
  end(late: (bytes: Uint8Array) => void): { readonly left: Promise<void>; readonly taken: Promise<boolean> };
  /** Close now, and send nothing. */
  destroy(): void;
}

/** How long the end of a connection waits for the other side. */
const CLOSE_MS = 2_000;
/** After this time with no byte, the kernel asks the other side if it is there, so a node that went is found. */
const KEEPALIVE_MS = 15_000;

/** Dial the pod, prove the Orchestrator's key, and take the pod's value. */
export async function openFunction(pod: FunctionPod, opts: FunctionDialOptions): Promise<FunctionConnection> {
  const { signal } = opts;
  signal.throwIfAborted();
  // A name would be resolved, and the Orchestrator dials an address only (ADR-0058).
  if (isIP(pod.ip) === 0) throw new FunctionValueFault(`${JSON.stringify(pod.ip)} is no IP address`);
  const connect = opts.connect ?? ((host: string, port: number): Duplex => net.createConnection({ host, port }));
  const raw = await connected(connect(pod.ip, FUNCTION_PORT), pod.ip, FUNCTION_PORT, PINNED_CONNECT_MS, signal);
  if (raw instanceof net.Socket) raw.setKeepAlive(true, KEEPALIVE_MS).setNoDelay(true);
  const socket = await dialUnproven(raw, { own: pod.own, signal });
  const chunks = socket.iterator({ destroyOnReturn: false }) as AsyncIterator<Buffer>;
  const first = await valueOf(socket, chunks, pod.value, opts.valueTimeoutMs ?? VALUE_TIMEOUT_MS, signal);
  return connectionOf(socket, chunks, first);
}

/** Read exactly the value, within its time. It gives the bytes that came with it. */
async function valueOf(
  socket: TLSSocket,
  chunks: AsyncIterator<Buffer>,
  value: string,
  ms: number,
  signal: AbortSignal,
): Promise<Buffer> {
  let late = false;
  const stop = (): void => void socket.destroy();
  const timer = setTimeout(() => {
    late = true;
    stop();
  }, ms);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    let got = Buffer.alloc(0);
    while (got.length < FUNCTION_VALUE_BYTES) {
      const { done, value: chunk } = await chunks.next().catch(() => ({ done: true, value: undefined }) as const);
      signal.throwIfAborted();
      if (done || chunk === undefined) {
        throw new FunctionValueFault(
          late ? `the pod gave no value in ${ms} ms` : "the pod ended the connection before it gave its value",
        );
      }
      got = Buffer.concat([got, chunk]);
    }
    const expected = Buffer.from(value, "latin1");
    if (expected.length !== FUNCTION_VALUE_BYTES || !timingSafeEqual(got.subarray(0, FUNCTION_VALUE_BYTES), expected)) {
      throw new FunctionValueFault("the pod gave another value than that of its object");
    }
    return got.subarray(FUNCTION_VALUE_BYTES);
  } catch (err) {
    socket.destroy();
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

function connectionOf(socket: TLSSocket, chunks: AsyncIterator<Buffer>, first: Buffer): FunctionConnection {
  let rest: Buffer | undefined = first.length > 0 ? first : undefined;
  let woken = false;
  let waiting: ((got: "woken") => void) | undefined;
  /** The read that a `wake` left open: the next call takes its bytes. */
  let reading: Promise<Buffer | undefined> | undefined;
  const read = (): Promise<Buffer | undefined> =>
    (reading ??= chunks.next().then(
      ({ done, value }) => (done === true ? undefined : value),
      () => undefined,
    ));
  // The iterator hears an error while it reads. This listener is for one that comes at another time.
  socket.on("error", () => {});

  return {
    next() {
      if (woken) {
        woken = false;
        return Promise.resolve("woken");
      }
      if (rest !== undefined) {
        const bytes = rest;
        rest = undefined;
        return Promise.resolve(bytes);
      }
      return new Promise((resolve) => {
        waiting = resolve;
        void read().then((bytes) => {
          if (waiting !== resolve) return;
          waiting = undefined;
          reading = undefined;
          resolve(bytes);
        });
      });
    },
    wake() {
      if (waiting === undefined) woken = true;
      else {
        const resolve = waiting;
        waiting = undefined;
        resolve("woken");
      }
    },
    send: (frames) =>
      new Promise((resolve, reject) => {
        if (socket.destroyed || socket.writableEnded) return reject(new Error("the connection to the pod ended"));
        socket.write(frames, (err) => (err ? reject(err) : resolve()));
      }),
    end(late) {
      const timer = setTimeout(() => socket.destroy(), CLOSE_MS);
      const drain = async (): Promise<void> => {
        for (let bytes = await read(); bytes !== undefined; bytes = await read()) {
          reading = undefined;
          late(bytes);
        }
        clearTimeout(timer);
        socket.destroy();
      };
      const taken = new Promise<boolean>((resolve) => {
        const closed = (): void => resolve(socket.readableEnded);
        if (socket.closed) closed();
        else socket.once("close", closed);
      });
      const left = new Promise<void>((resolve) => {
        socket.once("close", () => resolve());
        if (socket.destroyed || socket.writableEnded) resolve();
        else socket.end(encodeFrame({ frame: "end" } satisfies ToFunction), () => resolve());
      });
      void drain();
      return { left, taken };
    },
    destroy: () => void socket.destroy(),
  };
}
