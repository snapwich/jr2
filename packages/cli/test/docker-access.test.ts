// The warning of rootful Docker access (ADR-0085): what Workspace code can do in such a Sandbox,
// named from the placements that the converge read.

import assert from "node:assert/strict";
import test from "node:test";
import { workspaceHeldPod, type HeldPodPlan, type SandboxEffectorPlan } from "@jr2/orchestrator/internal";
import { rootfulWarnings } from "../src/docker-access.ts";

const route = [] as const;
const pod = workspaceHeldPod({ workflow: "task", route });

const held = (names: string[]): HeldPodPlan =>
  ({ pod, label: 'Workspace of workflow "task"', names, byProvider: [], egress: {} }) as unknown as HeldPodPlan;

const effector: SandboxEffectorPlan = {
  placement: "sandbox",
  pod,
  label: 'Workspace of workflow "task"',
  secrets: [{ name: "DEPLOY_TOKEN", source: { kind: "literal" } } as never],
  values: {},
  custodian: [{ name: "API_TOKEN", binding: {} as never }],
  custodianValues: {},
  targets: [],
  pushes: [
    { slot: "app", sign: true, url: "https://github.com/acme/app.git", match: "github.com/acme/" },
    { slot: "docs", sign: false },
  ],
  commands: true,
  effects: ["task/push"],
};

test("rootful Docker access: each thing that Workspace code can do, from the placements (ADR-0085)", () => {
  const lines = rootfulWarnings([{ workflow: "task", path: [], route, access: "rootful" }], {
    held: [held(["ANTHROPIC_API_KEY", "NPM_TOKEN"])],
    sandbox: [effector],
  });
  assert.match(
    lines[0]!,
    /^warning: docker: workflow "task" has a workspace\(\) with rootful Docker access, so the token protection is off in its Sandbox: .*\(ADR-0085, ADR-0076\)/,
  );
  const text = lines.join("\n");
  assert.match(text, /act as each Agent of the Sandbox, with the Stand-in of the control token/);
  assert.match(text, /spend the Stand-in of each Held secret of the Sandbox .*: "ANTHROPIC_API_KEY", "NPM_TOKEN"/);
  assert.match(
    text,
    /spend the Stand-in of each Effect secret that the Custodian holds for its Sandbox Effector, .*: "API_TOKEN"/,
  );
  assert.match(text, /read the value of each Effect secret that its Sandbox Effector holds: "DEPLOY_TOKEN"/);
  assert.match(text, /read the key of its Sandbox Effector/);
  assert.match(
    text,
    /push with the push credential of the git\.credentials entry "github\.com\/acme\/", for Repo Slot "app"/,
  );
  assert.match(
    text,
    /sign with the signing key of the git\.credentials entry "github\.com\/acme\/", for the signed push of Repo Slot "app": it can sign a commit as the key's owner \(ADR-0068\)/,
  );
  assert.match(
    text,
    /push with the push credential of the git\.credentials entry that the url of the Repo Slot matches at provision, for Repo Slot "docs"/,
  );
  assert.doesNotMatch(text, /signed push of Repo Slot "docs"/, "an unsigned push names no signing key");
  assert.match(text, /reach the Harness's port 8080 on the pod's loopback, from a container with --network=host/);
  assert.match(lines.at(-1)!, /Write docker: "rootless" on that workspace\(\) to keep the token protection\./);
  for (const line of lines.slice(1)) assert.match(line, /^ {2}/, "each line after the first is indented");
});

test("rootful Docker access with no Held secret and no Sandbox Effector says so, and names no Effector (ADR-0085)", () => {
  const text = rootfulWarnings([{ workflow: "task", path: ["inner"], route, access: "rootful" }], {
    held: [],
    sandbox: [],
  }).join("\n");
  assert.match(text, /workflow "task" \(on the Machine composed as "inner"\) has a workspace\(\) with rootful/);
  assert.match(text, /spend the Stand-in of no Held secret: the Sandbox holds none/);
  assert.doesNotMatch(text, /Sandbox Effector/);
  assert.doesNotMatch(text, /signing key/);
});

test("rootless Docker access gives no warning (ADR-0085)", () => {
  assert.deepEqual(
    rootfulWarnings([{ workflow: "task", path: [], route, access: "rootless" }], {
      held: [held(["NPM_TOKEN"])],
      sandbox: [effector],
    }),
    [],
  );
});
