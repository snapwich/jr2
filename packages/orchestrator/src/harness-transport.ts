// How the Orchestrator reaches one placement's Harness (ADR-0058): one seam for every call of the
// Harness's wire. A Harness in a Custodian is dialed with mutual TLS on `HARNESS_TLS_PORT`: the
// placement's key proves this side, the Harness's key alone is accepted, and no bearer is sent.
// A placement with no pinned config takes the old path: the bearer, through the old Custodian.
// ADR-0058 names the calls that this wire carries: admit, each long-poll, abort, echo, attach and
// each leg of a Handoff; the live set, an exec of a `command` Effect and the sync go on it too.

import type { Duplex } from "node:stream";
import type { KeyCert } from "./key-cert.ts";
import { pinnedFetch } from "./pinned-tls.ts";

/** The port of a Harness in a Custodian where the Orchestrator dials it, with mutual TLS (ADR-0058). */
export const HARNESS_TLS_PORT = 8443;

/** How the Orchestrator dials a Harness in a Custodian (ADR-0058). */
export type HarnessPinned = {
  /** The placement's key pair (`placementKey`): the client certificate. */
  own: KeyCert;
  /** The public key of the placement's Harness, raw 32 bytes, base64: the only key accepted. A
   * function is read for each connection (a seam: later the status of the Workspace object). */
  harnessKey: string | (() => string | Promise<string>);
  /** Makes the TCP connection. Injectable for socket-free tests. */
  connect?: (host: string, port: number) => Duplex;
};

/** A `fetch` to a Harness over the mutual TLS of ADR-0058: one connection for each request. */
export function harnessFetch(pinned: HarnessPinned, opts: { idleMs?: number } = {}): typeof globalThis.fetch {
  return pinnedFetch({
    ...(opts.idleMs !== undefined ? { idleMs: opts.idleMs } : {}),
    own: pinned.own,
    // No key, or a value that is no key, is a `KeyRefusal` of `pinnedFetch`: a fault, not a retry.
    peerKey: pinned.harnessKey,
    ...(pinned.connect ? { connect: pinned.connect } : {}),
  });
}

/** The URL of a Harness in a Custodian: `https:` on `HARNESS_TLS_PORT`. A Harness's address that
 * is given as `http:` is the same host. */
export function harnessTlsUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.protocol === "https:") return url.toString();
  url.protocol = "https:";
  url.port = String(HARNESS_TLS_PORT);
  return url.toString();
}

/** How one client of the Harness's wire reaches its Harness: the mutual TLS when `pinned` is given,
 * otherwise the bearer. */
export type HarnessWire = {
  /** The Harness bearer of the old path (ADR-0058). Never sent when `pinned` is given. */
  token?: string;
  /** The mutual TLS of ADR-0058, for a Harness in a Custodian. */
  pinned?: HarnessPinned;
  /** Injectable for socket-free tests: it carries each call, on either path. */
  fetch?: typeof globalThis.fetch;
};

/** The base URL, the `fetch` and the headers of authentication for one client of the Harness's
 * wire. `oldFetch` is the `fetch` of the old path. On the mutual TLS the key is the credential, so
 * no `authorization` header is sent. */
export function harnessTransport(
  baseUrl: string,
  wire: HarnessWire,
  oldFetch: typeof globalThis.fetch,
  /** The idle bound of the mutual TLS: a Handoff's stream may be paused longer than the default. */
  pinnedOpts: { idleMs?: number } = {},
): { baseUrl: string; fetch: typeof globalThis.fetch; auth: Record<string, string> } {
  if (wire.pinned) {
    return { baseUrl: harnessTlsUrl(baseUrl), fetch: wire.fetch ?? harnessFetch(wire.pinned, pinnedOpts), auth: {} };
  }
  return {
    baseUrl,
    fetch: wire.fetch ?? oldFetch,
    auth: wire.token ? { authorization: `Bearer ${wire.token}` } : {},
  };
}

/** The wire of a placement as its options: the mutual TLS when the seam has a pinned config for it,
 * otherwise its bearer, otherwise nothing (the stub Harness). */
export function harnessWireOf(bearer: string | undefined, pinned: HarnessPinned | undefined): HarnessWire {
  return pinned ? { pinned } : bearer ? { token: bearer } : {};
}
