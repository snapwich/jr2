// M-2 (red-team v0.12.0): `clusterCidrsOf` must never drop a Service range (ADR-0084: "a gap in the list is an
// address of the cluster that a Sandbox could reach"). This test runs the real function.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BlockList } from "node:net";
import { CLUSTER_CIDRS_MAX, clusterCidrsOf } from "../src/converge/converged.ts";

const node = (i: number, dual: boolean) => ({
  spec: { podCIDRs: dual ? [`10.244.${i}.0/24`, `fd00:10:244:${i.toString(16)}::/64`] : [`10.244.${i}.0/24`] },
});
const SVC4 = "198.51.100.0/24"; // a Service range of public addresses: the private ranges do not cover it
const SVC6 = "2001:db8:5e::/112";

const dropped = (nodes: number, dual: boolean, services: string[][]): string[] => {
  const got = clusterCidrsOf(
    Array.from({ length: nodes }, (_, i) => node(i, dual)),
    services.map((cidrs) => ({ spec: { cidrs } })),
  );
  // A Service range is covered when its first address is inside a range of the result (the result can hold a cover).
  const list = new BlockList();
  for (const r of got) {
    const [ip, p] = r.split("/");
    list.addSubnet(ip!, Number(p), ip!.includes(":") ? "ipv6" : "ipv4");
  }
  return services.flat().filter((s) => {
    const ip = s.split("/")[0]!;
    return !list.check(ip, ip.includes(":") ? "ipv6" : "ipv4");
  });
};

test("the sweep: which node counts drop a Service range (dual-stack, one ServiceCIDR object with two ranges)", () => {
  const table: Record<number, string[]> = {};
  for (let n = 1; n <= 12; n++) table[n] = dropped(n, true, [[SVC4, SVC6]]);
  console.log("dropped by node count (dual-stack, 1 v4 + 1 v6 Service range):", JSON.stringify(table));
  for (const [n, d] of Object.entries(table)) assert.deepEqual(d, [], `${n} nodes: dropped ${d.join(", ")}`);
});

test("7 dual-stack nodes with three Service ranges", () => {
  assert.deepEqual(dropped(7, true, [[SVC4, SVC6], ["203.0.113.0/24"]]), []);
});

test("8 dual-stack nodes, IPv4 Service range only", () => {
  assert.deepEqual(dropped(8, true, [[SVC4]]), []);
});

test("single-stack: 8 nodes with 9 Service ranges", () => {
  const many = Array.from({ length: 9 }, (_, i) => [`198.51.${100 + i}.0/24`]);
  const d = dropped(8, false, many);
  console.log("single-stack 8 nodes, 9 Service ranges: dropped", JSON.stringify(d));
  assert.deepEqual(d, []);
});

test("no range of either kind is cut, and the list stays within the bound of the CRD", () => {
  for (const dual of [false, true]) {
    for (let n = 1; n <= 40; n++) {
      const nodes = Array.from({ length: n }, (_, i) => node(i, dual));
      const services = [[SVC4, SVC6], ["203.0.113.0/24"]];
      const got = clusterCidrsOf(
        nodes,
        services.map((cidrs) => ({ spec: { cidrs } })),
      );
      assert.ok(got.length <= CLUSTER_CIDRS_MAX, `${n} nodes: ${got.length} ranges`);
      const list = new BlockList();
      for (const r of got) {
        const [ip, p] = r.split("/");
        list.addSubnet(ip!, Number(p), ip!.includes(":") ? "ipv6" : "ipv4");
      }
      for (const r of [...nodes.flatMap((x) => x.spec.podCIDRs), ...services.flat()]) {
        const ip = r.split("/")[0]!;
        assert.ok(list.check(ip, ip.includes(":") ? "ipv6" : "ipv4"), `${n} nodes, dual ${dual}: ${r} is cut`);
      }
    }
  }
});
