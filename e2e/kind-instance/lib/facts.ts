// The calls of the `looked` and the `listed` workflows: one word that the echo server keeps for a run, which a step or a
// worker changes (`e2e/lib/seed.ts`).

import { http } from "@jr2/orchestrator";
import { z } from "zod";

const ECHO = "http://echo.jr2-e2e-seed.svc.cluster.local";
export const marker = z.string().regex(/^m-[a-z0-9]+$/);

/** The word of the run. The echo answers 500 for the word `broken`, so the call throws in a function. */
export const fact = http({
  method: "GET",
  url: `${ECHO}/fact`,
  idempotent: true,
  input: z.object({ marker }),
  request: ({ marker }) => ({ path: [marker] }),
  output: z.object({ fact: z.string() }),
});

/** Change the word. */
export const say = http({
  method: "POST",
  url: `${ECHO}/say`,
  input: z.object({ marker, word: z.string() }),
  request: ({ marker, word }) => ({ path: [marker, word] }),
});
