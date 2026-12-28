// Which node serves which Workspace of an Instance (ADR-0089): by Docker access, and by the default ACL that a Repo Slot
// needs (ADR-0005). The Proofs are on the nodes, as `operator.manage: false` reads them.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ClusterRecord } from "../src/converge/cluster-record.ts";
import type { NodeObject, SetMember } from "../src/converge/nodes.ts";
import { proofLabel, PROOFS_ANNOTATION, type ProofKey } from "../src/converge/proofs.ts";
import { InstanceRequirements, placeWords } from "../src/converge/up-requirements.ts";
import { resolveSize } from "@jr2/orchestrator/internal";
import { asKube, FakeKata } from "./_kata.ts";

const FULL: Partial<Record<ProofKey, string>> = {
  fence: "full",
  kernel: "own",
  "node-reach": "isolated",
  limits: "full",
  privilege: "full",
  work: "full",
  docker: "full",
};
type Levels = Partial<Record<ProofKey, string | undefined>>;
/** A node with Proofs for some RuntimeClasses. `undefined` is no Proof. */
const node = (name: string, by: Record<string, Levels>): NodeObject => {
  const labels: Record<string, string> = {};
  const proofs: Record<string, Record<string, object>> = {};
  for (const [runtimeClass, over] of Object.entries(by)) {
    proofs[runtimeClass] = {};
    for (const [key, level] of Object.entries({ ...FULL, ...over })) {
      if (level === undefined) continue;
      labels[proofLabel(key as ProofKey, runtimeClass)] = level;
      proofs[runtimeClass][key] = { level, at: "2026-12-28T00:00:00.000Z" };
    }
  }
  const uid = `u-${name}`;
  const text = JSON.stringify({ version: 1, uid, kernel: "6.12.0", proofs });
  return {
    metadata: { name, uid, labels, annotations: { [PROOFS_ANNOTATION]: text } },
    status: { nodeInfo: { kernelVersion: "6.12.0" } },
  } as unknown as NodeObject;
};
const size = resolveSize(undefined, undefined);
const member = (workflow: string, kind: { docker?: true; noAcl?: true } = {}): SetMember => ({
  workflow,
  size,
  ...kind,
});

async function read(
  nodes: NodeObject[],
  members: SetMember[],
  runtimeClasses = ["rc"],
  manage = false,
  nodeSelector?: Record<string, string>,
) {
  const k = new FakeKata(nodes);
  k.classes = runtimeClasses.map((name) => ({
    metadata: { name },
    ...(nodeSelector ? { scheduling: { nodeSelector } } : {}),
  }));
  const record: ClusterRecord = { runtimeClasses, accepted: {} };
  const requirements = new InstanceRequirements(asKube(k), {
    record,
    sets: [{ nodes, excluded: [], members }],
    nodes,
    docker: members.filter((m) => m.docker).map((m) => ({ workflow: m.workflow, path: undefined })),
    manage,
    instance: "inst",
    namespace: "inst",
    log: () => {},
  });
  const refused = await requirements.readProofs();
  return { requirements, refused, text: refused.join("\n") };
}
const GROUP = { rc: { work: "group" } };

test("a node with `work` at `group` serves a Workspace that needs no default ACL, and each other one is refused with the cause", async () => {
  const bare = member("bare", { noAcl: true });
  const { refused, requirements } = await read([node("g", GROUP)], [bare]);
  assert.deepEqual(refused, []);
  assert.deepEqual(requirements.landings()[0]!.places, [{ kind: { noAcl: true }, nodes: ["g"], runtimeClass: "rc" }]);
  assert.match(
    requirements.report([]).join("\n"),
    /1 of 1 node \(group on 1\)[\s\S]*only for .*: g: work: the Proof on /,
  );

  const both = await read([node("g", GROUP)], [bare, member("slot"), member("slotted-docker", { docker: true })]);
  assert.equal(both.text.match(/^refusing:/gm)?.length, 1, both.text);
  assert.match(both.text, /proves what a Sandbox of workflow "slot", "slotted-docker" requires/);
  assert.match(both.text, /^ {2}g, with the RuntimeClass rc: work: the Proof on the node is `group`/m);
  assert.match(both.text, /^ {2}on g no lower Level helps: `\/work` there takes no default ACL/m);
  assert.doesNotMatch(both.text, /"bare"/);
});

/** Each refusal: its first line, and the others. */
const refusalsIn = (text: string) =>
  text
    .split(/^(?=refusing:)/m)
    .filter((t) => t !== "")
    .map((t) => ({ who: t.split("\n")[0]!, why: t.split("\n").slice(1).join("\n") }));

test("one refusal names each Workflow that the same causes keep off the nodes", async () => {
  const { text } = await read(
    [node("n", { rc: { fence: undefined } })],
    [member("bare", { noAcl: true }), member("slot"), member("daemon", { docker: true, noAcl: true })],
  );
  assert.equal(refusalsIn(text).length, 1, text);
  assert.match(text, /a Sandbox of workflow "bare", "slot", "daemon" requires/);
  assert.match(text, /fence: no Proof/);
});

test("each Workflow's refusal has each cause that keeps it off each node, and only the advice that helps it", async () => {
  const nodes = [node("n", { rc: { "node-reach": "no-listeners", work: "group" } })];
  const { text } = await read(nodes, [member("bare", { noAcl: true }), member("slot")], ["rc"], true);
  const [bare, slot, ...rest] = refusalsIn(text);
  assert.deepEqual(rest, []);
  assert.match(bare!.who, /workflow "bare" requires/);
  assert.match(bare!.why, /n, with the RuntimeClass rc: node reach: /);
  assert.doesNotMatch(bare!.why, /: work: /);
  assert.match(
    bare!.why,
    /`jr2 cluster accept node-reach no-listeners`.* After it, n serves only a Workspace with no Repo Slot/,
  );
  assert.match(slot!.who, /workflow "slot" requires/);
  assert.match(slot!.why, /node reach: [\s\S]*work: the Proof on the node is `group`/);
  assert.match(slot!.why, /on n no lower Level helps/);
  assert.doesNotMatch(slot!.why, /jr2 cluster accept/, "after it, jr2 up refuses this Workflow again");
});

test("a Workspace with Docker access has the causes of Docker access too, and a lower Level only where it helps", async () => {
  const daemon = member("daemon", { docker: true });
  const kernel = await read(
    [node("n", { rc: { kernel: undefined, privilege: undefined, docker: undefined } })],
    [member("slot"), daemon],
    ["rc"],
    true,
  );
  const [slot, docker] = refusalsIn(kernel.text);
  assert.match(slot!.why, /jr2 cluster accept kernel node/);
  assert.match(docker!.who, /workflow "daemon"/);
  assert.match(docker!.why, /kernel, privilege, docker: no Proof/);
  assert.doesNotMatch(docker!.why, /jr2 cluster accept/);
  assert.match(docker!.why, /Docker access has no lower Level/);
  const reach = await read([node("n", { rc: { "node-reach": undefined } })], [daemon], ["rc"], true);
  assert.match(reach.text, /jr2 cluster accept node-reach open/);
  assert.doesNotMatch(reach.text, /docker: false/, "it would change nothing");
});

test("the advice to give a kernel of its own is for a node that a Trial found with none, or for a cluster where no node was tried", async () => {
  const other = node("other", { rc: {} });
  delete other.metadata.labels!.runtime;
  const tried = node("g", GROUP);
  tried.metadata.labels!.runtime = "yes";
  const select = { runtime: "yes" };
  const slot = await read([tried, other], [member("slot")], ["rc"], true, select);
  assert.match(slot.text, /other, with the RuntimeClass rc: the node lacks the label runtime=yes/);
  assert.match(slot.text, /g, with the RuntimeClass rc: work: /);
  assert.doesNotMatch(slot.text, /gives each Sandbox a kernel of its own/);
  const none = await read([other], [member("slot")], ["rc"], true, select);
  assert.match(none.text, /gives each Sandbox a kernel of its own/);
});

test("Docker access and a default ACL on two nodes: the Workspace that needs the two is refused, and each other one lands", async () => {
  const nodes = [node("g", GROUP), node("f", { rc: { docker: undefined } })];
  const bare = member("bare", { noAcl: true });
  const daemon = member("daemon", { docker: true, noAcl: true });
  const slot = member("slot");
  const ok = await read(nodes, [bare, daemon, slot]);
  assert.deepEqual(ok.refused, []);
  const landing = ok.requirements.landings()[0]!;
  assert.deepEqual(
    [bare, daemon, slot].map((m) => landing.of(m).nodes),
    [["g", "f"], ["g"], ["f"]],
  );
  assert.deepEqual(
    landing.places.slice(1).map((p) => placeWords(p, landing.places[0]!)),
    ["a Workspace with a Repo Slot", "Docker access"],
  );
  const both = await read(nodes, [bare, daemon, slot, member("both", { docker: true })]);
  assert.equal(both.text.match(/^refusing:/gm)?.length, 1, both.text);
  assert.match(both.text, /the Docker access of workflow "both" requires/);
});

test("each kind of Workspace takes the first RuntimeClass that serves it", async () => {
  const nodes = [
    node("g", { one: { work: "group" }, two: { fence: undefined } }),
    node("f", { one: { fence: undefined }, two: {} }),
  ];
  const [bare, slot] = [member("bare", { noAcl: true }), member("slot")];
  const { refused, requirements } = await read(nodes, [bare, slot], ["one", "two"]);
  assert.deepEqual(refused, []);
  const landing = requirements.landings()[0]!;
  assert.deepEqual([landing.of(bare).runtimeClass, landing.of(slot).runtimeClass], ["one", "two"]);
});
