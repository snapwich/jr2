// The rig of a Script with no `pin`, with no cluster (ADR-0090): a run host with its ledger in a real store, the entry, the
// runner, the pod as a process of its own over real mutual TLS, the handler of a Script, the exec port on the mutual TLS of
// the placement, the listener of the Harness, its routes, its `ExecCalls` and real programs in a real folder. The API server
// is the suite's fake, and the two ends of the connection to the Harness are one pair in memory. A test of the CLI uses it
// too.

import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { assign, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { harnessApp } from "@jr2/harness/app";
import { orchestratorListener } from "@jr2/harness/custodian-wire";
import { ExecCalls } from "@jr2/harness/exec-calls";
import { testChildren } from "@jr2/harness/test-children";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { placementKey } from "../../src/cluster/placement-key.ts";
import { script, type ScriptOptions } from "../../src/effects/script-effect.ts";
import type { RunHostOptions } from "../../src/runs/run-host.ts";
import { defineEvent } from "../../src/turns/define-event.ts";
import { fakeWorkspace, handles } from "../_effects.ts";
import { fakeKube } from "../_fake-kube.ts";
import { functionRig } from "../_function-host.ts";
import { linkedPair } from "../_tls-pair.ts";
import { ASSEMBLY, writeAssembly } from "./_orchestrator.ts";
import { podProcesses } from "./_pod-processes.ts";

export type Ctx = { result?: unknown; fault?: string };
const never = async (): Promise<never> => assert.fail("the Orchestrator calls no function");
const leave = defineEvent({ name: "leave", input: z.object({}) });

/** A Machine with the Script of this key in its `body`, as `workspace()` makes it, so the slot has the address of the one in
 * the file of the test's Assembly. The function is that of the file. */
export const sandboxMachine = (key: string, options: Partial<ScriptOptions<z.ZodAny>> = {}): AnyStateMachine =>
  jr2Setup({ types: {} as { context: Ctx }, actors: { body: bodyOf(key, options) } }).createMachine({
    id: "outer",
    context: {},
    initial: "running",
    states: {
      running: {
        invoke: { src: "body", onDone: { target: "done", actions: assign(({ event }: any) => event.output) } },
      },
      done: {},
    },
  } as never) as unknown as AnyStateMachine;

const bodyOf = (key: string, options: Partial<ScriptOptions<z.ZodAny>>): AnyStateMachine =>
  jr2Setup({
    types: {} as { context: Ctx },
    events: [leave],
    actors: {
      ws: fakeWorkspace(handles({})),
      [key]: script(never, { output: z.any(), input: z.looseObject({}), ...options }) as never,
    },
  }).createMachine({
    id: "m",
    context: {},
    invoke: { src: "ws" },
    initial: "running",
    states: {
      running: {
        invoke: [
          { src: "gate", id: "leave" },
          {
            src: key,
            input: { node: process.execPath },
            onDone: { target: "done", actions: assign({ result: ({ event }: any) => event.output }) },
            onError: { target: "done", actions: assign({ fault: ({ event }: any) => event.error.message }) },
          },
        ],
        on: { leave: "left" },
      },
      done: { type: "final" },
      left: { type: "final" },
    },
    output: ({ context }: { context: Ctx }) => context,
  } as never) as unknown as AnyStateMachine;

/** The Harness of the Workspace `ws-1`, as its Custodian serves it. `restart`: a new process of it, which knows no call. */
function harnessOf(work: string) {
  const own = makeKeyCert();
  const orchestrator = placementKey(Buffer.alloc(32, 7), "ws-1");
  const requests: string[] = [];
  let app: ReturnType<typeof harnessApp>;
  const restart = (): void => {
    app = harnessApp({
      runSubmissionFor: () => async () => {},
      calls: new ExecCalls({ children: testChildren({ work }), workRoot: work }),
      longPollMs: 200,
    });
  };
  restart();
  const { tls } = orchestratorListener({
    own,
    orchestratorKey: orchestrator.publicKey,
    fetch: (request) => {
      requests.push(`${request.method} ${new URL(request.url).pathname}`);
      return app.fetch(request);
    },
  });
  const connect = (): Duplex => {
    const [server, client] = linkedPair();
    tls.emit("connection", server);
    return client;
  };
  return { pinned: { own: orchestrator, harnessKey: own.publicKey, connect }, requests, restart };
}

/** The connections of the Orchestrator that runs now. `of` gives its way to one other side. */
function wiresOf() {
  let now = { cut: false, open: new Set<Duplex>() };
  const of = <A extends unknown[]>(connect: (...at: A) => Duplex) => {
    const mine = now;
    return (...at: A): Duplex => {
      const wire = connect(...at);
      if (mine.cut) wire.destroy(new Error("the Orchestrator ended"));
      else mine.open.add(wire);
      return wire;
    };
  };
  /** From now nothing of the Orchestrator that runs now gets to a Harness or to a pod, as when its process ends. */
  const cutOff = (): void => {
    const old = now;
    now = { cut: false, open: new Set() };
    old.cut = true;
    for (const wire of old.open) wire.destroy();
  };
  return { of, cutOff };
}

/** `workflow`: the name of the file in the test's Assembly that has the functions of `machine`. `ports`: what the run host
 * has more. `refuse`: why the operator does not accept the take of a pod. */
export async function sandboxRig(
  t: TestContext,
  machine: AnyStateMachine,
  {
    workflow = "scripts",
    ports = {},
    refuse,
  }: { workflow?: string; ports?: Partial<RunHostOptions>; refuse?: (name: string) => string | undefined } = {},
) {
  const work = mkdtempSync(join(tmpdir(), "jr2-script-"));
  const dir = mkdtempSync(join(tmpdir(), "jr2-run-pod-"));
  const root = join(dir, ".jr2", "assemblies", ASSEMBLY);
  mkdirSync(root, { recursive: true });
  writeAssembly(root);
  const kube = fakeKube();
  const { pods, connect } = podProcesses(t, kube, undefined, refuse);
  const { pinned, ...harness } = harnessOf(work);
  const wires = wiresOf();
  // A program that a restarted Harness left waits for this file.
  t.after(() => writeFileSync(join(work, "go-on"), ""));
  // Each start of the Orchestrator reads its way to the pods one time.
  const real = {
    dir,
    kube,
    get connect() {
      return wires.of(connect);
    },
  };
  const harnessPinned = () => ({ ...pinned, connect: wires.of(pinned.connect) });
  const rig = await functionRig(t, machine, undefined, real, { harnessPinned, ...ports });
  const boot = () => {
    const next = rig.boot();
    next.host.register({ name: workflow, machine, provide: () => ({}), assembly: ASSEMBLY });
    return next;
  };
  return { ...rig, boot, pods, work, harness, cutOff: wires.cutOff };
}
