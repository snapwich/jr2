// The listener of the pod of a function (ADR-0058, ADR-0090). The Orchestrator dials it, with mutual TLS 1.3, and proves
// the one key that the pod was given. The listener reads nothing and sends nothing before that. Then it sends the value of
// the pod, and the frames of function-wire.ts go in both directions. One connection is for one function, and a script pod
// has one for each Script that it serves.
//
// A script pod runs MAX_SCRIPTS_AT_ONCE functions at one time, because it has the memory for that many processes (ADR-0060).
// It counts the processes that live, so the bound holds whatever the Orchestrator knows.

import { createServer, type Server, type TLSSocket } from "node:tls";
import type { AddressInfo } from "node:net";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { logLine, type LogPair } from "@jr2/agent-protocol/log-line";
import { PINNED_HANDSHAKE_MS, peerProved, pinnedServerOptions } from "@jr2/agent-protocol/pinned-tls";
import {
  MAX_SCRIPTS_AT_ONCE,
  encodeFrame,
  freeBytes,
  orchestratorFrames,
  type Frame,
  type FromFunction,
  type FunctionKind,
  type ToFunction,
} from "../effects/function-wire.ts";
import { Held, type Reader } from "./held.ts";
import type { Trees } from "./tree.ts";

export type FunctionPod = {
  readonly kind: FunctionKind;
  /** The one key that the pod answers: raw bytes, base64. */
  readonly orchestratorKey: string;
  /** What the pod gives first. */
  readonly value: string;
  readonly trees: Trees;
  readonly port: number;
  readonly host?: string;
  /** Print one log line of the pod (ADR-0087). */
  readonly print: (line: string) => void;
};

export type Listening = { readonly port: number; close(): Promise<void> };

/** How many bytes can wait in a connection before the lines of the feed stop. */
const BEHIND_BYTES = 1 << 20;
/** How long a connection is silent before TCP asks if the other end is there. */
const KEEP_ALIVE_MS = 30_000;

/** A line of `jr2.function` (ADR-0087). `kind=` is the kind of the pod, so the word for what happened is `event=`. */
export const functionLine = (kind: string | undefined, event: string, ...pairs: LogPair[]): string =>
  logLine("function", [["kind", kind], ["event", event], ...pairs]);

/** Listen, and serve functions until `close`. */
export async function serveFunctions(pod: FunctionPod): Promise<Listening> {
  const functions = new Map<string, Held>();
  /** The functions that ended. A late frame must not start one again. */
  const ended = new Set<string>();
  const sockets = new Set<TLSSocket>();
  /** How many processes of functions live, and the functions that wait for one of them to end. */
  let running = 0;
  const waiting: { one: Held; root: string }[] = [];
  const run = (one: Held, root: string): void => {
    const over = (): void => {
      running--;
      while (running < MAX_SCRIPTS_AT_ONCE && waiting.length > 0) {
        const next = waiting.shift()!;
        run(next.one, next.root);
      }
    };
    if (one.launch(root, over)) running++;
  };
  const tell = (event: string, ...pairs: LogPair[]): void => pod.print(functionLine(pod.kind, event, ...pairs));

  const connection = (socket: TLSSocket): void => {
    const frames = orchestratorFrames();
    let held: Held | undefined;
    let tree: Uint8Array[] = [];

    const send = (head: FromFunction): void => void socket.write(encodeFrame(head));
    const refuse = (reason: string): void => {
      tell("refuse", ["reason", reason]);
      socket.destroy();
    };
    const reader: Reader = {
      send: (frame) => void socket.write(frame, () => freeBytes(frame)),
      get behind() {
        return socket.writableLength > BEHIND_BYTES;
      },
      close: () => socket.destroy(),
    };

    /** The function has this connection now. Start it, or ask for the tree that it needs. */
    const serve = (one: Held): void => {
      held = one;
      one.attach(reader);
      if (one.launched) return;
      if (pod.trees.held !== undefined) launch(one);
      else send({ frame: "want-tree" });
    };
    const launch = (one: Held): void => {
      const { assembly } = one.start.head;
      const { held: has } = pod.trees;
      if (has?.assembly !== assembly) {
        return one.refuse(
          `this pod holds the tree of the Assembly ${has?.assembly}, and not of ${assembly} (ADR-0090)`,
        );
      }
      if (waiting.some((w) => w.one === one)) return;
      if (running < MAX_SCRIPTS_AT_ONCE) return run(one, has.root);
      waiting.push({ one, root: has.root });
      one.wait();
    };

    const start = (frame: Frame<Extract<ToFunction, { frame: "start" }>>): void => {
      const { function: id, kind } = frame.head;
      const known = functions.get(id);
      if (known !== undefined) return serve(known);
      if (ended.has(id)) return refuse(`the function ${id} ended, and it does not start again`);
      const other = pod.kind === "query" && functions.size + ended.size > 0;
      const one = new Held(pod.kind, frame);
      functions.set(id, one);
      if (kind !== pod.kind) one.refuse(`this is a ${pod.kind} pod, and the start is of a ${kind} (ADR-0090)`);
      if (other) one.refuse("a query pod serves one Query, and this one served another (ADR-0090)");
      serve(one);
    };
    const writeTree = async (): Promise<void> => {
      const parts = tree;
      tree = [];
      const one = held;
      if (one === undefined) return;
      try {
        await pod.trees.write(one.start.head.assembly, parts);
      } catch (error) {
        return one.refuse(`the pod could not write the tree of the Assembly: ${(error as Error).message}`);
      }
      launch(one);
    };

    const read = (frame: Frame<ToFunction>): void => {
      const { head, body } = frame;
      switch (head.frame) {
        case "start":
          return start({ head, body });
        case "attach": {
          const known = functions.get(head.function);
          return known === undefined ? send({ frame: "gone" }) : serve(known);
        }
        case "tree":
          tree.push(body);
          return;
        case "tree-end":
          return void writeTree();
        case "answer":
        case "refused":
          return held?.answer(head, body);
        case "end":
          if (held !== undefined) {
            const { function: id } = held.start.head;
            held.end();
            functions.delete(id);
            ended.add(id);
          }
          socket.end();
          return;
      }
    };

    socket.write(pod.value);
    socket.on("data", (bytes: Buffer) => {
      const { frames: whole, fault } = frames.push(bytes);
      freeBytes(bytes);
      for (const frame of whole) {
        // Another connection has the function now, so this one is old.
        if (socket.destroyed) return;
        read(frame);
      }
      if (fault !== undefined && !socket.destroyed) refuse(fault.message);
    });
    socket.on("drain", () => held?.isReadBy(reader) && held.readMore());
    socket.on("close", () => held?.detach(reader));
  };

  const server: Server = createServer({
    ...pinnedServerOptions(makeKeyCert(), pod.orchestratorKey),
    handshakeTimeout: PINNED_HANDSHAKE_MS,
  });
  let refused = 0;
  const refuseDial = (reason: string): void => {
    // A peer that dials without end must not fill the log: the lines are those of the powers of two.
    refused += 1;
    if ((refused & (refused - 1)) === 0) tell("refuse-dial", ["reason", reason], ["count", refused]);
  };
  server.on("tlsClientError", (error: NodeJS.ErrnoException) => refuseDial(error.code ?? error.message));
  server.on("secureConnection", (socket) => {
    socket.on("error", () => {});
    if (!peerProved(socket, pod.orchestratorKey)) {
      refuseDial("the peer did not prove the key of the Orchestrator");
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setNoDelay(true);
    socket.setKeepAlive(true, KEEP_ALIVE_MS);
    connection(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(pod.port, pod.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", (error) => tell("listener-error", ["error", error.message]));
  const { port } = server.address() as AddressInfo;
  tell("ready", ["port", port]);

  return {
    port,
    async close() {
      for (const held of functions.values()) held.end();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pod.trees.remove();
    },
  };
}
