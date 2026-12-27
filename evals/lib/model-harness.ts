// Where the @model tier finds a Harness, and how it reads one (ADR-0058, ADR-0068). A Harness is the
// `harness` container of a Custodian pod: each Workspace's Custodian, named in its Workspace object's
// status, or the Instance Custodian, whose Harness serves the Menu-only Agents (ADR-0031). The tier
// reads a Harness on its wire as the Orchestrator does: mutual TLS on the Harness's port, this side
// proving the placement's key, derived from the instance's signing key, and the Harness's key the
// only one accepted. A Custodian pod runs on the node's runtime, whatever RuntimeClass a Sandbox has (ADR-0085), so
// a port-forward reaches it.

import { setTimeout as sleep } from "node:timers/promises";
import { HARNESS_TLS_PORT, placementKey, workspaceView, type WorkspaceView } from "@jr2/orchestrator/internal";
import { kubectlKube } from "@jr2/cli";
import { INSTANCE_PLACEMENT } from "@jr2/agent-protocol/wire";
import { pinnedFetch } from "@jr2/agent-protocol/pinned-tls";

/** The Instance Custodian's StatefulSet, and so its pod's name and its label `app` (ADR-0068). */
export const INSTANCE_CUSTODIAN = "jr2-instance-custodian";
/** The Instance Custodian's one pod: its `harness` container is the Instance Harness. */
export const INSTANCE_CUSTODIAN_POD = `${INSTANCE_CUSTODIAN}-0`;

/** One Harness, as the Orchestrator reaches it on its wire (ADR-0058): the Custodian pod it is a
 * container of, the placement whose key this side proves, and the Harness's own public key. */
export type HarnessAt = { pod: string; placement: string; harnessKey: string };

/** `kubectl --namespace <ns> ...`, answering stdout. */
export type Kubectl = (args: string[]) => Promise<string>;

/** The instance's signing key, read as the CLI reads the Instance token: over the kube API. */
export async function signingKeyOf(kubectl: Kubectl): Promise<Buffer> {
  const key = (await kubectl(["get", "secret", "jr2-instance", "-o", "jsonpath={.data.JR2_SIGNING_KEY}"])).trim();
  if (!key) throw new Error("the instance Secret carries no signing key");
  return Buffer.from(Buffer.from(key, "base64").toString("utf8"), "base64");
}

/** The Instance Harness: the `harness` container of the Instance Custodian's pod, at the placement
 * `instance`. Its key is the one that `jr2 up` gives the Orchestrator (ADR-0058). */
export async function instanceHarnessAt(kubectl: Kubectl): Promise<HarnessAt> {
  const env = JSON.parse(
    await kubectl(["get", "deployment/jr2-orchestrator", "-o", "jsonpath={.spec.template.spec.containers[0].env}"]),
  ) as Array<{ name: string; value?: string }>;
  const harnessKey = env.find((e) => e.name === "JR2_INSTANCE_HARNESS_KEY")?.value;
  if (!harnessKey) throw new Error("the Orchestrator is given no key of the Instance Harness (ADR-0058)");
  return { pod: INSTANCE_CUSTODIAN_POD, placement: INSTANCE_PLACEMENT, harnessKey };
}

/** The run's Workspace objects (ADR-0001), each read by the Orchestrator's own reader, the one made
 * first first. */
export async function workspacesOfRun(kubectl: Kubectl, runId: string): Promise<WorkspaceView[]> {
  const out = await kubectl([
    "get",
    "workspaces.jr2.dev",
    "-l",
    `jr2.dev/run=${runId}`,
    "--sort-by=.metadata.creationTimestamp",
    "-o",
    "json",
  ]);
  return ((JSON.parse(out) as { items?: unknown[] }).items ?? [])
    .map((o) => workspaceView(o))
    .filter((v): v is WorkspaceView => v !== undefined);
}

/** A run's Workspace, once Ready: the pod of its Sandbox, and its Harness. */
export type RunWorkspace = { sandboxPod: string; harness: HarnessAt };

/** The run's Ready Workspace (its first one), with its Sandbox's pod and its Custodian's Harness;
 * `undefined` while none is Ready. */
export async function readyWorkspaceOf(kubectl: Kubectl, runId: string): Promise<RunWorkspace | undefined> {
  for (const w of await workspacesOfRun(kubectl, runId)) {
    const pod = w.custodian.pod?.name;
    const harnessKey = w.custodian.harnessKey;
    // agent-sandbox gives the pod the Sandbox's name (ADR-0001).
    const sandboxPod = w.sandbox.pod?.name ?? w.sandbox.name;
    if (w.phase === "Ready" && pod && harnessKey && sandboxPod)
      return { sandboxPod, harness: { pod, placement: w.name, harnessKey } };
  }
  return undefined;
}

/** The run's Ready Workspace, asked for until `ms` passed; `undefined` when none became Ready. */
export async function waitReadyWorkspace(
  kubectl: Kubectl,
  runId: string,
  ms: number,
): Promise<RunWorkspace | undefined> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(2000)) {
    const ws = await readyWorkspaceOf(kubectl, runId);
    if (ws) return ws;
  }
  return undefined;
}

/**
 * A Harness's wire, held open: one port-forward to the Custodian pod's Harness port, which each
 * request uses, and a pinned mutual-TLS `fetch` over it. A request whose connection fails closes the
 * forward, and the next request opens a new one: a pod that was made again (the Instance Custodian)
 * is reached again by its name.
 */
export class HarnessWire {
  private forward: Promise<{ url: string; close: () => void }> | undefined;
  private send: Promise<typeof globalThis.fetch> | undefined;
  private closed = false;
  private readonly namespace: string;
  private readonly at: HarnessAt;
  private readonly signingKey: () => Promise<Buffer>;

  constructor(namespace: string, at: HarnessAt, signingKey: () => Promise<Buffer>) {
    this.namespace = namespace;
    this.at = at;
    this.signingKey = signingKey;
  }

  /** One request on the wire, at `path`. A transport failure rejects, and the forward is made again
   * at the next request. */
  async fetch(path: string, init: { signal?: AbortSignal } = {}): Promise<Response> {
    if (this.closed) throw new Error("the Harness wire is closed");
    this.send ??= this.signingKey().then((key) =>
      pinnedFetch({ own: placementKey(key, this.at.placement), peerKey: this.at.harnessKey }),
    );
    this.send.catch(() => (this.send = undefined));
    const forward = (this.forward ??= kubectlKube.portForward({
      namespace: this.namespace,
      pod: this.at.pod,
      port: HARNESS_TLS_PORT,
    }));
    try {
      const fetch = await this.send;
      const port = new URL((await forward).url).port;
      return await fetch(`https://127.0.0.1:${port}${path}`, init);
    } catch (err) {
      // A read that this side cut (a long-poll's bound) says nothing of the forward.
      if (!init.signal?.aborted && this.forward === forward) {
        this.forward = undefined;
        forward.then((f) => f.close()).catch(() => undefined);
      }
      throw err;
    }
  }

  close(): void {
    this.closed = true;
    this.forward?.then((f) => f.close()).catch(() => undefined);
    this.forward = undefined;
  }
}
