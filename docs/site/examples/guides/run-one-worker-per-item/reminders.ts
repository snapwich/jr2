// workflows/reminders.ts: one comment on each open pull request that nobody changed for some days.
import { assign } from "xstate";
import { z } from "zod";
import { bearer, fail, faultOf, http, jr2Setup, passed, pool, query, retry, secret, source } from "@jr2/orchestrator";

const auth = bearer(secret("tracker-token"));

const door = z.object({ days: z.number().int().positive().describe("The days with no change.") });
const Pull = z.object({ number: z.number().int() });
type Pull = z.infer<typeof Pull>;

// #region source
// One page of the open pull requests.
const page = http({
  method: "GET",
  url: "https://tracker.example.com/api/pulls",
  auth,
  idempotent: true,
  input: z.object({ page: z.number().int() }),
  request: ({ page }) => ({ query: { state: "open", page: String(page) } }),
  output: z.object({ pulls: z.array(Pull.extend({ updated: z.string() })), next: z.number().int().nullable() }),
});

// The whole set: each page, and only the pull requests with no change. It returns the items.
const stalePulls = query(
  async (calls, { days }) => {
    const oldest = Date.now() - days * 24 * 60 * 60 * 1000;
    const stale: Pull[] = [];
    for (let next: number | null = 1; next !== null; ) {
      const input: { page: number } = { page: next };
      const { value } = await retry(() => calls.page(input));
      for (const { number, updated } of value.pulls) {
        if (Date.parse(updated) < oldest) stale.push({ number });
      }
      next = value.next;
    }
    return stale;
  },
  { input: door, output: z.array(Pull), uses: { page } },
);

// The value of the Query is the list of the items, so the Source needs no `items`.
const pulls = source<Pull, z.infer<typeof door>, typeof stalePulls>({ read: stalePulls });
// #endregion source

// #region worker
// The worker: it writes one comment. The comment is a write, so it is a state, and not a call of the Query. No text of
// the pull request goes into it, because anybody can write that text.
const reminder = jr2Setup({
  types: {} as { context: Pull & { reason?: string }; input: Pull },
  actors: {
    comment: http({
      method: "POST",
      url: "https://tracker.example.com/api/pulls",
      auth,
      input: z.object({ pull: z.number().int(), text: z.string() }),
      request: ({ pull, text }) => ({ path: [String(pull), "comments"], json: { text } }),
    }),
    fail: fail(),
  },
}).createMachine({
  id: "reminder",
  context: ({ input }) => input,
  initial: "commenting",
  states: {
    commenting: {
      invoke: {
        src: "comment",
        input: ({ context }) => ({ pull: context.number, text: "Is this pull request still necessary?" }),
        onDone: [
          { guard: ({ event }) => passed(event.output), target: "done" },
          { target: "failed", actions: assign({ reason: ({ event }) => faultOf(event.output) }) },
        ],
      },
    },
    done: { type: "final" },
    failed: {
      invoke: { src: "fail", input: ({ context }) => ({ reason: context.reason ?? "the comment was not written" }) },
    },
  },
});
// #endregion worker

// #region pool
export const machine = pool(reminder, {
  id: "reminders",
  input: door,
  source: pulls,
  itemId: (pull: Pull) => `pull-${pull.number}`,
  cap: 4,
});
// #endregion pool
