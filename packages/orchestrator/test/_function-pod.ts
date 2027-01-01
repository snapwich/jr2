// A small pod of a function for the tests: a real TCP listener on loopback with the real TLS of the wire (ADR-0058) and the
// real codec (function-wire.ts). It follows the rules of the honest pod, and a test can break one. The program that runs in a
// real pod is not used here.

import { once } from "node:events";
import { connect as tcpConnect, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { createServer, type TLSSocket } from "node:tls";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { peerProved, pinnedServerOptions } from "@jr2/agent-protocol/pinned-tls";
import {
  encodeFrame,
  orchestratorFrames,
  type FromFunction,
  type FunctionCall,
  type ToFunction,
} from "../src/effects/function-wire.ts";
import type { FakeKube } from "./_fake-kube.ts";

type Answer = { head: Extract<ToFunction, { frame: "answer" | "refused" }>; body: Uint8Array };

/** What the function of a test gets. */
export type PodFunction = {
  id: string;
  input: string;
  cwd?: string;
  ask(ask: FunctionCall, body?: string | Uint8Array): Promise<Answer>;
  feed(text: string): void;
  /** Send bytes as they are, on the open connection. */
  raw(bytes: Uint8Array): void;
  /** End the connection of the function, and keep the function. */
  cut(): void;
  /** It resolves when `end` came. */
  ended: Promise<void>;
};

export type PodOptions = {
  /** The function. Its return value is the result, and a throw is `threw`. */
  fn?: (f: PodFunction) => Promise<unknown>;
  /** What the pod gives first, in place of the value of its object. `null`: nothing. */
  value?: string | null;
  /** The pod keeps no tree and forgets each function when its connection ends. */
  forgets?: boolean;
  /** The pod ends its first connection when `start` comes. */
  cutsFirst?: boolean;
  /** The pod does nothing after `start`, or asks for the tree and does not read it. */
  stalls?: "start" | "tree";
  /** The pod says that a function has an answer only after this. */
  takes?: (request: number) => Promise<void>;
  /** The pod finds no function at the address, and says why. */
  unfound?: string;
  /** The pod asks for the tree after each `attach`. */
  wantsTreeAgain?: boolean;
};

type Held = {
  conn?: TLSSocket;
  waiting: Map<number, { frame: Uint8Array; answer: (a: Answer) => void }>;
  result?: Uint8Array;
  end: () => void;
};

export async function functionPod(at: { orchestratorKey: string; value: string }, opts: PodOptions) {
  const own = makeKeyCert();
  const held = new Map<string, Held>();
  /** The names of the frames that came, in order. */
  const seen: string[] = [];
  /** The bytes that came over each connection. */
  const received: number[] = [];
  const tree: Buffer[] = [];
  const sockets = new Set<TLSSocket>();
  let hasTree = false;

  const run = (id: string, input: string, cwd: string | undefined, socket: TLSSocket): void => {
    if (opts.unfound !== undefined) {
      socket.write(encodeFrame({ frame: "result", outcome: "no-function", message: opts.unfound }));
      return;
    }
    let end!: () => void;
    const ended = new Promise<void>((resolve) => (end = resolve));
    const f: Held = { conn: socket, waiting: new Map(), end };
    held.set(id, f);
    let count = 0;
    const send = (frame: Uint8Array): void => void f.conn?.write(frame);
    send(encodeFrame({ frame: "started" }));
    const finish = (head: Extract<FromFunction, { frame: "result" }>, body?: Uint8Array): void => {
      f.result = encodeFrame(head, body);
      send(f.result);
    };
    const fn = opts.fn ?? (async () => null);
    fn({
      id,
      input,
      ...(cwd !== undefined ? { cwd } : {}),
      ask: (ask, body = "") =>
        new Promise((answer) => {
          const request = ++count;
          const frame = encodeFrame({ frame: "request", request, ask }, Buffer.from(body));
          f.waiting.set(request, { frame, answer });
          send(frame);
        }),
      feed: (text) => send(encodeFrame({ frame: "feed", text })),
      raw: send,
      cut: () => {
        const conn = f.conn;
        delete f.conn;
        conn?.destroy();
      },
      ended,
    }).then(
      (value) => finish({ frame: "result", outcome: "returned" }, Buffer.from(JSON.stringify(value) ?? "")),
      (err: Error) => finish({ frame: "result", outcome: "threw", message: err.message }),
    );
  };

  const server = createServer(pinnedServerOptions(own, at.orchestratorKey), (socket) => {
    socket.on("error", () => {});
    if (!peerProved(socket, at.orchestratorKey)) return void socket.destroy();
    sockets.add(socket);
    // As the listener of the real pod: a small frame does not wait for the one before it.
    socket.setNoDelay(true);
    const mine = received.push(0) - 1;
    const value = opts.value === undefined ? at.value : opts.value;
    if (value !== null) socket.write(value);
    const reader = orchestratorFrames();
    let id = "";
    let start: { input: string; cwd: string | undefined } | undefined;
    socket.on("data", (bytes: Buffer) => {
      received[mine]! += bytes.length;
      for (const { head, body } of reader.push(bytes).frames) {
        seen.push(head.frame);
        const f = held.get(id);
        if (head.frame === "start") {
          id = head.function;
          start = { input: Buffer.from(body).toString(), cwd: head.cwd };
          if (opts.cutsFirst && received.length === 1) return void socket.destroy();
          if (opts.stalls === "start") continue;
          if (opts.stalls === "tree") socket.pause();
          if (held.has(id)) attach(id, socket);
          else if (hasTree) run(id, start.input, start.cwd, socket);
          else socket.write(encodeFrame({ frame: "want-tree" }));
        } else if (head.frame === "attach") {
          id = head.function;
          attach(id, socket);
        } else if (head.frame === "tree") tree.push(Buffer.from(body));
        else if (head.frame === "tree-end") {
          hasTree = opts.forgets !== true;
          run(id, start!.input, start!.cwd, socket);
        } else if (head.frame === "answer" || head.frame === "refused") {
          const asked = f?.waiting.get(head.request);
          f?.waiting.delete(head.request);
          asked?.answer({ head, body });
          const said = encodeFrame({ frame: "taken", request: head.request });
          if (opts.takes === undefined) socket.write(said);
          else void opts.takes(head.request).then(() => socket.write(said));
        } else if (head.frame === "end") {
          held.delete(id);
          f?.end();
          socket.end();
        }
      }
    });
    socket.on("close", () => {
      sockets.delete(socket);
      const f = held.get(id);
      if (f !== undefined && f.conn === socket) delete f.conn;
      if (opts.forgets) held.delete(id);
    });
  });
  const attach = (id: string, socket: TLSSocket): void => {
    const f = held.get(id);
    if (f === undefined) return void socket.write(encodeFrame({ frame: "gone" }));
    f.conn = socket;
    if (opts.wantsTreeAgain) socket.write(encodeFrame({ frame: "want-tree" }));
    socket.write(encodeFrame({ frame: "started" }));
    for (const { frame } of f.waiting.values()) socket.write(frame);
    if (f.result !== undefined) socket.write(f.result);
  };

  server.on("tlsClientError", () => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    port,
    held,
    seen,
    received,
    tree: () => Buffer.concat(tree),
    /** Read no more from the connections that are open, as when the network loses each packet. */
    deafen: () => sockets.forEach((s) => s.pause()),
    /** End each connection. The functions go on. */
    cut: () => sockets.forEach((s) => s.destroy()),
    close: () => {
      sockets.forEach((s) => s.destroy());
      server.close();
    },
  };
}
export type TestPod = Awaited<ReturnType<typeof functionPod>>;

/** The operator of the tests: it makes a pod for each Function object that a write shows, and writes the status. */
/** The operator's answer to each take, as in packages/operator/internal/controller/function_controller.go: it accepts the
 * take of a live pod, or with `why` it refuses it, and the pod goes. */
export function acceptTakes(kube: FakeKube, why: (name: string) => string | undefined = () => undefined): void {
  kube.onWrite((plural, obj) => {
    if (plural !== "functions") return;
    const { name } = obj.metadata;
    const { take } = obj["spec"] as { take?: { workspace: { uid: string } } };
    const status = kube.object("functions", name)?.status as { phase?: string; accepted?: string } | undefined;
    if (take === undefined || status?.phase !== "Running" || status.accepted !== undefined) return;
    const message = why(name);
    if (message !== undefined) kube.setStatus("functions", name, { ...status, phase: "Refused", message });
    else kube.setStatus("functions", name, { ...status, accepted: take.workspace.uid });
  });
}

/** The Levels that the operator writes for a pod on a node with each Proof that the pod needs. */
export const provenLevels = (spec: unknown): Record<string, string> =>
  (spec as { kind?: string }).kind === "query" ? { query: "full" } : { kernel: "own" };

/** What the operator writes into the status of a live pod that has a take. */
export const acceptedOf = (kube: FakeKube, name: string): { accepted?: string } => {
  const uid = kube.object("functions", name)?.spec?.take?.workspace?.uid as string | undefined;
  return uid === undefined ? {} : { accepted: uid };
};

export function podOperator(kube: FakeKube, options: (n: number, name: string) => PodOptions | "wait" = () => ({})) {
  const pods = new Map<string, TestPod>();
  const ports = new Map<string, number>();
  const refused = createTcpServer().unref();
  const status = (name: string, ip: string, levels: Record<string, string>): void =>
    kube.setStatus("functions", name, {
      phase: "Running",
      pod: { name, uid: `pod-${name}`, node: "n1", ip, ready: true, containers: [] },
      levels,
      ...acceptedOf(kube, name),
    });
  const why = new Map<string, string>();
  acceptTakes(kube, (name) => why.get(name));
  const make = async (name: string, spec: { orchestratorKey: string; value: string }, opts: PodOptions) => {
    const pod = await functionPod(spec, opts);
    pods.set(name, pod);
    const ip = `10.0.${pods.size >> 8}.${pods.size & 255}`;
    ports.set(ip, pod.port);
    if (kube.object("functions", name) !== undefined) status(name, ip, provenLevels(spec));
  };
  let count = 0;
  kube.onWrite((plural, obj, call) => {
    if (plural !== "functions" || call.method !== "POST") return;
    const opts = options(++count, obj.metadata.name);
    if (opts !== "wait") void make(obj.metadata.name, obj["spec"] as never, opts);
  });
  return {
    pods,
    make,
    pod: (n: number): TestPod => [...pods.values()][n - 1]!,
    names: (): string[] => [...pods.keys()],
    /** The connection of the runner: the IP address of the status, to the port of that pod on loopback. */
    connect: (ip: string, _port: number): Socket => tcpConnect(ports.get(ip) ?? 1, "127.0.0.1"),
    /** The operator will not accept the take of this pod. */
    refuse: (name: string, reason: string): void => void why.set(name, reason),
    /** The pod goes, as on a node that dies: its connections end and its status is Lost. */
    lose(name: string): void {
      pods.get(name)?.close();
      kube.setStatus("functions", name, {
        phase: "Lost",
        lost: { pod: "script", name, reason: "Evicted", message: "gone" },
      });
    },
    close: (): void => {
      for (const pod of pods.values()) pod.close();
      refused.close();
    },
  };
}
