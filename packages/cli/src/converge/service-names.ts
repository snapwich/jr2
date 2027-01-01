// The short names of a cluster Service in what an Effector dials (ADR-0068, ADR-0071, ADR-0079,
// ADR-0084). The dial guard looks a name up as it is written, with no search list of the pod, so a
// Service named by its short name (`ops`) or by a name that ends in `.svc` (`ops.jr2.svc`) gets no
// answer, and a call there settles `unreachable`. `jr2 up` warns of each such host, and does not
// refuse: the name can be one that the cluster's DNS serves as it is. A host of two labels with no
// `.svc` gets no warning, because it can be a public name.

import { isIP } from "node:net";

import type { AnyStateMachine } from "xstate";

import { isStdioServer, partsOf, withCallsOf, type JR2Config } from "@jr2/orchestrator/internal";

/** One host that an Effector dials, with the entry that names it and the ADR of that entry. */
export type DialedName = { entry: string; host: string; adr: string };

/**
 * The full form of a short name of a cluster Service, or `undefined` when the host is no short
 * name: a single label (no dot, not an address) gets `<host>.<namespace>.svc.cluster.local`, and a
 * name that ends in `.svc` gets `<host>.cluster.local`. A trailing dot is read as no dot.
 */
export function fullServiceName(host: string): string | undefined {
  const name = host.replace(/\.+$/, "");
  if (name === "" || isIP(name.replace(/^\[(.*)\]$/, "$1")) !== 0) return undefined;
  if (!name.includes(".")) return `${name}.<namespace>.svc.cluster.local`;
  if (/\.svc$/i.test(name)) return `${name}.cluster.local`;
  return undefined;
}

/** One warning for each entry and host that is a short name of a cluster Service, each pair once. */
export function shortServiceNameWarnings(names: readonly DialedName[]): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const { entry, host, adr } of names) {
    const full = fullServiceName(host);
    const key = JSON.stringify([entry, host]);
    if (full === undefined || seen.has(key)) continue;
    seen.add(key);
    lines.push(
      `${entry}: the host "${host}" is a short name of a cluster Service — the dial guard looks a name up as it is ` +
        `written, with no search list, so a call there gets no answer; name its full form, ${full} (${adr}, ADR-0084)`,
    );
  }
  return lines;
}

/**
 * Each host that an Effector dials and that `jr2 up` can read at converge: the fixed target of each
 * http Effect and of each dispatch to another Orchestrator, in each registered Machine and each
 * Machine that it composes, and the url of each remote server of the `mcp` block, which an mcp
 * Effect calls. An Open target names no host yet; a url that does not parse is refused elsewhere.
 */
export function dialedNamesOf(
  workflows: ReadonlyArray<{ name: string; machine: AnyStateMachine }>,
  config: JR2Config | undefined,
): DialedName[] {
  const names: DialedName[] = [];
  for (const w of workflows) {
    for (const e of withCallsOf(partsOf([w.machine]).effects)) {
      if ((e.kind !== "http" && e.kind !== "dispatch") || e.target === undefined) continue;
      const where = e.path?.length ? ` (on ${e.path.map((k) => `"${k}"`).join(" → ")})` : "";
      const what = e.kind === "http" ? "http Effect" : "dispatch";
      names.push({
        entry: `workflow "${w.name}": ${what} "${e.name}"${where}`,
        host: e.target.host,
        adr: e.kind === "http" ? "ADR-0068" : "ADR-0071",
      });
    }
  }
  for (const [server, declared] of Object.entries(config?.mcp ?? {})) {
    if (isStdioServer(declared)) continue;
    let host: string;
    try {
      host = new URL(declared.url).hostname;
    } catch {
      continue;
    }
    names.push({ entry: `mcp.${server}.url`, host, adr: "ADR-0079" });
  }
  return names;
}
