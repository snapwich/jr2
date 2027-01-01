// The kind tier's workflow of a Query (ADR-0090), with no Workspace: its function reads each page of a list from the echo
// server with a secret, sends one POST that only reads, and returns one value. The run's output has the output of the
// Query, so a step reads what the function saw.
//
//   held   the function waits in one more call, which the echo answers when the step releases it. So the step reads the
//          query pod while it is live. The step also puts the program of the Trial of a query pod (ADR-0089) in the
//          temporary folder of the pod. The function then runs it: a child of the function has the filter that
//          `jr2-launch` put on the pod, and a program that `kubectl exec` starts there does not have it

import { spawn } from "node:child_process";
import { once } from "node:events";
import { hostname, release } from "node:os";
import { createInterface } from "node:readline";
import { jr2Setup, query, type HostInjectedInput, type QueryOutput } from "@jr2/orchestrator";
import { assign } from "xstate";
import { z } from "zod";
import { allPages, uses } from "../lib/pages.ts";

const door = z.object({ mode: z.enum(["held"]), marker: z.string().regex(/^m-[a-z0-9]+$/) });
type Context = HostInjectedInput & z.infer<typeof door> & { output?: QueryOutput<unknown> };

const Tried = z.object({
  dials: z.array(z.object({ name: z.string(), answered: z.boolean() })),
  calls: z.array(z.object({ call: z.string(), result: z.string(), why: z.string().optional() })),
});

/** What a program that the function starts can do in this pod: the line of `jr2-probe function-trial`, which dials the
 * API server and makes each call that the filter must refuse. It serves a port until it is stopped. */
async function tried(): Promise<z.infer<typeof Tried>> {
  const api = { name: "api", host: process.env.KUBERNETES_SERVICE_HOST, port: 443, proto: "tcp" };
  const program = spawn("/tmp/jr2-e2e-trial", ["function-trial", JSON.stringify([api]), "8446"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    await once(program, "spawn");
    for await (const line of createInterface({ input: program.stdout })) {
      const said = /^jr2\.function-trial (.*)$/.exec(line)?.[1];
      if (said !== undefined) return Tried.parse(JSON.parse(said));
    }
    throw new Error("the program of the Trial wrote no line");
  } finally {
    program.kill();
  }
}

const tally = query(
  async (calls, { marker }) => {
    const { items, sent } = await allPages(calls, marker);
    sent.push((await calls.held({ marker })).value);
    const found = await calls.find({ marker, text: items.join("+") });
    console.log(`read ${items.length} items`);
    return {
      items,
      sent,
      found: /^body (.*)$/m.exec(found.body)?.[1] ?? "",
      pod: hostname(),
      kernel: release(),
      tried: await tried(),
    };
  },
  {
    input: door,
    output: z.object({
      items: z.array(z.string()),
      sent: z.array(z.object({ from: z.string(), authorization: z.string() })),
      found: z.string(),
      pod: z.string(),
      kernel: z.string(),
      tried: Tried,
    }),
    uses,
    timeout: "5m",
  },
);

export const machine = jr2Setup({
  types: {} as { context: Context; input: HostInjectedInput & z.infer<typeof door>; output: unknown },
  events: [],
  actors: { tally },
}).createMachine({
  id: "queried",
  input: door,
  context: ({ input }) => input,
  initial: "reading",
  states: {
    reading: {
      invoke: {
        src: "tally",
        input: ({ context: { mode, marker } }) => ({ mode, marker }),
        onDone: { target: "settled", actions: assign({ output: ({ event }) => event.output }) },
      },
    },
    settled: { type: "final" },
  },
  output: ({ context }: { context: Context }) => context.output,
});
