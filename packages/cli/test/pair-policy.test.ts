// The label keys and the form of the policies of a pair, as the operator writes them
// (`packages/operator/testdata/pair-policy.json`, which a Go test writes): the CLI's own names for the same labels, roles
// and ports agree with it (ADR-0084, ADR-0089). The labels of the pods of a function and the policy that closes them are in
// `function-pods.json` beside it (ADR-0090).

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { FUNCTION_PORT } from "@jr2/orchestrator/internal";
import {
  CLOSE_FUNCTION_PODS,
  CUSTODIAN_ORCHESTRATOR_PORTS,
  CUSTODIAN_POD_SELECTOR,
  DENY_WORKSPACE_CODE,
  LABEL_ROLE,
  LABEL_TRIAL,
  POLICY_CLOSE_FUNCTION_PODS,
} from "../src/converge/deploy.ts";
import { PAIR_PORTS, pairPolicySpecs } from "../src/converge/fence-trial.ts";
import { SANDBOX_POD_SELECTOR } from "../src/converge/live-sandboxes.ts";

type Peer = { podSelector?: { matchLabels: Record<string, string> } };
type Rule = { ports: Array<{ protocol: string; port: number }>; from?: Peer[]; to?: Peer[] };
type Policy = {
  podSelector: { matchLabels: Record<string, string> };
  policyTypes: string[];
  ingress?: Rule[];
  egress?: Rule[];
};
const file = JSON.parse(
  await readFile(new URL("../../operator/testdata/pair-policy.json", import.meta.url), "utf8"),
) as {
  labels: { pair: string; role: string; trial: string };
  roles: { sandbox: string; command: string; custodian: string };
  pair: string;
  orchestrator: Record<string, string>;
  policies: { sandbox: Policy; command: Policy; custodian: Policy };
};

test("the CLI's label keys and roles of a pair are the operator's", () => {
  const { labels, roles } = file;
  assert.ok(JSON.stringify(DENY_WORKSPACE_CODE).includes(JSON.stringify(labels.role)));
  for (const role of [roles.sandbox, roles.command]) {
    assert.ok(JSON.stringify(DENY_WORKSPACE_CODE).includes(JSON.stringify(role)), role);
  }
  assert.ok(SANDBOX_POD_SELECTOR.includes(`${labels.role}=${roles.sandbox}`), SANDBOX_POD_SELECTOR);
  assert.ok(SANDBOX_POD_SELECTOR.endsWith(`,!${labels.trial}`), "no pod of a Trial is a pair");
  assert.ok(CUSTODIAN_POD_SELECTOR.endsWith(`,!${labels.trial}`));
  assert.ok(CUSTODIAN_POD_SELECTOR.includes(`${labels.role}=${roles.custodian}`), CUSTODIAN_POD_SELECTOR);
});

test("each policy of a pair selects one role of that pair, and no pod of another pair", () => {
  for (const role of ["sandbox", "command", "custodian"] as const) {
    assert.deepEqual(file.policies[role].podSelector.matchLabels, {
      [file.labels.pair]: file.pair,
      [file.labels.role]: file.roles[role],
    });
  }
  for (const role of ["sandbox", "command"] as const) {
    assert.deepEqual([...file.policies[role].policyTypes].sort(), ["Egress", "Ingress"]);
    assert.equal(file.policies[role].ingress, undefined, "nothing dials Workspace code");
    for (const rule of file.policies[role].egress ?? []) {
      assert.deepEqual(rule.to, [{ podSelector: file.policies.custodian.podSelector }]);
    }
  }
});

test("the Custodian admits the Orchestrator at the ports that the CLI's own policy opens", () => {
  const rule = file.policies.custodian.ingress!.find((r) =>
    r.from!.some((p) =>
      Object.keys(file.orchestrator).every((k) => p.podSelector?.matchLabels[k] === file.orchestrator[k]),
    ),
  );
  assert.deepEqual(rule?.ports.map((p) => p.port).sort(), [...CUSTODIAN_ORCHESTRATOR_PORTS].sort());
});

test("the policies of the Fence's Trial have the operator's form: what enforces a live pair enforces the Trial's", () => {
  const { sandbox, custodian } = pairPolicySpecs(file.pair) as { sandbox: Policy; custodian: Policy };
  assert.deepEqual(sandbox, file.policies.sandbox);
  assert.deepEqual(custodian.podSelector, file.policies.custodian.podSelector);
  assert.deepEqual(custodian.policyTypes, file.policies.custodian.policyTypes);
  // The operator admits also the Command pods and the Orchestrator, which the Trial has not.
  assert.equal(custodian.ingress!.length, 1);
  const own = file.policies.custodian.ingress!.find((r) =>
    r.from!.some((p) => p.podSelector?.matchLabels[file.labels.role] === file.roles.sandbox),
  )!;
  assert.deepEqual(custodian.ingress![0]!.ports, own.ports);
  assert.equal(PAIR_PORTS.length, own.ports.length);
});

test("the policy that closes the pods of a function is the one of the shared file, on the port of the wire (ADR-0084, ADR-0090)", async () => {
  const shared = JSON.parse(
    await readFile(new URL("../../operator/testdata/function-pods.json", import.meta.url), "utf8"),
  ) as {
    labels: { role: string; trial: string };
    roles: Record<string, string>;
    port: number;
    policy: { name: string; spec: unknown };
  };
  assert.deepEqual(shared.labels, { role: LABEL_ROLE, trial: LABEL_TRIAL });
  assert.equal(shared.port, FUNCTION_PORT);
  assert.equal(shared.policy.name, POLICY_CLOSE_FUNCTION_PODS);
  assert.deepEqual(CLOSE_FUNCTION_PODS, shared.policy.spec);
  assert.deepEqual(CLOSE_FUNCTION_PODS.podSelector.matchExpressions[0]!.values, Object.values(shared.roles));
  // No other policy of the namespace selects such a pod, so nothing adds to what this one admits.
  const { DENY_CUSTODIAN } = await import("../src/converge/deploy.ts");
  for (const role of Object.values(shared.roles)) {
    assert.ok(!JSON.stringify([DENY_WORKSPACE_CODE, DENY_CUSTODIAN]).includes(`"${role}"`), role);
  }
});
