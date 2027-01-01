// `jr2 cluster remove` (ADR-0085, ADR-0089): the Proofs of jr2's Kata go before its runtime, and its RuntimeClass and its
// name stay while a node keeps Kata. In each form, the name leaves the record before the Proofs go from each node.

import assert from "node:assert/strict";
import { test } from "node:test";
import { clusterForget, clusterRemove } from "../src/cluster-remove.ts";
import { cluster } from "../src/commands/cluster.ts";
import { KATA_NODE_LABEL, KATA_RUNTIME_CLASS } from "../src/converge/kata-install.ts";
import type { NodeObject } from "../src/converge/nodes.ts";
import { proofsOf, writeProofs, type ProofNode } from "../src/converge/proofs.ts";
import { CLUSTER_RECORD } from "../src/converge/cluster-record.ts";
import { recordProofs, takeProofs } from "../src/converge/trials.ts";
import { asKube, FakeKata, jr2Class, quiet } from "./_kata.ts";

const AT = "2026-12-26T10:00:00.000Z";
/** Nodes with Kata, a Proof of the kernel on `kata-jr2` and on `other`, and a pool label of the node's own name. */
async function proven(...names: string[]): Promise<FakeKata> {
  const k = new FakeKata(
    names.map(
      (name) =>
        ({
          metadata: {
            name,
            uid: `u-${name}`,
            resourceVersion: "1",
            labels: { [KATA_NODE_LABEL]: "true", pool: name },
          },
          status: { nodeInfo: { kernelVersion: "6.6.87" } },
        }) as unknown as NodeObject,
    ),
  );
  k.classes = [jr2Class()];
  k.clusterRecord = { version: "1", runtimeClasses: `${KATA_RUNTIME_CLASS}\nother` };
  for (const node of names) {
    const on = (runtimeClass: string) => ({ runtimeClass, requirement: "kernel", level: "own", at: AT }) as const;
    await writeProofs(
      asKube(k),
      { node, uid: `u-${node}`, kernel: "6.6.87", proven: [on(KATA_RUNTIME_CLASS), on("other")], taken: [] },
      {},
    );
  }
  return k;
}
const classes = (k: FakeKata, i = 0) => [...proofsOf(k.nodes[i] as ProofNode).keys()];
const remove = async (k: FakeKata, selector?: string) => {
  const lines: string[] = [];
  const code = await clusterRemove(asKube(k), {
    ...(selector !== undefined ? { selector } : {}),
    log: (l) => lines.push(l),
    pollMs: 0,
    now: quiet.now,
  });
  return { code, text: lines.join("\n") };
};

test("a removal takes the Proofs of jr2's RuntimeClass and its name in the record, and nothing of another one", async () => {
  const k = await proven("a", "b");
  k.cleaned = ["a", "b"];
  const { code, text } = await remove(k);
  assert.equal(code, 0, text);
  assert.deepEqual([classes(k), classes(k, 1)], [["other"], ["other"]]);
  assert.equal(k.clusterRecord!.runtimeClasses, "other");
  assert.equal(k.deletedManifests.length, 2);
});

test("-l: only the selected node loses its Proofs and its Kata; the RuntimeClass and the record's name stay for the other", async () => {
  const k = await proven("a", "b");
  k.cleaned = ["a"];
  const { code, text } = await remove(k, "pool=a");
  assert.equal(code, 0, text);
  assert.ok(k.applied.at(-1)!.includes("--nodes=a"));
  assert.deepEqual([classes(k), classes(k, 1)], [["other"], [KATA_RUNTIME_CLASS, "other"]]);
  assert.equal(k.clusterRecord!.runtimeClasses, `${KATA_RUNTIME_CLASS}\nother`);
  assert.deepEqual(k.deletedManifests, []);
  k.cleaned = ["b"];
  assert.equal((await remove(k, "pool=b")).code, 0);
  assert.equal(k.clusterRecord!.runtimeClasses, "other", "the last node takes the name with it");
  const applied = k.applied.length;
  const nothing = await remove(k, "pool=b");
  assert.equal(nothing.code, 1);
  assert.match(nothing.text, /selects no node with Kata/);
  assert.equal(k.applied.length, applied);
});

test("a cleanup that fails keeps the name in the record, has taken the Proofs, and exits 1", async () => {
  const k = await proven("a");
  k.cleanupFails = true;
  const { code } = await remove(k);
  assert.equal(code, 1);
  assert.deepEqual(classes(k), ["other"]);
  assert.match(k.clusterRecord!.runtimeClasses!, /kata-jr2/);
});

test("a Kata of another owner keeps its Proofs and its place", async () => {
  const k = await proven("a");
  k.classes = [{ metadata: { name: KATA_RUNTIME_CLASS }, handler: KATA_RUNTIME_CLASS }];
  const { code, text } = await remove(k);
  assert.equal(code, 0);
  assert.match(text, /jr2 installed no Kata/);
  assert.deepEqual(classes(k), [KATA_RUNTIME_CLASS, "other"]);
  assert.deepEqual(k.applied, []);
});

test("-l with no value or an empty one is a refusal, never a run on the whole cluster", async () => {
  const k = await proven("a");
  const io = { stdout: () => {}, stderr: () => {}, env: {}, cwd: "/", kubeAdmin: asKube(k) };
  for (const sub of ["init", "prove", "remove"]) {
    for (const args of [["-l"], ["-l", ""], ["--selector", " "]]) {
      await assert.rejects(cluster([sub, ...args], io), /-l needs a label selector/, `${sub} ${args.join(" ")}`);
    }
  }
  assert.deepEqual(k.applied, []);
});

test("a write of the record that failed after the removal is done by the next run", async () => {
  const k = await proven("a");
  k.cleaned = ["a"];
  const write = k.replace.bind(k);
  k.replace = async () => assert.fail("the API does not answer");
  const first = await remove(k);
  assert.equal(first.code, 1);
  assert.match(
    first.text,
    /could not take the name kata-jr2 out of the cluster's record and its Proofs off each node: .*Run jr2 cluster remove again/,
  );
  k.replace = write;
  k.classes = [];
  const second = await remove(k);
  assert.equal(second.code, 0, second.text);
  assert.equal(k.clusterRecord!.runtimeClasses, "other");
  assert.match(second.text, /the cluster's record names other now/);
  assert.doesNotMatch((await remove(k)).text, /names/, "a third run has nothing to say of the record");
});

test("no Proof of jr2's RuntimeClass stays when its name leaves the record: also on a node that -l did not select, and when the RuntimeClass went before", async () => {
  // `b` lost Kata's label by hand and kept its Proofs, so the removal from `a` is the one from the last node.
  const k = await proven("a", "b");
  delete k.nodes[1]!.metadata.labels![KATA_NODE_LABEL];
  k.cleaned = ["a"];
  const { code, text } = await remove(k, "pool=a");
  assert.equal(code, 0, text);
  assert.equal(k.clusterRecord!.runtimeClasses, "other");
  assert.deepEqual([classes(k), classes(k, 1)], [["other"], ["other"]]);
  // jr2 has no Kata there and the cluster has no RuntimeClass of the name.
  const gone = await proven("a");
  gone.classes = [];
  assert.equal((await remove(gone)).code, 0);
  assert.equal(gone.clusterRecord!.runtimeClasses, "other");
  assert.deepEqual(classes(gone), ["other"]);
});

/** Run `jr2 cluster remove --runtime-class`, as a person types it. */
const removeClass = async (k: FakeKata, args: string[], confirm?: (question: string) => Promise<boolean>) => {
  const err: string[] = [];
  const io = {
    stdout: () => {},
    stderr: (l: string) => void err.push(l),
    env: {},
    cwd: "/",
    kubeAdmin: Object.assign(asKube(k), { context: async () => "kind-test" }),
    ...(confirm ? { confirm } : {}),
  };
  const code = await cluster(["remove", ...args], io);
  return { code, text: err.join("\n") };
};
const labelsOf = (k: FakeKata, i = 0) =>
  Object.keys(k.nodes[i]!.metadata.labels ?? {}).filter((l) => l.includes("proof"));

test("--runtime-class: the name leaves the record, then the Proofs go from each node, and no runtime and no RuntimeClass goes", async () => {
  const k = await proven("a", "b");
  // A cordoned node, and one whose kernel changed: its label counts for no Sandbox, and the policy still reads it.
  (k.nodes[1] as { spec?: object }).spec = { unschedulable: true };
  k.nodes[1]!.status!.nodeInfo!.kernelVersion = "7.0.0";
  const order: string[] = [];
  const [patch, replace] = [k.patchMeta.bind(k), k.replace.bind(k)];
  k.patchMeta = async (o) => (order.push(`node ${o.name}`), await patch(o));
  k.replace = async (o) => (order.push("record"), await replace(o));
  const { code, text } = await removeClass(k, ["--runtime-class", "other", "--yes"]);
  assert.equal(code, 0, text);
  assert.deepEqual(order, ["record", "node a", "node b"], "the name before the Proofs");
  assert.deepEqual(classes(k), [KATA_RUNTIME_CLASS]);
  assert.deepEqual(labelsOf(k, 1), []);
  assert.equal(k.clusterRecord!.runtimeClasses, KATA_RUNTIME_CLASS);
  assert.match(text, /the cluster's record names kata-jr2 now, and each Proof of other is off each node/);
  assert.deepEqual([k.applied, k.deleted, k.deletedManifests], [[], [], []]);
  // The flag can repeat. A name that only a Proof has goes too, and a record with no name says what it means.
  const both = await proven("a");
  both.clusterRecord = { version: "1", runtimeClasses: "other" };
  const all = await removeClass(both, ["--runtime-class", "other", "--runtime-class", KATA_RUNTIME_CLASS, "--yes"]);
  assert.equal(all.code, 0, all.text);
  assert.deepEqual([both.clusterRecord, labelsOf(both)], [{ version: "1" }, []]);
  assert.match(all.text, /names no RuntimeClass now, so a Sandbox uses the cluster's default runtime/);
});

/** The end of another command's Trials: it writes the Proof of the kernel on each node, for `runtimeClass`. */
const otherCommand = async (k: FakeKata, runtimeClass: string) =>
  await recordProofs(asKube(k), {
    nodes: k.nodes,
    results: k.nodes.map((n) => ({ node: n.metadata.name, runtimeClass, requirement: "kernel", level: "own" })),
    record: { runtimeClasses: [KATA_RUNTIME_CLASS, "other"], accepted: {} },
    at: "2026-12-27T10:00:00.000Z",
  });

test("no Proof stays when another command writes its Proofs during the removal (ADR-0089)", async () => {
  // `--runtime-class`: the other command reads the record and writes when the first node lost its Proofs.
  const k = await proven("a", "b");
  const patch = k.patchMeta.bind(k);
  let wrote = false;
  k.patchMeta = async (o) => {
    const done = await patch(o);
    if (!wrote) {
      wrote = true;
      await otherCommand(k, "other");
    }
    return done;
  };
  assert.equal((await removeClass(k, ["--runtime-class", "other", "--yes"])).code, 0);
  assert.ok(wrote);
  assert.deepEqual([classes(k), classes(k, 1)], [[KATA_RUNTIME_CLASS], [KATA_RUNTIME_CLASS]]);

  // jr2's Kata, from one node and from each: the other command writes while the cleanup runs.
  for (const selector of ["pool=a", undefined]) {
    const kata = await proven("a", "b");
    kata.cleaned = selector === undefined ? ["a", "b"] : ["a"];
    const apply = kata.apply.bind(kata);
    let cleanups = 0;
    kata.apply = async (o) => {
      cleanups++;
      await otherCommand(kata, KATA_RUNTIME_CLASS);
      return await apply(o);
    };
    const { code, text } = await remove(kata, selector);
    assert.equal(code, 0, text);
    assert.equal(cleanups, 1);
    assert.deepEqual(classes(kata), ["other"], "the node that lost Kata has no Proof of it");
    assert.deepEqual(classes(kata, 1).sort(), selector === undefined ? ["other"] : [KATA_RUNTIME_CLASS, "other"]);
  }
});

test("a removal that fails takes the Proofs of each node that lost Kata, also those that another command wrote back (ADR-0089)", async () => {
  // The cleanup passes on `a` and fails on `b`, from each node and from both by name.
  for (const selector of ["fleet=x", undefined]) {
    const k = await proven("a", "b");
    for (const n of k.nodes) n.metadata.labels!.fleet = "x";
    k.cleaned = ["a"];
    k.cleanupFails = true;
    const apply = k.apply.bind(k);
    k.apply = async (o) => {
      await otherCommand(k, KATA_RUNTIME_CLASS);
      return await apply(o);
    };
    const { code } = await remove(k, selector);
    assert.equal(code, 1);
    assert.deepEqual(classes(k), ["other"], "a lost Kata");
    assert.deepEqual(classes(k, 1).sort(), [KATA_RUNTIME_CLASS, "other"], "b has Kata, and the Trial passed there");
  }
});

test("when jr2 cannot take the last Proofs off, the warning names the nodes and a command that does it, also for a cordoned node (ADR-0089)", async () => {
  const k = await proven("a", "b");
  (k.nodes[0] as { spec?: object }).spec = { unschedulable: true };
  k.cleaned = ["a"];
  const [apply, patch] = [k.apply.bind(k), k.patchMeta.bind(k)];
  k.apply = async (o) => {
    await otherCommand(k, KATA_RUNTIME_CLASS);
    await apply(o);
    k.patchMeta = async () => assert.fail("nodes is forbidden");
  };
  const first = await remove(k, "pool=a");
  assert.equal(first.code, 1);
  assert.match(
    first.text,
    /warning: jr2 could not make sure that each Proof of kata-jr2 is off a: .*Run jr2 cluster remove again.*jr2 cluster prove .*not cordoned/,
  );
  assert.deepEqual(classes(k).sort(), [KATA_RUNTIME_CLASS, "other"]);
  k.apply = apply;
  k.patchMeta = patch;
  const applied = k.applied.length;
  const again = await remove(k, "pool=a");
  assert.equal(again.code, 1);
  assert.match(again.text, /selects no node with Kata .*so jr2 removes no Kata\. No Proof of kata-jr2 is on a now/);
  assert.equal(k.applied.length, applied, "no cleanup runs");
  assert.deepEqual([classes(k), classes(k, 1)], [["other"], [KATA_RUNTIME_CLASS, "other"]]);
  // A Kata of another owner has its Proofs from the Trials there, and keeps them.
  const other = await proven("a");
  delete other.nodes[0]!.metadata.labels![KATA_NODE_LABEL];
  other.classes = [{ metadata: { name: KATA_RUNTIME_CLASS }, handler: KATA_RUNTIME_CLASS }];
  const kept = await remove(other, "pool=a");
  assert.equal(kept.code, 1);
  assert.match(kept.text, /so jr2 removes no Kata$/);
  assert.deepEqual(classes(other), [KATA_RUNTIME_CLASS, "other"]);
  assert.match((await remove(other, "pool=none")).text, /so jr2 removes no Kata$/);
});

test("the later of a removal and of a command that writes Proofs leaves none of the removed name, in each order (ADR-0089)", async () => {
  /** Run `act` one time: when the record was read, or when a node was written for the first time. */
  const once = (k: FakeKata, when: "the record is read" | "a node is written", act: () => Promise<unknown>) => {
    let ran = false;
    const run = async () => {
      if (ran) return;
      ran = true;
      await act();
    };
    if (when === "a node is written") {
      const patch = k.patchMeta.bind(k);
      k.patchMeta = async (o) => {
        const done = await patch(o);
        await run();
        return done;
      };
      return;
    }
    const list = k.listJson.bind(k);
    k.listJson = async <T>(o: Parameters<typeof list>[0]) => {
      const got = await list<T>(o);
      if (o.fieldSelector === `metadata.name=${CLUSTER_RECORD}`) await run();
      return got;
    };
  };
  for (const when of ["the record is read", "a node is written"] as const) {
    for (const had of [true, false]) {
      const k = await proven("a", "b");
      if (!had) await takeProofs(asKube(k), { nodes: k.nodes, kept: [KATA_RUNTIME_CLASS] });
      once(k, when, async () => {
        const { code, text } = await removeClass(k, ["--runtime-class", "other", "--yes"]);
        assert.equal(code, 0, text);
      });
      const now = await otherCommand(k, "other");
      const why = `${when}, ${had ? "with" : "with no"} Proof on the nodes`;
      assert.equal(k.clusterRecord!.runtimeClasses, KATA_RUNTIME_CLASS, why);
      assert.deepEqual([classes(k), classes(k, 1)], [[KATA_RUNTIME_CLASS], [KATA_RUNTIME_CLASS]], why);
      for (const r of now)
        assert.match("why" in r ? r.why : "a Proof", /does not name the RuntimeClass other now/, why);
    }
  }
  // The writer that ends with an error takes its own off too.
  const k = await proven("a", "b");
  await takeProofs(asKube(k), { nodes: k.nodes, kept: [KATA_RUNTIME_CLASS] });
  once(k, "the record is read", async () => {
    assert.equal((await removeClass(k, ["--runtime-class", "other", "--yes"])).code, 0);
  });
  const patch = k.patchMeta.bind(k);
  k.patchMeta = async (o) => {
    if (o.name === "b") throw new Error('nodes "b" is forbidden');
    return await patch(o);
  };
  await assert.rejects(otherCommand(k, "other"), /Proofs of the node b: .*forbidden/);
  assert.deepEqual(classes(k), [KATA_RUNTIME_CLASS]);
});

test("a removal reads each node at its turn, so a Proof that came after the list of the nodes goes too", async () => {
  const k = await proven("a", "b");
  const nodes = structuredClone(k.nodes);
  Object.assign(nodes[1]!.metadata, { labels: {}, annotations: {} });
  await takeProofs(asKube(k), { nodes, kept: ["other"] });
  assert.deepEqual([classes(k), classes(k, 1)], [["other"], ["other"]]);
});

test("--runtime-class no_runtime_class takes the entry of the default runtime out, and is refused as the last name (ADR-0089)", async () => {
  const k = await proven("a");
  k.clusterRecord = { version: "1", runtimeClasses: "other\nno_runtime_class" };
  const args = ["--runtime-class", "no_runtime_class", "--yes"];
  const { code, text } = await removeClass(k, args);
  assert.equal(code, 0, text);
  assert.equal(k.clusterRecord.runtimeClasses, "other");
  k.clusterRecord = { version: "1", runtimeClasses: "no_runtime_class" };
  await assert.rejects(
    removeClass(k, args),
    /would name nothing then.*uses the cluster's default runtime.*Nothing was/,
  );
  assert.equal(k.clusterRecord.runtimeClasses, "no_runtime_class");
});

test("--runtime-class: after a write of a node that fails, the next run does the rest, also when the record has no such name", async () => {
  const k = await proven("a", "b");
  const patch = k.patchMeta.bind(k);
  k.patchMeta = async (o) => {
    if (o.name === "b") throw new Error('nodes "b" is forbidden');
    return await patch(o);
  };
  await assert.rejects(
    removeClass(k, ["--runtime-class", "other", "--yes"]),
    /Proofs of the node b: .*`patch` on nodes/,
  );
  assert.equal(k.clusterRecord!.runtimeClasses, KATA_RUNTIME_CLASS);
  k.patchMeta = patch;
  assert.equal((await removeClass(k, ["--runtime-class", "other", "--yes"])).code, 0);
  assert.equal(k.clusterRecord!.runtimeClasses, KATA_RUNTIME_CLASS);
  assert.deepEqual([classes(k), classes(k, 1)], [[KATA_RUNTIME_CLASS], [KATA_RUNTIME_CLASS]]);
});

test("--runtime-class: a name that nothing has, a -l beside it, and a No change nothing; the question says what goes", async () => {
  const k = await proven("a");
  const args = ["--runtime-class", "other"];
  await assert.rejects(
    removeClass(k, [...args, "--runtime-class", "othr", "--yes"]),
    /neither the cluster's record nor a Proof on a node names othr\. The record names kata-jr2, other\. Nothing was changed/,
  );
  await assert.rejects(removeClass(k, [...args, "-l", "pool=a", "--yes"]), /takes no -l/);
  await assert.rejects(removeClass(k, [...args, "--kit-registry", "r", "--yes"]), /no --kit-registry/);
  await assert.rejects(removeClass(k, ["--runtime-class", ""]), /needs the name of a RuntimeClass/);
  const questions: string[] = [];
  const no = await removeClass(k, args, async (q) => (questions.push(q), false));
  assert.equal(no.code, 1);
  assert.match(questions[0]!, /take the RuntimeClass other out of the cluster's record .*jr2 removes no runtime/);
  assert.equal(k.clusterRecord!.runtimeClasses, `${KATA_RUNTIME_CLASS}\nother`);
  assert.deepEqual(classes(k), [KATA_RUNTIME_CLASS, "other"]);
});

test("each removal takes off its nodes also the Proofs of a RuntimeClass that the record does not name", async () => {
  const k = await proven("a");
  k.clusterRecord = { version: "1", runtimeClasses: KATA_RUNTIME_CLASS };
  k.cleaned = ["a"];
  assert.equal((await remove(k)).code, 0);
  assert.deepEqual(labelsOf(k), []);
});

test("the Proof of a query pod is of no RuntimeClass: no change of the record takes it, and no flag names it (ADR-0089)", async () => {
  const k = await proven("a");
  const change = { node: "a", uid: "u-a", kernel: "6.6.87", taken: [] };
  const query = { runtimeClass: "query_pod", requirement: "query", level: "full", at: AT } as const;
  await writeProofs(asKube(k), { ...change, proven: [query] }, {});
  const opts = { log: () => {} };
  await assert.rejects(clusterForget(asKube(k), { ...opts, runtimeClasses: ["query_pod"] }), /names query_pod/);
  await clusterForget(asKube(k), { ...opts, runtimeClasses: ["other"] });
  assert.deepEqual(classes(k).sort(), [KATA_RUNTIME_CLASS, "query_pod"]);
  // The end of a command whose Trials ran when the record named another RuntimeClass.
  const results = [{ node: "a", runtimeClass: "query_pod", requirement: "query", level: "full" }] as const;
  const now = await recordProofs(asKube(k), {
    nodes: k.nodes,
    results,
    record: { runtimeClasses: ["third"], accepted: {} },
    at: AT,
  });
  assert.deepEqual(now, results);
  assert.ok(classes(k).includes("query_pod"));
  await takeProofs(asKube(k), { nodes: k.nodes, kept: [], queryPod: true });
  assert.deepEqual(classes(k), []);
});
