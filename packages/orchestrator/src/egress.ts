// The Egress list (ADR-0084): the names that a Sandbox may reach through its Custodian, each with its
// ports. All else is refused. A name decides, and an address is never an entry.
//
// This module is the pure half that `workspace()`, `jr2 check` and `jr2 up` run, beside `heldSecretsOf`:
//
//   parseEgressList(...)   one list as the author wrote it (`egress` in `jr2.config.ts`, or a
//                          `workspace()`'s), into items, or the first refusal
//   egressWarnings(...)    the warning of each `"*"` and `*.` entry: each one is a channel out
//
// `egressFactsOf` (`packages/cli/src/converged.ts`) turns the items into the facts that `proxy` reads.

import { isIP } from "node:net";

/**
 * One entry of an Egress list. The Instance's `egress` in `jr2.config.ts` is the default list, and a
 * `workspace()` that states its own `egress` replaces it, whole. An entry is one of:
 *
 * - `"host"` or `"host:port"`: an exact DNS name. With no port, it permits ports 443 and 80.
 * - `"*.example.com"`: each name below `example.com`, for TLS and HTTP only.
 * - `"*"`: each name, for TLS and HTTP only.
 * - `{ host, port?, intercept: true }`: an exact name that the Custodian intercepts. It ends the TLS
 *   of that host, checks the `Host` header, and removes each credential header.
 *
 * An address is never an entry: a Sandbox reaches a host by its name alone. On one port, each host
 * that speaks TLS or HTTP can have an entry, and at most one host that speaks neither: `jr2 up`
 * refuses a list with two such hosts on one port. A port of the Custodian is never an entry's port.
 *
 * A host that a granted Held secret is bound to needs no entry. The list governs Workspace code
 * alone: the host of a call that jr2 itself makes needs no entry, with a secret or with none (a model
 * endpoint, an MCP server, an Effect's target). The Custodian makes those calls, and no code in the
 * Sandbox can reach such a host through them. `jr2 up` gives a warning for `"*"` and for each `*.`
 * entry, because each one is a channel out.
 *
 * The config load checks only that `egress` is a list: in-cluster `.env` is absent, so an entry that
 * reads it is empty there. A `workspace()` checks its own list when its module loads, in-cluster
 * also, so an entry there is a literal. `workspace()`, `jr2 up` and `jr2 check` refuse a bad entry:
 * `<at>[<i>] "<entry>" <problem> — an entry is "host", "host:port", "*.domain", "*", or { host, port?, intercept: true }`.
 * The problem is one of: an address (IPv4 or IPv6) or a range, a URL, a name whose last label is a
 * number (`0x7f.1`), a loopback name, a name in `jr2.internal`, or `intercept` on a wildcard.
 */
export type EgressEntry = string | EgressHost;

/** The object form of an {@link EgressEntry}: an exact name, with no port in `host`. */
export type EgressHost = {
  /** An exact DNS name. No port, no `*`, no address. */
  host: string;
  /** The one port it permits. Default: 443 and 80. */
  port?: number;
  /** `true`: the host is an Intercepted host. Default: `false`, a Tunneled host. */
  intercept?: boolean;
};

/** How an item matches a name: an exact name, each name below a domain (`*.`), or each name (`*`). */
export type EgressMatch = "name" | "below" | "any";

/** One entry, parsed: its config path, its host (lowercase, no trailing dot; the domain for
 * `below`, `*` for `any`), its ports, and whether it is intercepted. */
export type EgressItem = { at: string; host: string; match: EgressMatch; ports: number[]; intercept: boolean };

/** Why a rule of a held manifest's `egress` is there: an entry of the list (`entry`), a Held secret
 * (`held`), a secret of the Workspace's Effector (`effector`), or an SSH Repo (`repo`). */
export type EgressSource = "entry" | "held" | "effector" | "repo";

/**
 * One rule of the `egress` of a held manifest: one host and one port. `intercept` makes it an
 * Intercepted host; otherwise it is a Tunneled host. `tlsHttpOnly` marks a `below` or `any` rule.
 * No code writes a rule: `proxy` reads the Egress list from the converged facts
 * (`egressFactsOf`). Values never appear here.
 */
export type EgressRule = {
  host: string;
  port: number;
  match: EgressMatch;
  intercept: boolean;
  tlsHttpOnly?: true;
  from: EgressSource[];
};

/** A host and a port. */
export type HostPort = { host: string; port: number };

/** The ports an entry with no port permits: TLS, then HTTP. */
export const DEFAULT_EGRESS_PORTS: readonly number[] = [443, 80];

/** The domain of jr2's own names (ADR-0084). No entry can name it. */
const JR2_NAME_DOMAIN = "jr2.internal";

const ENTRY_FORMS = 'an entry is "host", "host:port", "*.domain", "*", or { host, port?, intercept: true } (ADR-0084)';

/** The refusal of an address: the same words in each place that reads a list (ADR-0084). */
const AN_ADDRESS = "is an address, and an address is never an entry: a Sandbox reaches a host by its name alone";

/**
 * Parse one Egress list, or throw the first refusal. `at` is the list's config path (`egress`,
 * `workspace(): egress`); each message names the entry by `<at>[<i>]` and says what to write. An
 * address, IPv4 or IPv6, is refused, and so is a range (ADR-0084).
 */
export function parseEgressList(at: string, list: unknown): EgressItem[] {
  if (!Array.isArray(list)) {
    throw new Error(`${at} must be a list — egress: ["api.github.com", "*.npmjs.org"]; ${ENTRY_FORMS}`);
  }
  return list.map((entry, i) => parseEntry(`${at}[${i}]`, entry));
}

function parseEntry(at: string, entry: unknown): EgressItem {
  if (typeof entry === "string") {
    const refuse = (why: string): never => {
      throw new Error(`${at} "${entry}" ${why} — ${ENTRY_FORMS}`);
    };
    if (entry === "") refuse("is empty");
    if (/\s/.test(entry)) refuse("holds a space");
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(entry))
      refuse("is a URL; write its host, and its port when it is not 443 or 80");
    if (entry.startsWith("[") || isIP(entry) === 6) refuse(AN_ADDRESS);
    if (/^[0-9.]+\/\d+$/.test(entry)) refuse(AN_ADDRESS.replace("is an address", "is a range"));
    if (/[/?#@]/.test(entry)) refuse("has a path, a query or userinfo");
    const colon = entry.lastIndexOf(":");
    const rawHost = colon < 0 ? entry : entry.slice(0, colon);
    if (rawHost.includes(":")) refuse("is not host:port");
    const port = colon < 0 ? undefined : portOf(refuse, entry.slice(colon + 1));
    return item(at, refuse, rawHost, port, false);
  }
  if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
    const shown = JSON.stringify(entry);
    const refuse = (why: string): never => {
      throw new Error(`${at} ${shown} ${why} — ${ENTRY_FORMS}`);
    };
    const keys = Object.keys(entry);
    const extra = keys.find((k) => k !== "host" && k !== "port" && k !== "intercept");
    if (extra !== undefined) refuse(`has the field ${extra}, which an entry does not have`);
    const { host, port, intercept } = entry as { host?: unknown; port?: unknown; intercept?: unknown };
    if (typeof host !== "string" || host === "") return refuse("needs a host, a string");
    if (intercept !== undefined && typeof intercept !== "boolean") refuse("has an intercept that is not true or false");
    if (isIP(host) === 6 || host.startsWith("[")) refuse(AN_ADDRESS);
    if (host.includes(":") || /[/?#@\s]/.test(host)) refuse("has a host that is not a name; put the port in port");
    if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)) {
      refuse("has a port outside 1–65535");
    }
    const parsed = item(at, refuse, host, port as number | undefined, intercept === true);
    if (parsed.intercept && parsed.match !== "name") {
      refuse("intercepts a wildcard; the Custodian intercepts an exact name, because its leaf names that host");
    }
    return parsed;
  }
  throw new Error(`${at} ${JSON.stringify(entry)} is not an entry — ${ENTRY_FORMS}`);
}

function item(
  at: string,
  refuse: (why: string) => never,
  rawHost: string,
  port: number | undefined,
  intercept: boolean,
): EgressItem {
  const lower = rawHost.toLowerCase();
  // "*." is a `*.` entry with no domain, not "*": the root's dot is removed only after this check,
  // so that a domain that is empty (an unset variable, for example) is refused and does not permit each name.
  if (lower === "*.") refuse("is not * and then a DNS name");
  const host = lower.replace(/\.$/, "");
  const ports = port === undefined ? [...DEFAULT_EGRESS_PORTS] : [port];
  if (host === "*") return { at, host, match: "any", ports, intercept };
  if (host.startsWith("*.")) {
    const domain = host.slice(2);
    if (!isDnsName(domain)) refuse("is not * and then a DNS name");
    const why = refusedName(domain);
    if (why !== undefined) refuse(why);
    return { at, host: domain, match: "below", ports, intercept };
  }
  if (host.includes("*")) refuse('holds a * that is not "*" alone or "*." at the start');
  if (isIP(host) === 4) refuse(AN_ADDRESS);
  const why = refusedName(host);
  if (why !== undefined) refuse(why);
  return { at, host, match: "name", ports, intercept };
}

/** Why a name is refused as an entry, or undefined. A name whose last label is a number (decimal,
 * or `0x` and hex) is an address to a URL parser and to `inet_aton` (`127.1`, `0x7f.1`,
 * `0x7f000001`), and no top-level domain is a number, so it is refused as an address. */
function refusedName(host: string): string | undefined {
  const last = host.slice(host.lastIndexOf(".") + 1);
  if (/^[0-9]+$/.test(last) || /^0x[0-9a-f]*$/i.test(last)) {
    return "is read as an address, because its last label is a number, and an address is never an entry";
  }
  if (!isDnsName(host)) return "is not a DNS name";
  if (host === "localhost" || host.endsWith(".localhost")) return "is a loopback name";
  if (ownName(host)) return `names ${JR2_NAME_DOMAIN}, the domain of jr2's own names`;
  return undefined;
}

/**
 * The warning of each `"*"` and `*.` entry of one parsed list (ADR-0084): each one is a channel out.
 * `"*"` lets Workspace code send what it reads to any host that speaks TLS or HTTP. A `*.` entry
 * lets it send data in the labels of a name below the domain, which the domain's owner sees.
 */
export function egressWarnings(items: readonly EgressItem[]): string[] {
  const out: string[] = [];
  for (const i of items) {
    if (i.match === "any") {
      out.push(
        `${i.at} "*" permits each name, for TLS and HTTP: Workspace code can send what it reads to any such host. ` +
          "Name the hosts instead (ADR-0084)",
      );
    } else if (i.match === "below") {
      out.push(
        `${i.at} "*.${i.host}" permits each name below ${i.host}, for TLS and HTTP: the Custodian resolves each such ` +
          `name, so the owner of ${i.host} sees each label that Workspace code puts in one. Name the hosts instead (ADR-0084)`,
      );
    }
  }
  return out;
}

/**
 * The host and port of an SSH Repo url — scp-style `git@host:path` (an IPv6 host in brackets,
 * `git@[fd00::1]:path`), `ssh://`, `git+ssh://` or `ssh+git://` — or undefined for any other url.
 * The port of `ssh://host:2222/…` is kept; else 22.
 */
export function sshHostOf(url: string): HostPort | undefined {
  const raw = url.trim();
  if (!raw.includes("://")) {
    const scp = /^(?:[^@/:[\]]+@)?(\[[^\]/@]+\]|[^:/@[\]]+):(?!\/\/)(.+)$/.exec(raw);
    return scp ? { host: scp[1]!.toLowerCase().replace(/^\[|\]$/g, ""), port: 22 } : undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (!["ssh:", "git+ssh:", "ssh+git:"].includes(parsed.protocol)) return undefined;
  if (parsed.hostname === "") return undefined;
  return { host: parsed.hostname.toLowerCase().replace(/^\[|\]$/g, ""), port: parsed.port ? Number(parsed.port) : 22 };
}

/** The host and port of an `http://` or `https://` url (80 and 443 by default), or undefined. */
export function httpHostOf(url: string): HostPort | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.hostname === "") return undefined;
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  return { host, port: parsed.port ? Number(parsed.port) : parsed.protocol === "http:" ? 80 : 443 };
}

// --- names ----------------------------------------------------------------------------------------

/** A DNS name: labels of at most 63 characters (RFC 1035), at most 253 in all. */
function isDnsName(host: string): boolean {
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(host) && host.length <= 253;
}

function ownName(host: string): boolean {
  return host === JR2_NAME_DOMAIN || host.endsWith(`.${JR2_NAME_DOMAIN}`);
}

function portOf(refuse: (why: string) => never, raw: string): number {
  if (!/^\d+$/.test(raw)) return refuse("has a port that is not a number");
  const port = Number(raw);
  if (port < 1 || port > 65535) refuse("has a port outside 1–65535");
  return port;
}
