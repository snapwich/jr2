// The frames of a guest agent's connection, out of the chunks that the socket gives (ADR-0088): the listener reads
// the hello with it, and the spawner's client each later frame. `guest-frame.ts` judges the bytes; this holds them.
//
// What it holds is bounded at each point: the first bytes of a frame, and then one message, whose length is checked
// against the bound of its kind before there is a buffer for it. The reader can also turn a frame away by its kind
// and its call, before the rest of the frame is held (`admit`).

import type { FromGuest, ToGuest } from "./guestpb/jr2/guest/v1/guest_pb.js";
import { LENGTH_BYTES, Refusal, START_BYTES, type Reader, type Start } from "./guest-frame.ts";

/** Why a frame is not taken: a refusal of the guest protocol, or the reader's own words. */
export type Wrong = Refusal | string;

/** One whole frame, and the bytes of the chunk that come after it. The message is in a buffer of its own. */
export type Input = { start: Start; message: Buffer; rest: Buffer };

export class FrameInput {
  readonly #reader: Reader<ToGuest> | Reader<FromGuest>;
  readonly #admit: (start: Start) => string | undefined;
  /** The length and the start of the frame that comes now, and how many of its bytes are there. */
  readonly #head = Buffer.alloc(LENGTH_BYTES + START_BYTES);
  #headed = 0;
  /** The length of the message, once its 4 bytes are there. */
  #length: number | undefined;
  /** The message, once its start is good, and how many of its bytes are there. */
  #message: { start: Start; bytes: Buffer; got: number } | undefined;

  /** `admit` says why a frame with this start is not taken, or undefined. */
  constructor(reader: Reader<ToGuest> | Reader<FromGuest>, admit: (start: Start) => string | undefined) {
    this.#reader = reader;
    this.#admit = admit;
  }

  /** Takes bytes of `chunk` up to the end of one frame. Undefined: it took the whole chunk, and the frame is not
   * whole. After a `wrong`, the reader closes the connection and gives no more bytes. */
  next(chunk: Buffer): Input | { wrong: Wrong } | undefined {
    let rest = chunk;
    if (this.#message === undefined) {
      if (this.#length === undefined) {
        rest = this.#fill(LENGTH_BYTES, rest);
        if (this.#headed < LENGTH_BYTES) return undefined;
        const length = this.#reader.length(this.#head.subarray(0, LENGTH_BYTES));
        if (length instanceof Refusal) return { wrong: length };
        this.#length = length;
      }
      const whole = LENGTH_BYTES + Math.min(START_BYTES, this.#length);
      rest = this.#fill(whole, rest);
      if (this.#headed < whole) return undefined;
      const first = this.#head.subarray(LENGTH_BYTES, whole);
      const start = this.#reader.start(this.#length, first);
      if (start instanceof Refusal) return { wrong: start };
      const why = this.#admit(start);
      if (why !== undefined) return { wrong: why };
      const bytes = Buffer.allocUnsafe(this.#length);
      this.#message = { start, bytes, got: first.copy(bytes) };
    }
    const m = this.#message;
    const n = rest.copy(m.bytes, m.got);
    m.got += n;
    if (m.got < m.bytes.length) return undefined;
    this.#message = undefined;
    this.#length = undefined;
    this.#headed = 0;
    return { start: m.start, message: m.bytes, rest: rest.subarray(n) };
  }

  /** The connection ended: the bytes of a frame that is not whole go. A caller can hold what leads to this object long
   * after that. */
  drop(): void {
    this.#message = undefined;
  }

  /** Copies bytes into the head until it has `size` of them, and gives the rest of `chunk`. */
  #fill(size: number, chunk: Buffer): Buffer {
    const n = chunk.copy(this.#head, this.#headed, 0, Math.max(0, Math.min(chunk.length, size - this.#headed)));
    this.#headed += n;
    return chunk.subarray(n);
  }
}
