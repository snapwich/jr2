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
    { slot: "app", sign: true, url: "https://github.com/acme/app.git", match: "github.com/acme/", signingKey: true },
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
  assert.match(lines[0]!, /read and change each file of the pod's other containers, and stop their processes/);
  const text = lines.join("\n");
  assert.match(
    text,
    /act as each Agent of the Sandbox with the Stand-in of the control token: read each Agent's Menu, deliver its picks, and mark its notices heard, so that the Agent never gets them/,
  );
  assert.match(
    text,
    /change the Harness's record of the conversations of the Sandbox, and send entries to the record of each Agent's conversation that the Orchestrator keeps/,
  );
  assert.match(text, /spend the Stand-in of each Held secret of the Sandbox .*: "ANTHROPIC_API_KEY", "NPM_TOKEN"/);
  assert.match(
    text,
    /spend the Stand-in of each Effect secret that the Custodian holds for its Sandbox Effector, .*: "API_TOKEN"/,
  );
  assert.match(text, /read the value of each Effect secret that its Sandbox Effector holds: "DEPLOY_TOKEN"/);
  assert.match(
    text,
    /read the key of its Sandbox Effector, and with it start each Effect that the Effector holds, or stop the Effector and give the Orchestrator, in its place, an outcome of its choice for each Effect of the Effector/,
  );
  assert.match(
    text,
    /push with the push credential of the git\.credentials entry "github\.com\/acme\/", for Repo Slot "app"/,
  );
  assert.match(
    text,
    /read the signing key of the git\.credentials entry "github\.com\/acme\/", which its Sandbox Effector holds for the push of Repo Slot "app", signed or not, and sign a commit as the key's owner \(ADR-0068\)/,
  );
  assert.match(
    text,
    /push with the push credential of the git\.credentials entry that the url of the Repo Slot matches at provision, for Repo Slot "docs"/,
  );
  assert.doesNotMatch(text, /signing key .*Repo Slot "docs"/, "a push whose entries carry no signing key names none");
  // The Harness's port is reached from the Agent's own programs in each Sandbox: rootful adds no reach there.
  assert.doesNotMatch(text, /Harness's port|--network=host/);
  assert.doesNotMatch(text, /User Container/, "a Workspace with no User Container names none");
  assert.match(lines.at(-1)!, /Write docker: "rootless" on that workspace\(\) to keep the token protection\./);
  for (const line of lines.slice(1)) assert.match(line, /^ {2}/, "each line after the first is indented");
});

test("rootful Docker access names the signing key of a push that does not sign, because the Sandbox Effector holds the entry's whole push Secret (ADR-0085, ADR-0051)", () => {
  const text = rootfulWarnings([{ workflow: "task", path: [], route, access: "rootful" }], {
    held: [held([])],
    sandbox: [
      {
        ...effector,
        pushes: [
          { slot: "app", sign: false, url: "git@github.com:acme/app.git", match: "github.com/acme/", signingKey: true },
          { slot: "docs", sign: false, signingKey: true },
        ],
      },
    ],
  }).join("\n");
  assert.match(
    text,
    /read the signing key of the git\.credentials entry "github\.com\/acme\/", which its Sandbox Effector holds for the push of Repo Slot "app", signed or not/,
  );
  // A slot that the provision matches: the entry is not known at the converge, and may carry no key.
  assert.match(
    text,
    /read the signing key of the git\.credentials entry that the url of the Repo Slot matches at provision, when that entry carries one, which its Sandbox Effector holds for the push of Repo Slot "docs", signed or not/,
  );
});

test("rootful Docker access with no Held secret and no Sandbox Effector says so, and names no Effector (ADR-0085)", () => {
  const text = rootfulWarnings([{ workflow: "task", path: ["inner"], route, access: "rootful" }], {
    held: [held([])],
    sandbox: [],
  }).join("\n");
  assert.match(text, /workflow "task" \(on the Machine composed as "inner"\) has a workspace\(\) with rootful/);
  assert.match(text, /spend the Stand-in of no Held secret: the Sandbox holds none/);
  assert.doesNotMatch(text, /Sandbox Effector/);
  assert.doesNotMatch(text, /signing key/);
});

test("rootful Docker access with no plan of the Held secrets says that jr2 cannot name them, never that there are none (ADR-0085)", () => {
  const text = rootfulWarnings([{ workflow: "task", path: [], route, access: "rootful" }], {
    held: [],
    sandbox: [],
  }).join("\n");
  assert.match(
    text,
    /spend the Stand-in of each Held secret of the Sandbox at the hosts that its secret is bound to: jr2 cannot name them/,
  );
  assert.doesNotMatch(text, /holds none/);
});

test("rootful Docker access with a User Container names it and what a person's session there can hold (ADR-0085, ADR-0005)", () => {
  const text = rootfulWarnings([{ workflow: "task", path: [], route, access: "rootful", userContainer: true }], {
    held: [held([])],
    sandbox: [],
  }).join("\n");
  assert.match(
    text,
    /reach the files and processes of the User Container, and so the credentials of a person's session there, such as a forwarded ssh agent/,
  );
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
