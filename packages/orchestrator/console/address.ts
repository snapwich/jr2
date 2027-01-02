// The page's address (ADR-0032): `/`, `/workflows/<name>`, `/workflows/<name>/runs/<runId>`, and
// `?conversation=<…>` for the conversation that the drawer shows. Pure: main.ts reads the address
// with `parseAddress` and writes it with `formatAddress`, so a link that a person copies opens the
// page that they see.
//
// The value of `conversation` is the Instance ID without its first segment, the run id, which the
// path has already.

/** What an address selects. */
export type Address = { workflow: string | null; runId: string | null; conversation: string | null };

/** One encoded path segment as text, or null for an encoding that is not correct. */
function segment(text: string | undefined): string | null {
  if (text === undefined) return null;
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

/** What `pathname` and `search` select. A path that is no page address selects nothing. */
export function parseAddress(pathname: string, search = ""): Address {
  const match = /^\/workflows\/([^/]+)(?:\/runs\/([^/]+))?\/?$/.exec(pathname);
  const workflow = segment(match?.[1]);
  const runId = workflow === null ? null : segment(match?.[2]);
  const value = runId === null ? null : new URLSearchParams(search).get("conversation");
  return { workflow, runId, conversation: value ? `${runId}/${value}` : null };
}

/** The address of a selection. The `/` of an Instance ID and of a conversation stay readable. */
export function formatAddress({ workflow, runId, conversation }: Address): string {
  if (workflow === null) return "/";
  const page = `/workflows/${encodeURIComponent(workflow)}`;
  if (runId === null) return page;
  const run = `${page}/runs/${encodeURIComponent(runId)}`;
  if (conversation === null || !conversation.startsWith(`${runId}/`)) return run;
  const value = encodeURIComponent(conversation.slice(runId.length + 1)).replaceAll("%2F", "/");
  return `${run}?conversation=${value}`;
}
