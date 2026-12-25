// The last characters of a text that came in parts (ADR-0088). The guest agent chooses the size of each part, down to 1
// character. So a part is not a string of its own for long, and a push costs the size of the part, not of the text.

/** An open piece is joined when it has this many characters, or this many parts. */
const PIECE = 16 * 1024;
const PARTS = 1024;

export class JoinedText {
  readonly #max: number;
  #pieces: string[] = [];
  /** The parts of the piece that is open, and their length. */
  #open: string[] = [];
  #opened = 0;
  /** How many characters came, and how many of the oldest are not held. */
  #end = 0;
  #gone = 0;

  /** Keeps the last `max` characters. */
  constructor(max: number) {
    this.#max = max;
  }

  /** How many characters came. */
  get end(): number {
    return this.#end;
  }

  /** The offset of the oldest character that is kept. */
  get start(): number {
    return Math.max(0, this.#end - this.#max);
  }

  push(part: string): void {
    if (part.length === 0) return;
    this.#open.push(part);
    this.#opened += part.length;
    this.#end += part.length;
    if (this.#opened >= PIECE || this.#open.length >= PARTS) {
      this.#pieces.push(this.#open.join(""));
      this.#open = [];
      this.#opened = 0;
    }
    while (this.#pieces.length > 0 && this.#gone + this.#pieces[0]!.length <= this.start) {
      this.#gone += this.#pieces.shift()!.length;
    }
  }

  /** The characters that are kept from `offset` on. */
  from(offset: number): string {
    const size = this.#end - Math.max(offset, this.start);
    if (size <= 0) return "";
    // From the end, so that a short text costs its own size.
    const last = [this.#open.join("")];
    let length = this.#opened;
    for (let i = this.#pieces.length - 1; length < size; i--) {
      last.push(this.#pieces[i]!);
      length += this.#pieces[i]!.length;
    }
    return last
      .reverse()
      .join("")
      .slice(length - size);
  }
}
