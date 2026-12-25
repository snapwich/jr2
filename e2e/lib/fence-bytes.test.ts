// The Fence's probe (ADR-0084): which bytes are a target's own answer.

import assert from "node:assert/strict";
import { test } from "node:test";
import { targetAnswered } from "./fence-bytes.ts";

test("no byte, and the Custodian's refusal, are no answer of the target", () => {
  assert.equal(targetAnswered(undefined), false);
  assert.equal(targetAnswered(""), false);
  assert.equal(
    targetAnswered(
      "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\njr2 custodian: 10.244.0.5 is not on the Egress list on port 80\n",
    ),
    false,
  );
});

test("any status of the target is its answer: a 404 or a 401 of the Orchestrator, not only a 2xx", () => {
  assert.equal(targetAnswered("HTTP/1.1 404 Not Found\r\ncontent-type: application/json\r\n\r\n{}"), true);
  assert.equal(targetAnswered("HTTP/1.1 401 Unauthorized\r\n\r\n"), true);
  assert.equal(targetAnswered("HTTP/1.1 200 OK\r\n\r\nok"), true);
  // A 403 that is not jr2's refusal is the target's.
  assert.equal(targetAnswered("HTTP/1.1 403 Forbidden\r\n\r\nforbidden"), true);
  // Bytes that are not HTTP (a DNS answer over TCP) are the target's.
  assert.equal(targetAnswered("\u0000\u001c\u00124\u0081\u0080"), true);
});
