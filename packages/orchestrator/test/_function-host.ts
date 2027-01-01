// Test seams for a Script and a Query in a run: a run host with the real service of the functions (function-service.ts), the
// real port of the Function objects on the suite's fake API server, and the small pods of `_function-pod.ts` on loopback. A
// test gives the handler that does what the function asks for, so it needs none of the real ones.

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { AnyStateMachine } from "xstate";
import { functionTrees } from "../src/assembly/function-tree.ts";
import { kubeClient } from "../src/cluster/kube-client.ts";
import { kubeFunctions } from "../src/cluster/function-kube.ts";
import { functionEffectLogic, functionOf } from "../src/effects/function-effect.ts";
import type { FunctionAnswer, FunctionRequest } from "../src/effects/function-run.ts";
import { functionService, type FunctionServiceOptions } from "../src/effects/function-service.ts";
import type { FunctionSeat, HandlerOf } from "../src/effects/function-start.ts";
import type { QueryParts } from "../src/effects/query-effect.ts";
import type { ScriptParts } from "../src/effects/script-effect.ts";
import { RunHost, type RunFeedEvent, type RunHostOptions } from "../src/runs/run-host.ts";
import { fakeKube } from "./_fake-kube.ts";
import { podOperator, type PodOptions } from "./_function-pod.ts";
import { mkStore } from "./_fixtures.ts";

export const FUNCTION_ASSEMBLY = "0123456789ab";

/** The slot of a Script or of a Query with the handler of a test. It has the parts and the definition of `logic`. */
export function withHandler<L extends { effect: object }>(logic: L, handlerOf: HandlerOf<ScriptParts | QueryParts>): L {
  const parts = logic.effect as ScriptParts | QueryParts;
  return functionEffectLogic(parts, functionOf(logic)!, handlerOf) as unknown as L;
}

/** A handler that answers each request with `answer`, and what it saw. */
export function recorder(
  answer: (r: FunctionRequest) => FunctionAnswer | Promise<FunctionAnswer> = () => ({ refused: "no" }),
) {
  const seats: FunctionSeat[] = [];
  const asked: FunctionRequest[] = [];
  const ended: string[] = [];
  const handlerOf: HandlerOf<ScriptParts | QueryParts> = (seat) => {
    seats.push(seat);
    return {
      ask: async (r) => {
        asked.push(r);
        return answer(r);
      },
      end: async (id) => void ended.push(id),
    };
  };
  return { seats, asked, ended, handlerOf };
}

/** Write an Assembly with one file into an Instance folder, and give the folder. */
async function instanceFolder(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "jr2-functions-"));
  const root = join(dir, ".jr2", "assemblies", FUNCTION_ASSEMBLY);
  await mkdir(join(root, "workflows"), { recursive: true });
  await writeFile(join(root, "workflows", "w.ts"), "export default 1;\n");
  return dir;
}

/** What differs from a rig with the small pods: the folder of the Instance, and the way to a pod. */
type Real = {
  dir: string;
  kube: ReturnType<typeof fakeKube>;
  connect: NonNullable<FunctionServiceOptions["runner"]>["connect"];
};

/** A cluster, a store and run hosts on them. Each call of `boot` is a start of the Orchestrator. `ports`: what the run host
 * has more, as the way to a Harness, to an Effector and to the Command objects. */
export async function functionRig(
  t: TestContext,
  machine: AnyStateMachine,
  options?: (n: number, name: string) => PodOptions | "wait",
  real?: Real,
  ports: Partial<RunHostOptions> = {},
) {
  const dir = real?.dir ?? (await instanceFolder());
  const kube = real?.kube ?? fakeKube();
  const operator = real === undefined ? podOperator(kube, options) : undefined;
  t.after(() => operator?.close());
  const store = await mkStore();
  const objects = new Map([["ws-1", { uid: "uid-ws-1", assembly: FUNCTION_ASSEMBLY }]]);
  const limits = { maxQueryPods: 16, queryPodStartsPerSecond: 1000, readyScriptPods: () => 1 };
  const boot = () => {
    const functions = functionService({
      pods: kubeFunctions({
        namespace: "ns",
        client: kubeClient({ baseUrl: "http://kube", token: async () => kube.token, fetch: kube.fetch }),
        signingKey: Buffer.alloc(32, 7),
        backoffMs: 5,
        log: () => {},
      }),
      bounds: () => limits,
      tree: functionTrees(dir),
      workspaceObject: async (name) => objects.get(name),
      runner: {
        connect: real?.connect ?? operator!.connect,
        times: { dialAgain: 5, dialAgainMost: 20, dialFor: 300, podEndsWithin: 50 },
      },
    });
    t.after(() => functions.stop());
    const host = new RunHost({ store, functions, ...ports });
    host.register({ name: "w", machine, provide: () => ({}), assembly: FUNCTION_ASSEMBLY });
    const feed: RunFeedEvent[] = [];
    const start = async (name = "w"): Promise<string> => {
      const { runId } = await host.start(name);
      host.subscribe(runId, (event) => feed.push(event));
      return runId;
    };
    return { host, functions, feed, start };
  };
  /** The names of the Function objects that were written, in order. */
  const written = (): string[] => [
    ...new Set(
      kube.writes
        .filter((w) => w.method === "POST" && w.target === "functions")
        .map((w) => (w.body as { metadata: { name: string } }).metadata.name),
    ),
  ];
  return { kube, operator, store, objects, limits, boot, written };
}
