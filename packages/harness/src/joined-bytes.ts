// Bytes that came in parts and wait for a reader (ADR-0088). The guest agent chooses the size of each part, down to 1
// byte, and a Buffer costs node about 100 bytes besides its data. So this joins the small parts: what it holds costs at
// most about two times its bytes, in whatever parts they came.

/** The size of the block that small parts are copied into. A part of this size or more is kept as it is. */
const BLOCK = 16 * 1024;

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
    if (part.length >= BLOCK) {
      this.#close();
      this.#pieces.push(part);
      return;
    }
    for (let rest = part; rest.length > 0; ) {
      this.#block ??= Buffer.allocUnsafeSlow(BLOCK);
      const n = rest.copy(this.#block, this.#used);
      this.#used += n;
      if (this.#used === BLOCK) this.#close();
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

  /** All the bytes, in one Buffer, and none wait. */
  takeAll(): Buffer {
    this.#close();
    const all = Buffer.concat(this.#pieces);
    this.clear();
    return all;
  }

  clear(): void {
    this.#pieces = [];
    this.#block = undefined;
    this.#used = 0;
    this.#size = 0;
  }

  /** Ends the block. One that is less than half used is copied, so that it does not hold the rest. */
  #close(): void {
    if (this.#block === undefined) return;
    const bytes = this.#block.subarray(0, this.#used);
    this.#pieces.push(this.#used * 2 < BLOCK ? Buffer.from(bytes) : bytes);
    this.#block = undefined;
    this.#used = 0;
  }
}
