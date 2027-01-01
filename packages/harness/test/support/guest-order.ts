// The order rules of guest.proto a second time (ADR-0088), as `packages/custodian/internal/guestframe/frametest` holds
// them in Go: what a client must say of the frames of a guest agent. The random test compares the spawner's client with
// it. It is written apart from the client on purpose, and in the plainest way: it keeps every byte.

import { atHarness, decode, Refusal } from "../../src/guest/guest-frame.ts";
import { FromGuestSchema, type FromGuest } from "../../src/guest/guestpb/jr2/guest/v1/guest_pb.js";
import type { FromKind, Sent } from "./guest-wire.ts";

/** One open call, as the rules see it. */
export type State = {
  request: Sent;
  started: boolean;
  /** The bytes that a stream read may still send, and the bytes that a stream moved. */
  credit: number;
  total: number;
  /** The lengths of the chunks that have no answer. */
  chunks: number[];
  closed: boolean;
};

/** The one answer of each request that has one. */
export const ONE: Record<string, FromKind> = {
  read: "readResult",
  write: "done",
  stat: "statResult",
  lstat: "lstatResult",
  readdir: "readdirResult",
  unlink: "done",
  env: "envResult",
  mkdir: "done",
  rename: "done",
  remove: "removeResult",
  defaultAcl: "done",
  fillFile: "done",
};
const OPENS = new Set([...Object.keys(ONE), "spawn", "streamRead", "streamWrite"]);

export class Order {
  readonly calls = new Map<number, State>();
  /** The good frames that came, by the name of their field. */
  readonly taken: string[] = [];
  #bytes = Buffer.alloc(0);
  #broken = false;

  get broken(): boolean {
    return this.#broken;
  }

  /** A frame that the client sent. */
  sent(f: Sent): void {
    if (OPENS.has(f.kind)) {
      const credit = f.kind === "streamRead" ? (f.body.window as number) : 0;
      this.calls.set(f.call, { request: f, started: false, credit, total: 0, chunks: [], closed: false });
      return;
    }
    const c = this.calls.get(f.call);
    if (c === undefined) return;
    if (f.kind === "credit") c.credit += f.body.bytes as number;
    if (f.kind === "chunk") c.chunks.push((f.body.data as Uint8Array).length);
    if (f.kind === "close") c.closed = true;
  }

  /** Bytes of the guest agent. */
  got(bytes: Buffer): void {
    this.#bytes = Buffer.concat([this.#bytes, bytes]);
    while (!this.#broken && this.#bytes.length >= 4) {
      const length = atHarness.length(this.#bytes.subarray(0, 4));
      if (length instanceof Refusal) return this.#break();
      const message = this.#bytes.subarray(4, 4 + length);
      if (message.length < Math.min(16, length)) return;
      const start = atHarness.start(length, message.subarray(0, 16));
      if (start instanceof Refusal || start.kind === "hello") return this.#break();
      if (start.call !== 0 && !canGet(this.calls.get(start.call), start.kind)) return this.#break();
      if (message.length < length) return;
      this.#bytes = this.#bytes.subarray(4 + length);
      if (!this.#take(message)) this.#break();
    }
  }

  #break(): void {
    this.#broken = true;
  }

  #take(bytes: Buffer): boolean {
    const { message, refusal } = decode(FromGuestSchema, bytes);
    const kind = message?.frame.case;
    if (refusal !== undefined) {
      const dropped = kind === "memoryPeak" || (kind === "memoryKill" && refusal.within("memory_kill.guard.top"));
      if (refusal.class !== "value" || !dropped) return false;
    }
    if (kind === undefined) return false;
    if (message!.call !== 0) {
      const last = answer(this.calls.get(message!.call)!, message!.frame);
      if (last === undefined) return false;
      if (last) this.calls.delete(message!.call);
    }
    this.taken.push(kind);
    return true;
  }
}

/** Whether the call can get a frame of this kind at some time: the client asks that before the frame is whole. */
function canGet(c: State | undefined, kind: string): boolean {
  if (c === undefined) return false;
  const several: Record<string, string> = {
    spawn: "started output exit",
    streamRead: "read_opened part read_end",
    streamWrite: "write_opened wrote write_end",
  };
  const kinds = several[c.request.kind] ?? ONE[c.request.kind]!.replace(/[A-Z]/g, (l) => `_${l.toLowerCase()}`);
  return kind === "error" || kinds.split(" ").includes(kind);
}

/** Whether the frame is the last one of its call; undefined: it may not come now. */
function answer(c: State, frame: FromGuest["frame"]): boolean | undefined {
  const { kind, body } = c.request;
  const when = (ok: boolean, last: boolean) => (ok ? last : undefined);
  const first = () => {
    const was = c.started;
    c.started = true;
    return !was;
  };
  if (frame.case === "error") {
    // ETOOLARGE says that a file passed a `max`, so a request with no `max` has no such answer.
    const large = frame.value.code === "ETOOLARGE";
    return when(!large || ["read", "readdir", "streamRead"].includes(kind), true);
  }
  if (kind === "spawn") {
    if (frame.case === "started") return when(first(), false);
    if (frame.case === "output") return when(c.started, false);
    return when(frame.case === "exit" && c.started, true);
  }
  if (kind === "streamRead") {
    if (frame.case === "readOpened") return when(first() && frame.value.size <= (body.max as bigint), false);
    if (frame.case === "part") {
      const n = frame.value.data.length;
      const ok = c.started && n <= c.credit && BigInt(c.total + n) <= (body.max as bigint);
      c.credit -= n;
      c.total += n;
      return when(ok, false);
    }
    return when(frame.case === "readEnd" && c.started && frame.value.total === BigInt(c.total), true);
  }
  if (kind === "streamWrite") {
    if (frame.case === "writeOpened") return when(first(), false);
    if (frame.case === "wrote") {
      const n = c.chunks.shift();
      c.total += n ?? 0;
      return when(c.started && n !== undefined && frame.value.total === BigInt(c.total), false);
    }
    const end = frame.case === "writeEnd" && frame.value.total === BigInt(c.total);
    return when(end && c.started && c.closed && c.chunks.length === 0, true);
  }
  if (frame.case !== ONE[kind]) return undefined;
  if (frame.case === "readResult") return when(BigInt(frame.value.data.length) <= (body.max as bigint), true);
  if (frame.case === "readdirResult") return when(frame.value.names.length <= (body.max as number), true);
  // 3 is a link.
  if (frame.case === "lstatResult") return when((frame.value.kind === 3) === (frame.value.target !== ""), true);
  return true;
}
