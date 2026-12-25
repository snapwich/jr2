// The form of a `PUT /handoffs/<id>` body (ADR-0080), as the child checks it while it lands the
// files: `HandoffLandFrame`s (wire.ts), each part's bytes in `data` frames, then `{ end: true }`.
// The parser of the Harness's land through the guest agent (`handoff-guest.ts`). It holds no part:
// it gives each part's bytes to its sink as they come.
//
// The checks: a header is one JSON line of a bounded length; the bundle comes first and once; each
// Git LFS object by its oid comes once and has at least one byte; the data of a part sums to its
// size; the byte bound and the object bound of the Handoff hold. A body out of the form throws
// `LandFault`, and the land keeps nothing.

import { join } from "node:path";
import { HANDOFF_MAX_BYTES, HANDOFF_MAX_OBJECTS } from "../wire/wire.ts";

/** The folder of the landed Handoffs in a Sandbox: in `/work/.jr2/`, jr2's own folder of `/work`
 * (ADR-0075), beside the Repo Slots, because a cut's Effect id names no slot. */
export const HANDOFF_LAND_DIR = ".jr2/handoffs";

/** An Effect id that names a folder: what the Orchestrator gives (a UUID), and nothing that is a
 * path. */
export const LAND_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The folder of the landed files of the cut whose Effect id is `id`. It holds `bundle`, and
 * `lfs/<oid>` for each Git LFS object that came with it. */
export const landedFolder = (workRoot: string, id: string): string => join(workRoot, HANDOFF_LAND_DIR, id);

/** A body out of its form, or one that ended before its end frame. */
export class LandFault extends Error {}

/** Where the parser puts the parts: `open` the file of a part (`bundle`, or `lfs/<oid>`), its bytes,
 * and its end. Each returns when the bytes are taken, so a slow sink holds the parser. */
export type LandSink = {
  open(name: string, size: number): Promise<void>;
  write(bytes: Buffer): Promise<void>;
  close(): Promise<void>;
};

const OID = /^[0-9a-f]{64}$/;
const MAX_HEADER = 1024;

export class LandParser {
  readonly #sink: LandSink;
  readonly #maxBytes: number;
  readonly #maxObjects: number;
  #header: Buffer[] = [];
  #headerLen = 0;
  /** The bytes of the part that are still to come in data frames, and of the data frame now. */
  #partLeft = 0;
  #dataLeft = 0;
  #open = false;
  #parts = 0;
  #total = 0;
  #ended = false;
  readonly #oids = new Set<string>();

  constructor(sink: LandSink, bounds: { maxBytes?: number; maxObjects?: number } = {}) {
    this.#sink = sink;
    this.#maxBytes = bounds.maxBytes ?? HANDOFF_MAX_BYTES;
    this.#maxObjects = bounds.maxObjects ?? HANDOFF_MAX_OBJECTS;
  }

  /** Take one chunk of the body. Throws `LandFault` at the first fault of the form. */
  async feed(chunk: Buffer): Promise<void> {
    let rest = chunk;
    while (rest.length > 0) {
      if (this.#dataLeft > 0) {
        const take = rest.subarray(0, Math.min(this.#dataLeft, rest.length));
        await this.#sink.write(take);
        this.#dataLeft -= take.length;
        this.#partLeft -= take.length;
        rest = rest.subarray(take.length);
        continue;
      }
      const nl = rest.indexOf(0x0a);
      const piece = nl < 0 ? rest : rest.subarray(0, nl);
      this.#headerLen += piece.length;
      if (this.#headerLen > MAX_HEADER) throw new LandFault("a header of the body is longer than its form");
      this.#header.push(piece);
      if (nl < 0) break;
      rest = rest.subarray(nl + 1);
      const text = Buffer.concat(this.#header).toString("utf8");
      this.#header = [];
      this.#headerLen = 0;
      await this.#onHeader(text);
    }
  }

  /** The body ended: it must have ended at its end frame. The last part is closed. */
  async end(): Promise<void> {
    if (!this.#ended || this.#headerLen > 0) throw new LandFault("the body ended before its end frame");
    await this.#closePart();
  }

  async #closePart(): Promise<void> {
    if (!this.#open) return;
    this.#open = false;
    await this.#sink.close();
  }

  async #onHeader(text: string): Promise<void> {
    let f: unknown;
    try {
      f = JSON.parse(text);
    } catch {
      throw new LandFault("a header of the body is not JSON");
    }
    const h = (typeof f === "object" && f !== null && !Array.isArray(f) ? f : {}) as Record<string, unknown>;
    const keys = Object.keys(h).sort().join(",");
    const size = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
    if (this.#ended) throw new LandFault("the body goes on after its end frame");
    if (keys === "data" && size(h.data) && h.data <= this.#partLeft) {
      this.#dataLeft = h.data;
      return;
    }
    if (keys === "data") throw new LandFault("a data frame of the body is out of its part");
    if (this.#partLeft > 0) throw new LandFault("a part of the body ended before its size");
    await this.#closePart();
    const fits = (n: number): void => {
      if (this.#total + n > this.#maxBytes) {
        throw new LandFault(`the Handoff's files pass the bound of ${this.#maxBytes} bytes`);
      }
      this.#total += n;
    };
    if (keys === "bundle" && size(h.bundle) && this.#parts === 0) {
      fits(h.bundle);
      this.#parts = 1;
      this.#partLeft = h.bundle;
      this.#open = true;
      return this.#sink.open("bundle", h.bundle);
    }
    if (keys === "lfs,size" && typeof h.lfs === "string" && OID.test(h.lfs) && size(h.size) && this.#parts > 0) {
      if (this.#oids.has(h.lfs)) throw new LandFault(`the Git LFS object ${h.lfs} came twice`);
      if (this.#oids.size >= this.#maxObjects) {
        throw new LandFault(`the Handoff's files hold more than ${this.#maxObjects} Git LFS objects`);
      }
      fits(h.size);
      this.#oids.add(h.lfs);
      this.#parts += 1;
      this.#partLeft = h.size;
      this.#open = true;
      return this.#sink.open(`lfs/${h.lfs}`, h.size);
    }
    if (keys === "end" && h.end === true && this.#parts > 0) {
      this.#ended = true;
      return;
    }
    throw new LandFault("a header of the body is out of its form");
  }
}
