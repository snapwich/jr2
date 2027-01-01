// The Orchestrator's key pair for one pod of a function (ADR-0058, "The pod of a function answers the Orchestrator alone"):
// the Ed25519 key pair whose seed is `HMAC-SHA256(signing key, "function:" + name)`. `name` is the name of the Function
// object, which has 128 random bits and is never used two times. So the key is the key of no placement and of no other pod,
// and a restarted Orchestrator derives it again.

import { createHmac } from "node:crypto";
import { keyCertOf, keyFromSeed, type KeyCert } from "@jr2/agent-protocol/key-cert";

/** The name of a Function object, as the CRD takes it: a DNS label that ends with `-` and 32 random hex digits. */
const FUNCTION_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?-[0-9a-f]{32}$/;

/** Is this a name that a Function object can have? */
export const isFunctionName = (name: string): boolean => name.length <= 63 && FUNCTION_NAME.test(name);

/** The seed of the key of one pod. It refuses each text that is no name of a Function object, so no party can choose what
 * the signing key signs in this domain. */
export function functionSeed(signingKey: Buffer, name: string): Buffer {
  if (!isFunctionName(name)) throw new Error(`${JSON.stringify(name)} is not the name of a Function object (ADR-0058)`);
  return createHmac("sha256", signingKey).update(`function:${name}`).digest();
}

/** The Orchestrator's key pair for the pod of the Function object `name`, and a certificate that carries it. */
export function functionKey(signingKey: Buffer, name: string): KeyCert {
  return keyCertOf(keyFromSeed(functionSeed(signingKey, name)));
}
