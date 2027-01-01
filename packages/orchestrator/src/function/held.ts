// One function that the pod holds (ADR-0090), from its `start` to its `end`. It has a process of its own (process.ts), and
// this side keeps what must outlive a connection: each request with no answer, the lines that nobody read yet, and the
// result. So the function goes on when the Orchestrator starts again, and an `attach` gets the rest.

import { spawn, type ChildProcess } from "node:child_process";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  FUNCTION_ENV,
  MAX_MESSAGE,
  encodeFrame,
  freeBytes,
  functionFrames,
  type Frame,
  type FromFunction,
  type FunctionKind,
  type ToFunction,
} from "../effects/function-wire.ts";
import { cutText } from "./asks.ts";
import { droppedLine } from "./feed.ts";

type Start = Frame<Extract<ToFunction, { frame: "start" }>>;
type Result = Frame<Extract<FromFunction, { frame: "result" }>>;

/** Where the frames of a function go: a connection of the Orchestrator. */
export type Reader = {
  /** Send a frame. It is the reader's: nobody uses its bytes after this. */
  send(frame: Uint8Array): void;
  /** The Orchestrator does not read what is there, so a line of the feed waits. */
  readonly behind: boolean;
  close(): void;
};

/** The most lines of the feed that wait for a reader. */
const MAX_LINES_HELD = 500;
const NO_BYTES = new Uint8Array(0);
const PROCESS = fileURLToPath(new URL("./process.ts", import.meta.url));

export class Held {
  readonly start: Start;
  readonly #kind: FunctionKind;
  #child: ChildProcess | undefined;
  #reader: Reader | undefined;
  #started = false;
  #waits = false;
  #ended = false;
  #result: Result | undefined;
  readonly #requests = new Map<number, Frame<FromFunction>>();
  #lines: string[] = [];
  #linesLost = 0;

  constructor(kind: FunctionKind, start: Start) {
    this.#kind = kind;
    this.start = start;
  }

  /** The process of the function runs, or it is over: no tree is needed. */
  get launched(): boolean {
    return this.#child !== undefined || this.#result !== undefined;
  }

  /** A connection opened for this function. An older one that the Orchestrator lost is closed. The new one gets all that
   * the Orchestrator can have missed. */
  attach(reader: Reader): void {
    this.#reader?.close();
    this.#reader = reader;
    if (this.#waits) this.#send({ frame: "place", has: false });
    if (this.#started) this.#send({ frame: "started" });
    this.#sendLines();
    for (const { head, body } of this.#requests.values()) this.#send(head, body);
    if (this.#result !== undefined) this.#send(this.#result.head, this.#result.body);
  }

  /** The connection closed. The function goes on. */
  detach(reader: Reader): void {
    if (this.#reader === reader) this.#reader = undefined;
  }

  isReadBy(reader: Reader): boolean {
    return this.#reader === reader;
  }

  /** The reader can take more: give it the lines that wait. */
  readMore(): void {
    if (this.#reader?.behind === false) this.#sendLines();
  }

  /** Send the lines that wait, and how many are lost. They wait on when no Orchestrator is there. */
  #sendLines(): void {
    if (!this.#started || this.#reader === undefined) return;
    const lines = this.#lines;
    this.#lines = [];
    for (const text of lines) this.#send({ frame: "feed", text });
    if (this.#linesLost > 0) this.#send({ frame: "feed", text: droppedLine(this.#linesLost) });
    this.#linesLost = 0;
  }

  /** The pod runs its most functions: this one starts later (`launch`). */
  wait(): void {
    this.#waits = true;
    this.#send({ frame: "place", has: false });
  }

  /** Start the process, with the tree in `root`. `over` is called one time, when the process is gone. False: the function
   * ended before, and there is no process. */
  launch(root: string, over: () => void): boolean {
    if (this.launched || this.#ended) return false;
    if (this.#waits) this.#send({ frame: "place", has: true });
    this.#waits = false;
    const env = { ...process.env };
    for (const name of Object.values(FUNCTION_ENV)) delete env[name];
    // Without it, the allocator of the image keeps the room of each large answer that was freed, for the next one. The
    // process takes it out of its env at its start (process.ts).
    env["MALLOC_MMAP_THRESHOLD_"] = String(128 << 10);
    // The flags of this process are how the image reads TypeScript, so the process of the function has them too. It has a
    // process group of its own, so that a program which the function starts here ends with it.
    const child = spawn(process.execPath, [...process.execArgv, PROCESS, this.#kind, root], {
      cwd: root,
      env,
      detached: true,
      stdio: ["ignore", 2, 2, "pipe"],
    });
    this.#child = child;
    const wire = child.stdio[3] as Duplex;
    const frames = functionFrames(this.#kind);
    wire.on("error", () => {});
    wire.on("data", (bytes: Buffer) => {
      const read = frames.push(bytes);
      freeBytes(bytes);
      for (const frame of read.frames) this.#take(frame);
      if (read.fault !== undefined) this.#fail(`the process of the function broke its wire: ${read.fault.message}`);
    });
    child.on("error", (error) => {
      this.#fail(`the process of the function did not start: ${error.message}`);
      // A process that did not start has no `exit`.
      if (child.pid === undefined) over();
    });
    child.on("exit", () => {
      this.#kill();
      over();
    });
    child.on("close", (code, signal) => {
      const how = signal === null ? `ended with exit code ${code}` : `was killed by ${signal}`;
      this.#fail(`the process of the function ${how} before the function returned`);
    });
    wire.write(encodeFrame(this.start.head, this.start.body));
    return true;
  }

  /** The answer to a request, or its refusal. One that has an answer already is passed over. */
  answer(head: Extract<ToFunction, { frame: "answer" | "refused" }>, body: Uint8Array): void {
    if (!this.#requests.delete(head.request)) return;
    const frame = encodeFrame(head, body);
    freeBytes(body);
    (this.#child?.stdio[3] as Duplex | undefined)?.write(frame, () => freeBytes(frame));
  }

  /** The function is no function: the workflow file or the address is wrong, or this pod cannot serve it. */
  refuse(message: string): void {
    this.#finish({
      head: { frame: "result", outcome: "no-function", message: cutText(message, MAX_MESSAGE) },
      body: NO_BYTES,
    });
  }

  /** The Orchestrator ended the function: its process ends, and nothing of it is kept. The process group of the function
   * ends, so a process that the function started in a group of its own stays until the pod ends. */
  end(): void {
    this.#ended = true;
    this.#kill();
    this.#requests.clear();
    this.#lines = [];
    this.#result = undefined;
    this.#reader = undefined;
  }

  #take(frame: Frame<FromFunction>): void {
    if (this.#ended || this.#result !== undefined) return;
    const { head, body } = frame;
    switch (head.frame) {
      case "started":
        this.#started = true;
        return this.#send(head);
      case "request":
        this.#requests.set(head.request, frame);
        return this.#send(head, body);
      case "taken":
        return this.#send(head);
      case "feed":
        if (this.#lines.length < MAX_LINES_HELD) this.#lines.push(head.text);
        else this.#linesLost += 1;
        return this.readMore();
      case "result":
        return this.#finish({ head, body });
      case "want-tree":
      case "place":
      case "gone":
        return this.#fail(`the process of the function broke its wire: it sent \`${head.frame}\``);
    }
  }

  /** The function ended with no result of its own. */
  #fail(message: string): void {
    if (!this.#started) return this.refuse(message);
    this.#finish({
      head: { frame: "result", outcome: "threw", message: cutText(message, MAX_MESSAGE) },
      body: NO_BYTES,
    });
  }

  #finish(result: Result): void {
    if (this.#ended || this.#result !== undefined) return;
    // The result is the last frame, so the lines that wait go before it, also when the Orchestrator is behind.
    this.#sendLines();
    this.#result = result;
    this.#requests.clear();
    this.#send(result.head, result.body);
    this.#kill();
  }

  #send(head: FromFunction, body?: Uint8Array): void {
    this.#reader?.send(encodeFrame(head, body));
  }

  #kill(): void {
    const pid = this.#child?.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // No process of the group is left.
    }
  }
}
