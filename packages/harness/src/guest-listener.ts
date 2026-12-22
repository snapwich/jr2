// The Harness's listener for the guest agent (ADR-0058, ADR-0084). The Sandbox admits no
// connection, so the guest agent dials the Harness here, and the Harness sends its calls on that
// connection: the spawner's frames (`spawner.ts`), unchanged.
//
// The wire is TLS 1.3. The Harness proves its Ed25519 key with a certificate that only carries it
// (`key-cert.ts`); the guest agent pins that key. The guest agent proves no key: its first line is
// `{"op":"hello","value":VALUE}`, where VALUE is the random value of its Workspace object, which
// says which pod the connection is from. The listener compares it in constant time.
//
// Everything that a connection sends is DATA OF THE SANDBOX. So:
//   - the TLS handshake and the hello together have 5 s, and the hello at most 256 bytes;
//   - at most 4 connections are in that stage at one time: a fifth is destroyed at once;
//   - a connection that fails in any way is destroyed, and is told nothing;
//   - nothing that it sends throws out of the listener, and the listener keeps no more than a
//     hello's bytes of a connection: after the hello, the reads are the spawner client's, which
//     checks each frame and bounds it.
// After the hello, two bounds keep a guest agent from filling the Harness's memory: a frame longer
// than `MAX_GUEST_FRAME` ends the connection (the spawner client reads `maxFrame`), and so does a
// queue of more than `MAX_GUEST_QUEUE` bytes that wait to be written to a guest agent that does not
// read. Then the open calls fail, as when a spawner ends, and the guest agent dials again.
// One connection is live at a time: a new good connection replaces the live one, whose socket is
// destroyed. Its open calls then fail, as when a spawner ends.

import { logLine } from "./log-line.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";
import type { ChannelSink, SpawnerChannel, SpawnerTransport } from "./spawner.ts";

/** The longest hello line that the listener reads, its newline included. */
export const MAX_HELLO = 256;
/** How long a connection has for the TLS handshake and the hello together. */
export const HELLO_MS = 5_000;
/** How many connections may be in the handshake or the hello at one time. */
export const MAX_PENDING = 4;
/** The longest frame that the Harness reads from a guest agent: 64 MiB. A longer one ends the
 * connection. A read of a file larger than about 48 MiB is such a frame (base64). */
export const MAX_GUEST_FRAME = 64 * 1024 * 1024;
/** The most bytes that may wait to be written to a guest agent: 64 MiB. More ends the connection. */
export const MAX_GUEST_QUEUE = 64 * 1024 * 1024;
/** The `max` of each `read` on a guest agent's connection: 48 MiB, whose base64 (64 MiB) and the
 * rest of its frame fit in `MAX_GUEST_FRAME`. A larger file is a clear error (`TOO_LARGE`), not a
 * frame that ends the connection. */
export const MAX_GUEST_READ = 48 * 1024 * 1024 - 64 * 1024;
/** How long a file op on a guest agent's connection waits for its answer: 60 s. Then it fails, and
 * the connection ends (`spawner.ts`). */
export const GUEST_FILE_OP_MS = 60_000;

/** A connection whose hello was good: its socket, paused, and the bytes that came after the hello. */
export type GuestConnection = {
  readonly socket: TLSSocket;
  readonly raw: Socket;
  readonly rest: Buffer;
};

export type GuestListenerOptions = {
  /** The Harness's key and the certificate that carries it (`makeKeyCert`). */
  keyPem: string;
  certPem: string;
  /** The value that the guest agent of this Sandbox gives in its hello. */
  value: string;
  host?: string;
  /** Default: 0, a port that the kernel gives. */
  port?: number;
  /** Where the listener says why it refused a connection, in words that hold none of its bytes. */
  log?: (line: string) => void;
  /** Seams for tests. */
  helloMs?: number;
  maxPending?: number;
};

/**
 * The listener. It does not hold the event loop open by itself; a channel that waits for a
 * connection holds it (`keepAlive`).
 */
export class GuestListener {
  readonly #server: Server;
  readonly #value: Buffer;
  readonly #log: (line: string) => void;
  readonly #helloMs: number;
  readonly #maxPending: number;
  readonly #context: ReturnType<typeof createSecureContext>;
  #pending = 0;
  #live: GuestConnection | undefined;
  #onGuest: ((conn: GuestConnection) => void) | undefined;
  /** Resolves when the listener has its address. */
  readonly listening: Promise<AddressInfo>;

  constructor(opts: GuestListenerOptions) {
    this.#value = digest(Buffer.from(opts.value, "utf8"));
    this.#log = opts.log ?? (() => {});
    this.#helloMs = opts.helloMs ?? HELLO_MS;
    this.#maxPending = opts.maxPending ?? MAX_PENDING;
    this.#context = createSecureContext({
      key: opts.keyPem,
      cert: opts.certPem,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
    });
    this.#server = createServer((raw) => this.#accept(raw));
    this.#server.on("error", (err) =>
      this.#log(
        logLine("harness", [
          ["action", "listener-failed"],
          ["listener", "guest-agent"],
          ["error", err.message],
        ]),
      ),
    );
    this.listening = new Promise((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", () => {
        this.#server.off("error", reject);
        resolve(this.#server.address() as AddressInfo);
      });
    });
    this.#server.unref();
  }

  /** The one taker of good connections (the guest transport). */
  onGuest(take: (conn: GuestConnection) => void): void {
    this.#onGuest = take;
  }

  /** Hold the event loop open while a channel waits for a connection. */
  keepAlive(held: boolean): void {
    if (held) this.#server.ref();
    else this.#server.unref();
  }

  /** How many connections are in the handshake or the hello now. */
  get pending(): number {
    return this.#pending;
  }

  close(): void {
    this.#server.close();
    this.#live?.socket.destroy();
    this.#live = undefined;
  }

  #accept(raw: Socket): void {
    raw.on("error", () => {});
    raw.unref();
    if (this.#pending >= this.#maxPending) {
      raw.destroy();
      return;
    }
    this.#pending++;
    let pending = true;
    const leave = () => {
      if (!pending) return;
      pending = false;
      this.#pending--;
      clearTimeout(timer);
    };
    raw.once("close", leave);
    // `reason` is a word of the code, the same words as the Effector's listener for guest agents
    // writes; `why` says it to a person.
    const refuse = (reason: "hello" | "tls" | "value", why: string) => {
      if (pending)
        this.#log(
          logLine("harness", [
            ["action", "refuse"],
            ["listener", "guest-agent"],
            ["reason", reason],
            ["msg", `a connection to the guest agent's listener was refused: ${why} (ADR-0084)`],
          ]),
        );
      leave();
      socket.destroy();
      raw.destroy();
    };
    const timer = setTimeout(() => refuse("hello", "no hello in time"), this.#helloMs);
    timer.unref();
    const socket = new TLSSocket(raw, {
      isServer: true,
      secureContext: this.#context,
      requestCert: false,
      rejectUnauthorized: false,
    });
    socket.unref();
    socket.on("error", () => refuse("tls", "a TLS error"));
    let got = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      if (!pending) return;
      const nl = chunk.indexOf(0x0a);
      const room = MAX_HELLO - got.length;
      if (nl < 0 || nl >= room) {
        if (chunk.length >= room) return refuse("hello", "a hello longer than 256 bytes");
        got = Buffer.concat([got, chunk]);
        return;
      }
      const line = Buffer.concat([got, chunk.subarray(0, nl)]);
      const rest = Buffer.from(chunk.subarray(nl + 1));
      if (!this.#good(line)) return refuse("value", "a hello that is not this Sandbox's");
      socket.off("data", onData);
      socket.pause();
      leave();
      this.#take({ socket, raw, rest });
    };
    socket.on("data", onData);
  }

  /** True when `line` is `{"op":"hello","value":V}` and V is this Sandbox's value. */
  #good(line: Buffer): boolean {
    let hello: unknown;
    try {
      hello = JSON.parse(line.toString("utf8"));
    } catch {
      return false;
    }
    if (typeof hello !== "object" || hello === null || Array.isArray(hello)) return false;
    const h = hello as Record<string, unknown>;
    if (Object.keys(h).length !== 2 || h.op !== "hello" || typeof h.value !== "string") return false;
    // Digests of the same length, so the compare takes the same time whatever the value is.
    return timingSafeEqual(digest(Buffer.from(h.value, "utf8")), this.#value);
  }

  #take(conn: GuestConnection): void {
    const old = this.#live;
    this.#live = conn;
    conn.socket.once("close", () => {
      if (this.#live === conn) this.#live = undefined;
    });
    if (old !== undefined) {
      this.#log(
        logLine("harness", [
          ["action", "replace"],
          ["listener", "guest-agent"],
          ["msg", "a new connection of the guest agent replaces the live one (ADR-0084)"],
        ]),
      );
      old.socket.destroy();
      old.raw.destroy();
    }
    if (this.#onGuest === undefined) {
      conn.socket.destroy();
      return;
    }
    this.#onGuest(conn);
  }
}

function digest(b: Buffer): Buffer {
  return createHash("sha256").update(b).digest();
}

/**
 * The guest agent's connection as the spawner client's channel (ADR-0084). A channel that is
 * opened while no connection is free waits for the next one, and holds what is sent to it until
 * then. When the connection ends, the client's open calls fail, and its next channel waits for the
 * guest agent's next connection: the guest agent dials again by itself.
 */
export class GuestTransport implements SpawnerTransport {
  readonly maxFrame: number;
  readonly maxRead: number;
  readonly fileOpMs: number;
  readonly #maxQueue: number;
  readonly #listener: GuestListener;
  #spare: GuestConnection | undefined;
  #waiting: GuestChannel | undefined;
  #closed = false;
  #draining = false;
  readonly #first: Promise<void>;
  #firstCame!: () => void;
  #firstNever!: (err: Error) => void;

  /** `bounds` are seams for tests: default `MAX_GUEST_FRAME`, `MAX_GUEST_QUEUE`, `MAX_GUEST_READ`
   * and `GUEST_FILE_OP_MS`. */
  constructor(
    listener: GuestListener,
    bounds: { maxFrame?: number; maxQueue?: number; maxRead?: number; fileOpMs?: number } = {},
  ) {
    this.maxFrame = bounds.maxFrame ?? MAX_GUEST_FRAME;
    this.maxRead = bounds.maxRead ?? MAX_GUEST_READ;
    this.fileOpMs = bounds.fileOpMs ?? GUEST_FILE_OP_MS;
    this.#maxQueue = bounds.maxQueue ?? MAX_GUEST_QUEUE;
    this.#listener = listener;
    this.#first = new Promise<void>((resolve, reject) => {
      this.#firstCame = resolve;
      this.#firstNever = reject;
    });
    this.#first.catch(() => {});
    listener.onGuest((conn) => this.#offer(conn));
  }

  restartWords(): string {
    return "the next connection of the guest agent is waited for (ADR-0084)";
  }

  /** Resolves at the guest agent's first good connection, with no time limit: the guest agent
   * dials only when its Sandbox runs, and a Sandbox waits for a node as long as it waits
   * (ADR-0064). Rejects when the transport is closed first. */
  connected(): Promise<void> {
    return this.#first;
  }

  open(sink: ChannelSink): SpawnerChannel {
    const channel = new GuestChannel(sink, this.#listener, this.#maxQueue, () => {
      if (this.#waiting === channel) this.#waiting = undefined;
    });
    const spare = this.#spare;
    this.#spare = undefined;
    if (this.#closed) channel.end();
    else if (spare !== undefined && !spare.socket.destroyed) channel.attach(spare);
    else this.#waiting = channel;
    return channel;
  }

  drain(): void {
    this.#draining = true;
    this.#waiting?.end();
  }

  close(): void {
    this.#closed = true;
    this.#spare?.socket.destroy();
    this.#spare = undefined;
    this.#waiting?.end();
    this.#listener.close();
    this.#firstNever(new Error("the guest agent's listener was closed before its first connection"));
  }

  #offer(conn: GuestConnection): void {
    if (this.#closed || this.#draining) {
      conn.socket.destroy();
      return;
    }
    this.#firstCame();
    const waiting = this.#waiting;
    if (waiting !== undefined) {
      this.#waiting = undefined;
      waiting.attach(conn);
      return;
    }
    // The client's channel is on the connection that this one replaced, and its end comes soon;
    // the next channel takes this one.
    this.#spare?.socket.destroy();
    this.#spare = conn;
    conn.socket.once("close", () => {
      if (this.#spare === conn) this.#spare = undefined;
    });
  }
}

class GuestChannel implements SpawnerChannel {
  readonly #sink: ChannelSink;
  readonly #listener: GuestListener;
  readonly #unwait: () => void;
  readonly #maxQueue: number;
  #conn: GuestConnection | undefined;
  #queued: string[] = [];
  #queuedBytes = 0;
  /** Why this side ended the connection, when it did, for the client's log line. */
  #why: string | undefined;
  #held = false;
  #ended = false;

  constructor(sink: ChannelSink, listener: GuestListener, maxQueue: number, unwait: () => void) {
    this.#maxQueue = maxQueue;
    this.#sink = sink;
    this.#listener = listener;
    this.#unwait = unwait;
  }

  attach(conn: GuestConnection): void {
    if (this.#ended) {
      conn.socket.destroy();
      return;
    }
    this.#conn = conn;
    const { socket } = conn;
    socket.on("error", () => {});
    socket.once("close", () => this.#end(this.#why ?? "the guest agent's connection ended"));
    if (this.#held) this.#listener.keepAlive(false);
    this.hold(this.#held);
    for (const text of this.#queued) socket.write(text);
    this.#queued = [];
    this.#queuedBytes = 0;
    // Not now: the client has no channel in hand until `open` returns, and a frame can end it.
    process.nextTick(() => {
      if (this.#ended) return;
      if (conn.rest.length > 0) this.#sink.data(conn.rest);
      socket.on("data", (chunk: Buffer) => this.#sink.data(chunk));
      socket.resume();
    });
  }

  write(text: string): boolean {
    if (this.#ended) return false;
    const conn = this.#conn;
    const bytes = Buffer.byteLength(text);
    if (conn === undefined) {
      if (this.#queuedBytes + bytes > this.#maxQueue) {
        this.#end(`more than ${this.#maxQueue} bytes waited for the guest agent's connection`);
        return false;
      }
      this.#queued.push(text);
      this.#queuedBytes += bytes;
      return true;
    }
    const { socket, raw } = conn;
    if (socket.destroyed || !socket.writable) return false;
    // What waits in the TLS socket and under it in the TCP socket: a guest agent that does not read
    // leaves it there.
    if (socket.writableLength + raw.writableLength + bytes > this.#maxQueue) {
      this.#why = `more than ${this.#maxQueue} bytes waited to be written to a guest agent that does not read`;
      this.kill();
      return false;
    }
    socket.write(text);
    return true;
  }

  hold(held: boolean): void {
    this.#held = held && !this.#ended;
    const conn = this.#conn;
    if (conn === undefined) {
      this.#listener.keepAlive(this.#held);
      return;
    }
    for (const s of [conn.socket, conn.raw]) {
      if (this.#held) s.ref();
      else s.unref();
    }
  }

  kill(): void {
    this.#conn?.socket.destroy();
    this.#conn?.raw.destroy();
    if (this.#conn === undefined) this.#end("the channel was stopped");
  }

  end(): void {
    if (this.#conn !== undefined) {
      this.#conn.socket.destroy();
      this.#conn.raw.destroy();
    } else {
      this.#end("the guest agent's channel was closed");
    }
  }

  #end(why: string): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#queued = [];
    this.#queuedBytes = 0;
    this.#unwait();
    if (this.#conn === undefined && this.#held) this.#listener.keepAlive(false);
    this.#held = false;
    this.#sink.ended(why);
  }
}
