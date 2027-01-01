// The Orchestrator's side of the Machine in fixtures/functions/pod/workflows/charted-scripts.ts: the same keys, in the body of a
// stand-in Workspace. It lends its Scripts to a Chart, which the test gives as text.

import assert from "node:assert/strict";
import { assign, type AnyStateMachine } from "xstate";
import { z } from "zod";
import { jr2Setup } from "../../src/authoring/setup.ts";
import { openBody } from "../../src/chart/open-body-actor.ts";
import type { OpenBodyOutput } from "../../src/authoring/open-body.ts";
import { script } from "../../src/effects/script-effect.ts";

type Ctx = { result?: OpenBodyOutput; fault?: string };
const never = async (): Promise<never> => assert.fail("the Orchestrator calls no function");
const output = z.any();
const node = z.object({ node: z.string() });

/** The name of the workflow file. */
export const CHARTED = "charted-scripts";

/** `input`: what the Chart reads as `input`. */
export function chartedMachine(ws: object, chart: string, input: object = {}): AnyStateMachine {
  const body = jr2Setup({
    types: {} as { context: Ctx },
    actors: {
      ws: ws as never,
      says: script(never, {
        output,
        input: node.extend({ text: z.any(), most: z.number().default(9) }),
      }) as never,
      waits: script(never, { output, input: node }) as never,
      ends: script(never, { output }) as never,
      pinned: script(never, { output, pin: true }) as never,
      body: openBody({
        lends: { effects: ["says", "waits", "ends", "pinned"] },
        allows: { models: [], workspace: [] },
        ceilings: { turns: 1, wallClock: "5m", transitions: 20, fanOut: 2, size: 65536 },
      }),
    },
  }).createMachine({
    id: "body",
    context: {},
    invoke: { src: "ws" },
    initial: "running",
    states: {
      running: {
        invoke: {
          id: "body",
          src: "body",
          input: { chart, node: process.execPath, ...input } as never,
          onDone: { target: "done", actions: assign({ result: ({ event }: any) => event.output }) },
          onError: { target: "done", actions: assign({ fault: ({ event }: any) => String(event.error) }) },
        },
      },
      done: { type: "final" },
    },
    output: ({ context }: { context: Ctx }) => context,
  } as never) as unknown as AnyStateMachine;
  return jr2Setup({ types: {} as { context: Ctx }, actors: { body } }).createMachine({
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
}
