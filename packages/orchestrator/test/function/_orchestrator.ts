// A small Orchestrator for the tests of the pod of a function: it starts the program as a real process, dials it with the
// real pinned TLS, and speaks the real frames. It is not the client of the run host, which has the rules on a hostile pod.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { connect, type TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { TestContext } from "node:test";
import { makeKeyCert, type KeyCert } from "@jr2/agent-protocol/key-cert";
import { packFunctionTree } from "../../src/assembly/assembly-tar.ts";
import {
  FUNCTION_ENV,
  FUNCTION_VALUE_BYTES,
  MAX_TREE_CHUNK_BYTES,
  encodeFrame,
  functionFrames,
  type Frame,
  type FromFunction,
  type FunctionAddress,
  type FunctionKind,
  type FunctionOpened,
  type ToFunction,
} from "../../src/effects/function-wire.ts";

const PACKAGE = fileURLToPath(new URL("../../", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/functions/pod/", import.meta.url));
export const VALUE = "0123456789abcdef".repeat(4);
export const ASSEMBLY = "0123456789ab";

/** A folder that stands for `/instance` of the image: `node_modules` has the packages of the Kit image. */
export function imageFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "jr2-image-"));
  mkdirSync(join(dir, "node_modules", "@jr2"), { recursive: true });
  symlinkSync(PACKAGE, join(dir, "node_modules", "@jr2", "orchestrator"));
  for (const name of readdirSync(join(PACKAGE, "node_modules"))) {
    if (!name.startsWith("@") && !name.startsWith(".")) {
      symlinkSync(join(PACKAGE, "node_modules", name), join(dir, "node_modules", name));
    }
  }
  return dir;
}

/** Write the Assembly of the tests to `dir`, whole: with `images/` and `jr2.config.ts`, which no pod of a function gets. */
export function writeAssembly(dir: string): void {
  cpSync(FIXTURE, dir, { recursive: true });
  // What an Assembly has beside the workflow files. It is not in the fixture, where it would end the package's own name.
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "instance", private: true, type: "module" }));
  const needsConfig = 'import config from "../jr2.config.ts";\nexport const machine = config;\n';
  writeFileSync(join(dir, "workflows", "config.ts"), needsConfig);
  writeFileSync(join(dir, "jr2.config.ts"), 'export default { name: "instance" };\n');
  mkdirSync(join(dir, "images", "tools"), { recursive: true });
  writeFileSync(join(dir, "images", "tools", "Dockerfile"), "FROM scratch\n");
}

let archive: Promise<Buffer> | undefined;
/** The tree of the Assembly of the tests, as the Orchestrator sends it: with no `images/` and no `jr2.config.ts`. */
export const treeOfTheTests = (): Promise<Buffer> => {
  archive ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), "jr2-assembly-"));
    writeAssembly(dir);
    return packFunctionTree(dir);
  })();
  return archive;
};

/** The two values that the operator copies from the Function object into the env of its pod. */
export type Given = { readonly orchestratorKey: string; readonly value: string };

export type Pod = {
  readonly port: number;
  readonly process: ChildProcess;
  readonly temporary: string;
  /** What the program wrote on its stderr. */
  log(): string;
};

/** Start the program of the pod for a key pair of its own. It ends with the test. */
export async function startPod(t: TestContext, kind: FunctionKind): Promise<KeyedPod> {
  const key = makeKeyCert();
  return { ...(await startPodOf(t, kind, { orchestratorKey: key.publicKey, value: VALUE })), key };
}

const PODS = new URL("../../../operator/testdata/function-pods.json", import.meta.url);
const CUSTODIAN = fileURLToPath(new URL("../../../custodian/", import.meta.url));
const built = new Map<string, Promise<string>>();
/** What the operator starts the program of the pod through: the real programs of packages/custodian/cmd, built one time for
 * each process of the tests. A query pod has jr2-launch, which puts jr2's seccomp filter on it (ADR-0089). */
function launchOf(kind: FunctionKind): Promise<string[]> {
  const { launch } = JSON.parse(readFileSync(PODS, "utf8")) as { launch: Record<FunctionKind, string[]> };
  const build = async (name: string): Promise<string> => {
    const out = join(mkdtempSync(join(tmpdir(), "jr2-launch-")), name);
    await promisify(execFile)("go", ["build", "-o", out, `./cmd/${name}`], { cwd: CUSTODIAN });
    return out;
  };
  return Promise.all(
    launch[kind].map((path) => {
      const name = basename(path);
      if (!built.has(name)) built.set(name, build(name));
      return built.get(name)!;
    }),
  );
}

/** Start the program of the pod with the env that the operator writes from a Function object, and through what the operator
 * starts it (packages/operator/internal/workspace/function.go). It ends with the test. */
export async function startPodOf(t: TestContext, kind: FunctionKind, given: Given): Promise<Pod> {
  const temporary = mkdtempSync(join(tmpdir(), "jr2-pod-tmp-"));
  const main = [process.execPath, fileURLToPath(new URL("./_pod-process.ts", import.meta.url))];
  const [program, ...args] = [...(await launchOf(kind)), ...main];
  const child = spawn(program!, args, {
    cwd: imageFolder(),
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      PATH: process.env.PATH,
      TMPDIR: temporary,
      [FUNCTION_ENV.kind]: kind,
      [FUNCTION_ENV.orchestratorKey]: given.orchestratorKey,
      [FUNCTION_ENV.value]: given.value,
    },
  });
  let log = "";
  const ready = new Promise<number>((resolve, reject) => {
    child.stderr.on("data", (bytes) => {
      log += bytes;
      const port = /event=ready port=(\d+)/.exec(log)?.[1];
      if (port !== undefined) resolve(Number(port));
    });
    child.on("exit", () => reject(new Error(`the pod ended: ${log}`)));
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await once(child, "exit");
  });
  return { port: await ready, process: child, temporary, log: () => log };
}

export type KeyedPod = Pod & { readonly key: KeyCert };

/** Dial the pod with a key. The Orchestrator does not trust the key of the pod, so it checks none (ADR-0058). */
export async function dial(pod: KeyedPod, own: KeyCert = pod.key): Promise<TLSSocket> {
  const socket = connect({
    host: "127.0.0.1",
    port: pod.port,
    key: own.keyPem,
    cert: own.certPem,
    rejectUnauthorized: false,
    minVersion: "TLSv1.3",
  });
  await once(socket, "secureConnect");
  socket.on("error", () => {});
  return socket;
}

export type Head<K extends FromFunction["frame"]> = Extract<FromFunction, { frame: K }>;

/** One connection of the Orchestrator, after the value came. */
export class Connection {
  readonly socket: TLSSocket;
  readonly #frames: Frame<FromFunction>[] = [];
  #wake: (() => void) | undefined;
  #fault: string | undefined;
  closed = false;
  /** What the reader of the frames refused. */
  get fault(): string | undefined {
    return this.#fault;
  }

  private constructor(socket: TLSSocket) {
    this.socket = socket;
  }

  static async open(pod: KeyedPod, kind: FunctionKind, opened: FunctionOpened = {}): Promise<Connection> {
    const socket = await dial(pod);
    const connection = new Connection(socket);
    const reader = functionFrames(kind, opened);
    let value = Buffer.alloc(0);
    const got = new Promise<string>((resolve, reject) => {
      socket.on("data", (bytes: Buffer) => {
        let rest: Uint8Array = bytes;
        if (value.length < FUNCTION_VALUE_BYTES) {
          const need = FUNCTION_VALUE_BYTES - value.length;
          value = Buffer.concat([value, bytes.subarray(0, need)]);
          rest = bytes.subarray(need);
          if (value.length === FUNCTION_VALUE_BYTES) resolve(value.toString("ascii"));
        }
        const read = reader.push(rest);
        connection.#frames.push(...read.frames);
        connection.#fault ??= read.fault?.message;
        connection.#wake?.();
      });
      socket.on("close", () => {
        connection.closed = true;
        connection.#wake?.();
        reject(new Error("the pod closed the connection"));
      });
    });
    if ((await got) !== VALUE) throw new Error("the pod gave another value");
    return connection;
  }

  send(head: ToFunction, body?: Uint8Array): void {
    this.socket.write(encodeFrame(head, body));
  }

  /** The next frame. */
  async next(): Promise<Frame<FromFunction>> {
    while (this.#frames.length === 0) {
      if (this.#fault !== undefined) throw new Error(`the pod broke the wire: ${this.#fault}`);
      if (this.closed) throw new Error("the pod closed the connection");
      await new Promise<void>((resolve) => (this.#wake = resolve));
    }
    return this.#frames.shift()!;
  }

  /** The next frame of this name. A frame of another name is a fault, but for a line of the feed, which `lines` keeps, and a
   * `taken`, which `taken` keeps. */
  async expect<K extends FromFunction["frame"]>(name: K): Promise<{ head: Head<K>; body: Uint8Array }> {
    for (;;) {
      const { head, body } = await this.next();
      if (head.frame === name) return { head: head as Head<K>, body };
      if (head.frame === "feed") this.lines.push(head.text);
      else if (head.frame === "taken") this.taken.push(head.request);
      else throw new Error(`a \`${head.frame}\` frame came, and not \`${name}\`: ${JSON.stringify(head)}`);
    }
  }
  readonly lines: string[] = [];
  readonly taken: number[] = [];

  /** The frames that came in the next `ms` milliseconds, and in no later one, but for each `taken`. */
  async within(ms: number): Promise<Frame<FromFunction>[]> {
    await new Promise((resolve) => setTimeout(resolve, ms));
    // A `taken` comes some time after its answer, and the tests of what comes next do not wait for it.
    return this.#frames.splice(0).filter(({ head }) => head.frame !== "taken");
  }

  async sendTree(): Promise<void> {
    const tar = await treeOfTheTests();
    for (let at = 0; at < tar.length; at += MAX_TREE_CHUNK_BYTES) {
      this.send({ frame: "tree" }, tar.subarray(at, at + MAX_TREE_CHUNK_BYTES));
    }
    this.send({ frame: "tree-end" });
  }

  /** The next requests, by their numbers. */
  async requests(count: number): Promise<Head<"request">[]> {
    const all: Head<"request">[] = [];
    while (all.length < count) all.push((await this.expect("request")).head);
    return all;
  }

  /** Answer a program with exit code 0 and this stdout. */
  exited(request: number, stdout = "", stderr = "", code = 0): void {
    const [out, err] = [Buffer.from(stdout), Buffer.from(stderr)];
    this.send(
      {
        frame: "answer",
        request,
        answer: { call: "program", outcome: "exited", code, stdout: out.length, stderr: err.length, cut: false },
      },
      Buffer.concat([out, err]),
    );
  }

  /** Answer a call of a Query with the output of its Effect. */
  output(request: number, output: object): void {
    this.send({ frame: "answer", request, answer: { call: "effect" } }, Buffer.from(JSON.stringify(output)));
  }

  /** The result, as its value or as its head. */
  async result(): Promise<unknown> {
    const { head, body } = await this.expect("result");
    return head.outcome === "returned" ? { value: JSON.parse(Buffer.from(body).toString("utf8")) } : head;
  }

  /** End the function, and wait until the pod closed the connection. */
  async end(): Promise<void> {
    this.send({ frame: "end" });
    if (!this.closed) await once(this.socket, "close");
  }
}

export const scriptAt = (actor: string): FunctionAddress => ({
  file: "workflows/scripts.ts",
  path: [{ actor: "body" }, { actor }],
});
export const queryAt = (actor: string): FunctionAddress => ({ file: "workflows/queries.ts", path: [{ actor }] });

let made = 0;
/** Open a connection and start a function, with the tree when the pod asks for it. It gives the connection at `started`. */
export async function begin(
  pod: KeyedPod,
  kind: FunctionKind,
  address: FunctionAddress,
  input?: unknown,
  id = `f-${++made}`,
): Promise<Connection & { id: string }> {
  const connection = await Connection.open(pod, kind);
  connection.send(startOf(kind, address, id), input === undefined ? undefined : Buffer.from(JSON.stringify(input)));
  const first = await connection.next();
  if (first.head.frame === "want-tree") {
    await connection.sendTree();
    await connection.expect("started");
  } else if (first.head.frame !== "started") throw new Error(`not started: ${JSON.stringify(first.head)}`);
  return Object.assign(connection, { id });
}

export const startOf = (kind: FunctionKind, address: FunctionAddress, id: string): ToFunction => ({
  frame: "start",
  function: id,
  kind,
  address,
  assembly: ASSEMBLY,
  ...(kind === "script" ? { cwd: "/work/app/main" } : {}),
});
