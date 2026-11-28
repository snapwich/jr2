// A local address for a port in a pod's Harness container, for the steps that read a Harness over
// HTTP: each connection is one `kubectl exec -i` of jr2's relay in the Harness container, which joins
// its stdin and stdout to one TCP connection to the port on the pod's loopback (ADR-0009), as
// `jr2 workspace forward` does. Not `kubectl port-forward`: it enters the pod's network namespace on
// the node, and a Sandbox on a kernel of its own has that namespace in its guest (ADR-0085). An exec
// reaches the container in each Isolation case, and the Instance Harness too.

import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import { relayEntry } from "@jr2/cli";

export class PodRelay {
  private server: Server | undefined;
  private local: Promise<string> | undefined;
  private readonly children = new Set<ChildProcess>();
  private closed = false;
  private readonly namespace: string;
  private readonly pod: string;
  private readonly target: number;
  private readonly container: string;

  constructor(namespace: string, pod: string, port = 8080, container = "harness") {
    this.namespace = namespace;
    this.pod = pod;
    this.target = port;
    this.container = container;
  }

  /** The local port, as a string; the server listens on 127.0.0.1 until `close`. */
  port(): Promise<string> {
    if (this.closed) return Promise.reject(new Error("the relay is closed"));
    if (this.local) return this.local;
    const server = createServer({ allowHalfOpen: true }, (socket) => this.connect(socket));
    this.server = server;
    this.local = new Promise<string>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address === null || typeof address === "string") reject(new Error("the relay has no port"));
        else resolve(String(address.port));
      });
    });
    this.local.catch(() => {});
    return this.local;
  }

  private connect(socket: Socket): void {
    const child = spawn(
      "kubectl",
      ["--namespace", this.namespace, "exec", "-i", "-c", this.container, this.pod, "--", ...relayEntry(this.target)],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    this.children.add(child);
    child.stdin.on("error", () => undefined);
    socket.on("error", () => child.kill());
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
    child.on("close", () => {
      this.children.delete(child);
      socket.end();
    });
    child.on("error", () => socket.destroy());
    socket.on("close", () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    });
  }

  close(): void {
    this.closed = true;
    this.server?.close();
    for (const child of this.children) child.kill();
    this.children.clear();
  }
}

/** Relay a pod's port for the duration of one callback. */
export async function withPodRelay(
  namespace: string,
  pod: string,
  port: number,
  fn: (localUrl: string) => Promise<void>,
  container = "harness",
): Promise<void> {
  const relay = new PodRelay(namespace, pod, port, container);
  try {
    await fn(`http://127.0.0.1:${await relay.port()}`);
  } finally {
    relay.close();
  }
}
