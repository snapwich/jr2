// The env of a program that the Harness starts through the guest agent (ADR-0059, ADR-0076,
// ADR-0084). `harness.env` and `harness.envFrom` reach the `harness` container of the Custodian,
// and never the Sandbox: the domain's env is made from the Sandbox container's own start env, which
// the guest agent answers (`env`), and never from the Harness process's env. So a name that the
// Harness container has, `harness.env` among them, is in no program of an Agent.

import { test } from "node:test";
import assert from "node:assert/strict";
import { runIn } from "../../src/guest/children.ts";
import { apartChildren } from "../support/children.ts";

test("the Harness sends no name of harness.env to a program that the guest agent starts; the Sandbox's own env reaches it (ADR-0059, ADR-0076)", async () => {
  // The Harness container's env: `harness.env` as the operator composes it (its `harnessEnv`).
  const harnessEnv = { E2E_HARNESS_MARK: "harness-mark-7f3a", TEAM_REGION: "eu-harness-only" };
  const before = { ...process.env };
  Object.assign(process.env, harnessEnv);
  // The Sandbox container's start env holds a name of its own: the positive control.
  const apart = await apartChildren({ env: { E2E_SANDBOX_MARK: "sandbox-mark-91c2" } });
  try {
    for (const name of Object.keys(harnessEnv)) {
      assert.equal(apart.children.env[name], undefined, `the domain's env holds ${name}`);
    }
    assert.equal(apart.children.env.E2E_SANDBOX_MARK, "sandbox-mark-91c2");
    // The program itself, as the guest agent starts it.
    const r = await runIn(apart.children, ["env"], { cwd: apart.work });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^E2E_SANDBOX_MARK=sandbox-mark-91c2$/m);
    for (const [name, value] of Object.entries(harnessEnv)) {
      assert.ok(!r.stdout.includes(name), `the program's env holds ${name}: ${r.stdout}`);
      assert.ok(!r.stdout.includes(value), `the program's env holds the value of ${name}`);
    }
  } finally {
    apart.close();
    for (const name of Object.keys(harnessEnv)) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
});
