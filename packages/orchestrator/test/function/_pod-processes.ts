// The operator of the tests for the real program of the pod: one process for each Function object of the suite's fake API
// server, with the env that the operator writes from the object, and a status that the Orchestrator can dial.

import { connect, type Socket } from "node:net";
import type { TestContext } from "node:test";
import type { FunctionKind } from "../../src/effects/function-wire.ts";
import type { FakeKube } from "../_fake-kube.ts";
import { acceptedOf, provenLevels, acceptTakes } from "../_function-pod.ts";
import { startPodOf, type Given, type Pod } from "./_orchestrator.ts";

/** What a test changes of the n-th pod: the values of its env, in place of those of its object. */
export type Wrong = (n: number) => Partial<Given>;

/** `refuse`: why the operator does not accept the take of a pod. */
export function podProcesses(
  t: TestContext,
  kube: FakeKube,
  wrong: Wrong = () => ({}),
  refuse?: (name: string) => string | undefined,
) {
  const pods: Pod[] = [];
  const started: Array<Promise<void>> = [];
  let count = 0;
  acceptTakes(kube, refuse);
  kube.onWrite((plural, obj, call) => {
    if (plural !== "functions" || call.method !== "POST") return;
    const n = ++count;
    const { kind, orchestratorKey, value } = obj["spec"] as Given & { kind: FunctionKind };
    const make = async (): Promise<void> => {
      pods[n - 1] = await startPodOf(t, kind, { orchestratorKey, value, ...wrong(n) });
      const { name } = obj.metadata;
      if (kube.object("functions", name) === undefined) return;
      kube.setStatus("functions", name, {
        phase: "Running",
        pod: { name, uid: `pod-${name}`, node: "n1", ip: `10.0.0.${n}`, ready: true, containers: [] },
        levels: provenLevels(obj["spec"]),
        ...acceptedOf(kube, name),
      });
    };
    started.push(make());
  });
  t.after(() => Promise.all(started));
  /** A connection to the pod that has this address in the status of its object. */
  const dial = (ip: string): Socket => connect(pods[Number(ip.split(".").at(-1)) - 1]!.port, "127.0.0.1");
  return { pods, connect: dial };
}
