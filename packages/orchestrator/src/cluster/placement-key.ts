// The Orchestrator's key pair for one placement (ADR-0058, "One key pair per placement, on the
// Orchestrator's side"): the Ed25519 key pair whose seed is `HMAC-SHA256(signing key, "placement:" +
// placement)`. `placement` is the name of a Sandbox's Workspace object, or `instance` for the
// Instance Custodian.
//
// Derived, not stored: a restarted Orchestrator derives the same key pair that a live Custodian
// already verifies against, so a re-attach (ADR-0012) needs no change. The signing key never
// leaves the Orchestrator. A connection that proves the key of one placement is refused by every
// other, because each Custodian pins its own placement's public key.

import { createHmac } from "node:crypto";
import { keyCertOf, keyFromSeed, type KeyCert } from "@jr2/agent-protocol/key-cert";

/** The placement of the Instance Custodian. No Workspace object has this name (ADR-0058). */
export const INSTANCE_PLACEMENT = "instance";

/** The longest placement name: a Kubernetes object name (a DNS-1123 subdomain). */
export const MAX_PLACEMENT = 253;

/**
 * Is this a placement name: `instance`, or a Workspace object's name (a DNS-1123 subdomain)? A TLS
 * server name that is not one is refused before any key is looked up.
 */
export function isPlacement(name: string | undefined): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= MAX_PLACEMENT &&
    /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(name)
  );
}

/** The seed of a placement's key: `HMAC-SHA256(signing key, "placement:" + placement)`. */
export function placementSeed(signingKey: Buffer, placement: string): Buffer {
  return createHmac("sha256", signingKey).update(`placement:${placement}`).digest();
}

/** The derived key pairs, by signing key and placement. Bounded: one entry for each placement that
 * this process speaks to. */
const derived = new Map<string, KeyCert>();
const MAX_DERIVED = 4096;

/**
 * The Orchestrator's key pair for `placement`, and a certificate that carries it. The same signing
 * key and placement give the same key pair, in each process, at each time.
 */
export function placementKey(signingKey: Buffer, placement: string): KeyCert {
  if (!isPlacement(placement)) throw new Error(`${JSON.stringify(placement)} is not a placement's name`);
  const id = `${createHmac("sha256", signingKey).update("placement-cache").digest("base64url")}/${placement}`;
  const known = derived.get(id);
  if (known !== undefined) return known;
  const made = keyCertOf(keyFromSeed(placementSeed(signingKey, placement)));
  if (derived.size >= MAX_DERIVED) derived.delete(derived.keys().next().value as string);
  derived.set(id, made);
  return made;
}
