// `pnpm typecheck` is the test. This package has `declaration: true`, so the compiler must be able to name the
// type of each export here: the parts that a package of Machines can share. When no entry point of
// @jr2/orchestrator exports a type that it needs, the export is TS2742.

import { arg, basic, bearer, defineEvent, jr2Setup, open, pool, push, secret, source, text } from "@jr2/orchestrator";
import { fromPromise } from "xstate";
import { z } from "zod";

export const token = secret("tracker");
export const openToken = secret(open);
export const auth = bearer(token);
export const openAuth = bearer(openToken);
export const login = basic("jr2", token);
export const header = text`token ${token}`;
export const who = arg("who");
export const publish = push({ pin: true });

const worker = jr2Setup({ types: {} as { input: { id: string }; output: string } }).createMachine({
  initial: "done",
  states: { done: { type: "final" } },
  output: ({ event }) => event.type,
});

export const machine = pool(worker, {
  id: "tickets",
  source: source<{ id: string }>({
    next: fromPromise(async () => null),
    wake: defineEvent({ name: "changed", description: "Look again.", audience: "external", input: z.object({}) }),
  }),
  itemId: (ticket: { id: string }) => ticket.id,
  cap: 1,
});
