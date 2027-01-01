// A HEAD AND BYTES: the body of a request or an answer of the calls of an exec (wire.ts, ADR-0090).
// 4 bytes, the length of the head as an unsigned big-endian number; the head, which is JSON; and raw
// bytes to the end. So the output of a program is never a part of a JSON text.

/** The content type of a head and bytes. */
export const HEAD_AND_BYTES = "application/octet-stream";

/** The body for `head` and `bytes`. */
export function headAndBytes(head: unknown, bytes: readonly Uint8Array[] = []): Uint8Array<ArrayBuffer> {
  const json = new TextEncoder().encode(JSON.stringify(head));
  const size = bytes.reduce((n, part) => n + part.length, 0);
  const body = new Uint8Array(4 + json.length + size);
  new DataView(body.buffer).setUint32(0, json.length);
  body.set(json, 4);
  let at = 4 + json.length;
  for (const part of bytes) {
    body.set(part, at);
    at += part.length;
  }
  return body;
}

/** The head and the bytes of a body, or the fault: the caller refuses the body with it. The head is
 * parsed JSON of any form, so the caller checks it. */
export function readHeadAndBytes(
  body: Uint8Array,
  maxHead: number,
): { head: unknown; bytes: Uint8Array } | { fault: string } {
  if (body.length < 4) return { fault: "the body has no head" };
  const size = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0);
  if (size > maxHead) return { fault: `the head is ${size} bytes, over the bound of ${maxHead}` };
  if (body.length < 4 + size) return { fault: "the body ends in its head" };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(4, 4 + size));
    return { head: JSON.parse(text) as unknown, bytes: body.subarray(4 + size) };
  } catch {
    return { fault: "the head is not JSON" };
  }
}

/** The bytes of a body, read to at most `max`. Undefined: the body is longer, and it was not read to its end. */
export async function readAtMost(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<Uint8Array | undefined> {
  const parts: Uint8Array[] = [];
  let size = 0;
  if (body !== null) {
    // A `break` cancels the stream.
    for await (const part of body) {
      size += part.length;
      if (size > max) return undefined;
      parts.push(part);
    }
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}
