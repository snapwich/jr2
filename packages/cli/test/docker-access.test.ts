// The warning of Docker access (ADR-0085): for each workspace() with Docker access and a User Container, what
// Workspace code reaches there.

import assert from "node:assert/strict";
import test from "node:test";
import { userContainerWarnings } from "../src/converge/docker-access.ts";

test("a workspace() with Docker access and a User Container gets one warning; one with no User Container gets none (ADR-0085)", () => {
  const lines = userContainerWarnings([
    { workflow: "task", path: undefined, userContainer: true },
    { workflow: "plain", path: undefined },
    { workflow: "nested", path: ["review"], userContainer: true },
  ]);
  assert.equal(lines.length, 2);
  assert.match(
    lines[0]!,
    /^warning: docker: workflow "task" has a workspace\(\) with Docker access and a User Container: Workspace code can be root in the Sandbox's kernel and reach the files and processes of the User Container, and so the credentials of a person's session there, such as a forwarded ssh agent, which jr2 does not see \(ADR-0085, ADR-0005\)$/,
  );
  assert.match(
    lines[1]!,
    /^warning: docker: workflow "nested" \(on the Machine composed as "review"\) has a workspace\(\)/,
  );
  assert.deepEqual(userContainerWarnings([{ workflow: "plain", path: undefined }]), []);
});
