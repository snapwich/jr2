// The fixtures of the Orchestrator's own tests that the tests of the CLI use, so that the two real sides meet. They are out
// of the `rootDir` of this package, so they are loaded by path and have their types here.

import type { TestContext } from "node:test";
import type { AnyStateMachine } from "xstate";
import type { RunHost, SandboxPort, scriptNodeClasses } from "@jr2/orchestrator/internal";

type FunctionObject = {
  spec: { selection?: { assembly: string; nodeClass?: string }; take?: { unit: { kind: string } } };
};
type PodFunction = { ask(call: object): Promise<unknown> };

export type FunctionRig = {
  limits: { maxQueryPods: number };
  objects: Map<string, { uid: string; assembly: string }>;
  kube: {
    object(plural: string, name: string): FunctionObject | undefined;
    setStatus(plural: string, name: string, status: object): void;
  };
  written(): string[];
  boot(): {
    host: RunHost;
    functions: { keepReady(assembly: string, nodeClasses: ReturnType<typeof scriptNodeClasses>): void };
    start(name?: string): Promise<string>;
    feed: Array<{ kind: string; stage?: string }>;
  };
};

export type Fixtures = {
  FUNCTION_ASSEMBLY: string;
  fakeWorkspace(handles: unknown): never;
  handles(over: object): unknown;
  waitFor(cond: () => boolean, ms?: number): Promise<void>;
  functionRig(
    t: TestContext,
    machine: AnyStateMachine,
    pod: (n: number) => { fn: (f: PodFunction) => Promise<unknown> } | "wait",
    real?: undefined,
    ports?: { sandbox?: SandboxPort; commandPods?: unknown; effector?: () => object },
  ): Promise<FunctionRig>;
  recorder(): { handlerOf: unknown; seats: Array<{ programs(started: object): void }> };
  withHandler<T>(slot: T, handlerOf: unknown): T;
  FakeEffector: new () => { transport: unknown; full: boolean };
  FakeCommandPods: new () => { objects: Map<string, { spec: Record<string, unknown> }> };
  readyCuts: unknown;
  worktreeWith(port: unknown): never;
  sandboxRig(t: TestContext, machine: AnyStateMachine): Promise<FunctionRig & { work: string }>;
  sandboxMachine(key: string): AnyStateMachine;
};

const files = ["_commands", "_effector", "_effects", "_fixtures", "_function-host", "function/_sandbox-rig"].map(
  (name) => `test/${name}.ts`,
);
const loaded = await Promise.all(
  [...files, "src/effects/worktree.ts"].map(
    (file) => import(new URL(`../../orchestrator/${file}`, import.meta.url).href),
  ),
);
export const fixtures = Object.assign({}, ...loaded) as Fixtures;
