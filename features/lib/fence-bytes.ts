// What the Fence's probe got back from a target that a Sandbox must not reach (ADR-0084): bytes of the target's own,
// or nothing. Only two answers mean "not reached": no byte at all (the policy dropped the connection, or nothing
// answered), and the refusal of the Custodian's `proxy`, an HTTP 403 whose body starts "jr2 custodian: ". Any other
// byte is the target's: a 404 or a 401 of the Orchestrator is an answer as much as a 200.

/** True when `bytes`, what one dial got back, hold any byte of the target's own. */
export function targetAnswered(bytes: string | undefined): boolean {
  if (bytes === undefined || bytes === "") return false;
  const head = /^HTTP\/1\.[01] 403 [^\r\n]*\r\n/.exec(bytes);
  if (head === null) return true;
  const split = bytes.indexOf("\r\n\r\n");
  return split < 0 || !bytes.slice(split + 4).startsWith("jr2 custodian: ");
}
