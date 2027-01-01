// Calls and Queries that a workflow file imports: `import { assignees, related } from "../lib/tracker.ts"`.
import { z } from "zod";
import { bearer, CallError, http, mcp, query, secret, type Calls } from "@jr2/orchestrator";

const auth = bearer(secret("tracker-token"));

const Issue = z.object({ title: z.string(), owner: z.string().nullable() });
const issue = http({
  method: "GET",
  url: "https://tracker.example.com/api/issues",
  auth,
  idempotent: true,
  input: z.object({ key: z.string() }),
  request: ({ key }) => ({ path: [key] }),
  output: Issue,
});
const user = http({
  method: "GET",
  url: "https://tracker.example.com/api/users",
  auth,
  idempotent: true,
  input: z.object({ name: z.string() }),
  request: ({ name }) => ({ path: [name] }),
  output: z.object({ email: z.string() }),
});

// #region helper
const uses = { issue, user };

// A helper gets `calls`. `Calls<typeof uses>` is its type.
async function emailOf(calls: Calls<typeof uses>, key: string): Promise<string | null> {
  const { owner } = (await calls.issue({ key })).value;
  if (owner === null) return null;
  // The tracker answers 404 for a user who left. Here that is an answer, and not a failure.
  const answer = await calls.user({ name: owner }, { nothrow: [404] });
  return "value" in answer ? answer.value.email : null;
}

export const assignees = query(
  async (calls, { keys }) => {
    // At most 8 calls run at one time, and the others wait.
    const emails = await Promise.all(keys.map((key) => emailOf(calls, key)));
    return [...new Set(emails.filter((email) => email !== null))];
  },
  { input: z.object({ keys: z.array(z.string()) }), output: z.array(z.string()), uses, maxCalls: 2000 },
);
// #endregion helper

// #region reads
export const related = query(
  async (calls, { text }) => {
    const [found, pages] = await Promise.all([calls.search({ text }), calls.notes({ query: text })]);
    return { issues: found.value.keys, notes: pages.value.titles };
  },
  {
    input: z.object({ text: z.string() }),
    output: z.object({ issues: z.array(z.string()), notes: z.array(z.string()) }),
    uses: {
      // A search is a POST that changes nothing. Its definition says so, and its token can only read.
      search: http({
        method: "POST",
        url: "https://tracker.example.com/api/search",
        auth: bearer(secret("tracker-read-token")),
        reads: true,
        input: z.object({ text: z.string() }),
        request: ({ text }) => ({ json: { text, state: "open" } }),
        output: z.object({ keys: z.array(z.string()) }),
      }),
      notes: mcp.call("wiki", "search_pages", {
        reads: true,
        input: z.object({ query: z.string() }),
        output: z.object({ titles: z.array(z.string()) }),
      }),
    },
  },
);
// #endregion reads

// #region error
export const title = query(
  async (calls, { key }) => {
    try {
      return (await calls.issue({ key })).value.title;
    } catch (error) {
      // The message of a throw goes to the Machine, as the `message` of the outcome `threw`.
      if (error instanceof CallError && error.status === 403) {
        throw new Error(`the token of the tracker cannot read ${key}: ${error.body ?? "no body"}`);
      }
      throw error;
    }
  },
  { input: z.object({ key: z.string() }), output: z.string(), uses: { issue } },
);
// #endregion error
