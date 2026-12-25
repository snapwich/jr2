// The filter of the stdout of `claude` (ADR-0086), between the guest agent's bytes and the stream
// that the Agent SDK reads. The SDK reads the stream by lines and holds a line in several copies
// until its newline. A legal line can be large: `claude` prints each tool result as one `user` line
// that holds the result two times, so a Read of a PDF of 20 MB makes a line of about 54 MB. The
// Harness reads no tool result from the stream: `claude-turn.ts` reads the `system/init`,
// `assistant` and `result` messages, the calls of the hooks and the MCP calls, and the PostToolUse
// hook, whose input holds the result, reads only the call's id. So the filter keeps each string of
// JSON up to `MAX_KEPT_STRING`, and puts a short string in place of a longer one. The model never
// reads what the filter writes: `claude` makes each request from its own state.
//
// Workspace code in the Sandbox can write into the pipe (H-6), so the filter holds a bounded memory
// for any input: the bytes of one string up to `MAX_KEPT_STRING`, and a few numbers. A line after the
// filter above `MAX_CLAUDE_LINE`, or a line before the filter above `MAX_RAW_LINE`, is a fault.
//
// The scan is of bytes. `"` (0x22) and `\` (0x5c) are never a byte of a UTF-8 sequence of more than
// one byte, so a chunk can end at any byte: in a string, after a `\`, in a `\uXXXX`.

/**
 * The longest line of the stdout of `claude` that the Harness reads, after the filter, as
 * `mcp-stdio.ts` bounds a server's line. The largest line of 447,671 lines of Claude Code sessions
 * (2026-12-20), a tool result with an image, was 1.3 MB: 16 MiB is far above a legal line after the
 * filter, which keeps no string above `MAX_KEPT_STRING`.
 */
export const MAX_CLAUDE_LINE = 16 * 1024 * 1024;

/**
 * The longest string of JSON that the filter keeps, in bytes between its quotes. A longer string is a
 * tool result (a file, an image, a PDF as base64): no string that a model writes in one answer is
 * this long, because a model answer has at most some hundred thousand tokens.
 */
export const MAX_KEPT_STRING = 4 * 1024 * 1024;

/**
 * The longest line of the stdout of `claude` that the filter scans, before the filter. A legal line
 * holds one tool result two times. The largest is a Read of a PDF: `claude` reads no PDF above 20 MB,
 * which is about 27 MB as base64, so the line is about 54 MB. A string with no end stops here, and
 * the Turn fails. The filter's memory does not grow with such a string, but the Turn would wait for
 * a line that never ends.
 */
export const MAX_RAW_LINE = 128 * 1024 * 1024;

/** The text that is put in place of a string of `bytes` bytes that the filter did not keep. */
export function notKeptText(bytes: number): string {
  return `[jr2: a string of ${bytes} bytes is not kept]`;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;
const MiB = 1024 * 1024;

export type LineFilterOptions = {
  /** `MAX_KEPT_STRING` by default. */
  maxString?: number;
  /** `MAX_CLAUDE_LINE` by default. */
  maxLine?: number;
  /** `MAX_RAW_LINE` by default. */
  maxRawLine?: number;
};

/**
 * The filter of one stream. `write` takes each chunk and gives the bytes to pass on. After a fault,
 * `fault` is its text, and `write` gives no more bytes.
 */
export class ClaudeLineFilter {
  readonly #maxString: number;
  readonly #maxLine: number;
  readonly #maxRawLine: number;
  /** Why the stream is no longer read: a line above a bound. */
  fault: string | undefined;
  #inString = false;
  #escaped = false;
  /** The string is above the bound: its bytes are counted, not kept. */
  #dropping = false;
  /** The bytes of the string so far, between its quotes. */
  #stringBytes = 0;
  /** The kept bytes of the string: the first `#held` bytes of `#hold`. */
  #hold: Buffer = Buffer.alloc(0);
  #held = 0;
  /** The bytes of the line since its last newline, after the filter and before it. */
  #line = 0;
  #rawLine = 0;

  constructor(options: LineFilterOptions = {}) {
    this.#maxString = options.maxString ?? MAX_KEPT_STRING;
    this.#maxLine = options.maxLine ?? MAX_CLAUDE_LINE;
    this.#maxRawLine = options.maxRawLine ?? MAX_RAW_LINE;
  }

  /** The bytes of `chunk` to pass on: empty after a fault. */
  write(chunk: Buffer): Buffer {
    if (this.fault !== undefined) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    /** The start of the bytes of `chunk` that pass at once (outside a string), or of a string's bytes. */
    let from = 0;
    const emit = (bytes: Buffer): boolean => {
      if (bytes.length === 0) return true;
      this.#line += bytes.length;
      if (this.#line > this.#maxLine) {
        this.fault = `claude in the Sandbox wrote a line of more than ${this.#maxLine / MiB} MiB on its stdout, so the Turn fails (ADR-0086)`;
        return false;
      }
      parts.push(bytes);
      return true;
    };
    // The scan keeps its state in locals, for speed, and writes it back at the end.
    let inString = this.#inString;
    let escaped = this.#escaped;
    let raw = this.#rawLine;
    // After a fault the state no longer counts: nothing more is scanned.
    const failed = (): Buffer => Buffer.alloc(0);
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i]!;
      if (byte === NEWLINE) {
        // A raw newline always ends the line, also in a string: legal JSON has none in a string, and
        // the SDK ends the line here in any case.
        if (inString) {
          this.#take(chunk, from, i);
          if (!this.#closeString(emit, false)) return failed();
        } else if (!emit(chunk.subarray(from, i))) return failed();
        if (!emit(chunk.subarray(i, i + 1))) return failed();
        from = i + 1;
        this.#line = 0;
        raw = 0;
        inString = false;
        escaped = false;
        continue;
      }
      if (++raw > this.#maxRawLine) {
        this.fault = `claude in the Sandbox wrote a line of more than ${this.#maxRawLine / MiB} MiB on its stdout, before the strings above ${this.#maxString / MiB} MiB are left out, so the Turn fails (ADR-0086)`;
        return failed();
      }
      if (!inString) {
        if (byte === QUOTE) {
          // The opening quote passes; the string's bytes are held from the next byte.
          if (!emit(chunk.subarray(from, i + 1))) return failed();
          from = i + 1;
          inString = true;
        }
        continue;
      }
      if (escaped) escaped = false;
      else if (byte === BACKSLASH) escaped = true;
      else if (byte === QUOTE) {
        this.#take(chunk, from, i);
        if (!this.#closeString(emit, true)) return failed();
        from = i + 1;
        inString = false;
      }
    }
    this.#inString = inString;
    this.#escaped = escaped;
    this.#rawLine = raw;
    if (inString) this.#take(chunk, from, chunk.length);
    else if (!emit(chunk.subarray(from))) return Buffer.alloc(0);
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }

  /** Add the string's bytes `chunk[from, to)`: kept up to the bound, then only counted. */
  #take(chunk: Buffer, from: number, to: number): void {
    const n = to - from;
    if (n <= 0) return;
    this.#stringBytes += n;
    if (this.#dropping) return;
    if (this.#stringBytes > this.#maxString) {
      // The string is not kept: its held bytes go at once.
      this.#dropping = true;
      this.#hold = Buffer.alloc(0);
      this.#held = 0;
      return;
    }
    if (this.#held + n > this.#hold.length) {
      const grown = Buffer.allocUnsafe(
        Math.min(this.#maxString, Math.max(this.#held + n, this.#hold.length * 2, 4096)),
      );
      this.#hold.copy(grown, 0, 0, this.#held);
      this.#hold = grown;
    }
    chunk.copy(this.#hold, this.#held, from, to);
    this.#held += n;
  }

  /** The string ended: pass its bytes, or the text in their place, then its closing quote. */
  #closeString(emit: (bytes: Buffer) => boolean, quote: boolean): boolean {
    const body = this.#dropping
      ? Buffer.from(notKeptText(this.#stringBytes), "utf8")
      : Buffer.from(this.#hold.subarray(0, this.#held));
    this.#dropping = false;
    this.#stringBytes = 0;
    this.#held = 0;
    // A small buffer is used again; a large one goes, so an idle filter holds little.
    if (this.#hold.length > 64 * 1024) this.#hold = Buffer.alloc(0);
    if (!emit(body)) return false;
    return quote ? emit(Buffer.from([QUOTE])) : true;
  }
}
