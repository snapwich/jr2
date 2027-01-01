// The calls of the `queried` workflow, and a helper that its function uses: a file of the Instance beside the workflow
// file (ADR-0090). The pod of a function gets it with the tree of the Assembly.

import { bearer, http, secret, type Calls } from "@jr2/orchestrator";
import { z } from "zod";

/** The echo server of the suite (`e2e/lib/seed.ts`). */
const ECHO = "http://echo.jr2-e2e-seed.svc.cluster.local";

/** What the echo says of a call: who sent it, and the sha256 of the Authorization header that it got. */
const Sender = z.object({ from: z.string(), authorization: z.string() });

export const uses = {
  page: http({
    method: "GET",
    url: `${ECHO}/pages`,
    auth: bearer(secret("echo-token")),
    idempotent: true,
    input: z.object({ marker: z.string(), page: z.number().int() }),
    request: ({ marker, page }) => ({ path: [marker, String(page)] }),
    output: Sender.extend({ items: z.array(z.string()), next: z.number().nullable() }),
  }),
  // It answers when the step releases it, so the step reads the query pod while the function runs.
  held: http({
    method: "GET",
    url: `${ECHO}/held`,
    auth: bearer(secret("echo-token")),
    idempotent: true,
    timeout: "5m",
    input: z.object({ marker: z.string() }),
    request: ({ marker }) => ({ path: [marker] }),
    output: Sender,
  }),
  // A POST that only its author says is a read, with no secret.
  find: http({
    method: "POST",
    url: `${ECHO}/find`,
    reads: true,
    input: z.object({ marker: z.string(), text: z.string() }),
    request: ({ marker, text }) => ({ path: [marker], text }),
  }),
};

type Call = z.infer<typeof Sender>;

/** The items of each page, and what the echo said of each call. */
export async function allPages(calls: Calls<typeof uses>, marker: string): Promise<{ items: string[]; sent: Call[] }> {
  const items: string[] = [];
  const sent: Call[] = [];
  for (let page: number | null = 1; page !== null; ) {
    const got: { items: string[]; next: number | null } & Call = (await calls.page({ marker, page })).value;
    items.push(...got.items);
    sent.push({ from: got.from, authorization: got.authorization });
    page = got.next;
  }
  return { items, sent };
}
