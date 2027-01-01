// The kind tier's Pool whose Source reads with a Query (ADR-0017, ADR-0090). The Query reads the word of the run and one
// page of the echo server's list, and its value is the items. Each worker tells the echo a word, and ends.
//
//   drains  the word lets each read pass, so the Pool ends `drained`
//   breaks  the word makes each later read fail, so the Pool does not know if work is left: it ends `unread`

import { jr2Setup, pool, query, source } from "@jr2/orchestrator";
import { z } from "zod";
import { fact, marker, say } from "../lib/facts.ts";
import { uses } from "../lib/pages.ts";

const door = z.object({ mode: z.enum(["drains", "breaks"]), marker });
type Door = z.infer<typeof door>;
const Item = z.object({ id: z.string(), marker, word: z.string() });
type Item = z.infer<typeof Item>;

const items = query(
  async (calls, { mode, marker }) => {
    await calls.fact({ marker });
    const { value } = await calls.page({ marker, page: 2 });
    return value.items.map((id) => ({ id, marker, word: mode === "breaks" ? "broken" : "read" }));
  },
  { input: door, output: z.array(Item), uses: { fact, page: uses.page }, timeout: "2m" },
);

const worker = jr2Setup({ types: {} as { context: Item; input: Item }, actors: { say } }).createMachine({
  id: "item",
  context: ({ input }) => input,
  initial: "telling",
  states: {
    telling: {
      invoke: {
        src: "say",
        input: ({ context: { marker, word } }) => ({ marker, word }),
        onDone: "told",
      },
    },
    told: { type: "final" },
  },
  output: ({ context }) => context.word,
});

export const machine = pool(worker, {
  id: "listed",
  input: door,
  source: source<Item, Door, typeof items>({ read: items }),
  itemId: (item) => `n-${item.id}`,
  cap: 2,
});
