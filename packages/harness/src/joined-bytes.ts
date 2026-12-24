// Bytes that came in parts and wait for a reader (ADR-0088). The guest agent chooses the size of each part, down to 1
// byte, and a Buffer costs node about 100 bytes besides its data. So this joins the small parts: what it holds costs at
// most about two times its bytes, in whatever parts they came.

/** The size of the block that small parts are copied into. A part of this size or more is a piece of its own. */
export const JOINED_BLOCK = 16 * 1024;

/** `bytes`, or a copy when they are less than half of the memory that they keep: a small Buffer is a part of node's
 * pool, and one that is held keeps the whole pool. */
function own(bytes: Buffer): Buffer {
  if (bytes.length * 2 >= bytes.buffer.byteLength) return bytes;
  const copy = Buffer.allocUnsafeSlow(bytes.length);
  bytes.copy(copy);
  return copy;
}

export class JoinedBytes {
  #pieces: Buffer[] = [];
  /** The block that the next small part goes into, and how much of it is used. */
  #block: Buffer | undefined;
  #used = 0;
  #size = 0;

  /** How many bytes wait. */
  get size(): number {
    return this.#size;
  }

  push(part: Buffer): void {
    this.#size += part.length;
    if (part.length >= JOINED_BLOCK) {
      this.#close();
      this.#pieces.push(own(part));
      return;
    }
    for (let rest = part; rest.length > 0; ) {
      this.#block ??= Buffer.allocUnsafeSlow(JOINED_BLOCK);
      const n = rest.copy(this.#block, this.#used);
      this.#used += n;
      if (this.#used === JOINED_BLOCK) this.#close();
      rest = rest.subarray(n);
    }
  }

  /** The oldest bytes, in a piece of any size, and they wait no more. Undefined: none wait. */
  take(): Buffer | undefined {
    if (this.#pieces.length === 0) this.#close();
    const piece = this.#pieces.shift();
    this.#size -= piece?.length ?? 0;
    return piece;
  }

  /** Drops the oldest bytes, a piece at a time, while at least `keep` bytes wait after them. Gives how many went. */
  dropTo(keep: number): number {
    let gone = 0;
    while (this.#pieces.length > 0 && this.#size - this.#pieces[0]!.length >= keep) gone += this.take()!.length;
    return gone;
  }

  /** All the bytes, in one Buffer, and none wait. */
  takeAll(): Buffer {
    this.#close();
    if (this.#pieces.length === 1) return this.take()!;
    // Not `Buffer.concat`: it takes a small Buffer from node's pool.
    const all = Buffer.allocUnsafeSlow(this.#size);
    let at = 0;
    for (const piece of this.#pieces) at += piece.copy(all, at);
    this.clear();
    return all;
  }

  clear(): void {
    this.#pieces = [];
    this.#block = undefined;
    this.#used = 0;
    this.#size = 0;
  }

  /** Ends the block. */
  #close(): void {
    if (this.#block === undefined) return;
    this.#pieces.push(own(this.#block.subarray(0, this.#used)));
    this.#block = undefined;
    this.#used = 0;
  }
}
