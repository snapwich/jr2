// The Harness's reach of `proxy` on the pod's loopback (ADR-0059) and a Repo's https url (ADR-0053):
// pure functions, each fed what a hostile Workspace object or a remote's words can hold.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fetchesOf,
  heldStandIns,
  sandboxStandIns,
  mcpTargetOf,
  modelTargetOf,
  proxyLoopbackOf,
  repoOf,
  staleOf,
  staleWarning,
  standInOf,
  targetUrl,
  type RepoFetches,
} from "../../src/provider/proxy-reach.ts";
import { repoHostFault as jr2UpRepoHostFault } from "@jr2/orchestrator/internal";
import { httpsUrlOf, repoHostFault } from "../../src/repo/repo-network.ts";

test("a Repo's https url is read as proxy and the cache read its url (ADR-0053)", () => {
  assert.equal(httpsUrlOf("https://github.com/acme/app.git"), "https://github.com/acme/app.git");
  assert.equal(httpsUrlOf("https://GitHub.com/acme/app"), "https://github.com/acme/app.git");
  assert.equal(httpsUrlOf("https://git.corp.example:8443/a/b.git"), "https://git.corp.example:8443/a/b.git");
  assert.equal(httpsUrlOf("https://git.corp.example:443/a/b"), "https://git.corp.example/a/b.git");
  assert.equal(httpsUrlOf("git@github.com:acme/app.git"), "https://github.com/acme/app.git", "scp-like ssh");
  assert.equal(httpsUrlOf("ssh://git@git.corp.example:2222/a/b.git"), "https://git.corp.example/a/b.git");
  assert.equal(httpsUrlOf("http://git.corp.example:8080/a/b"), "https://git.corp.example/a/b.git");
  for (const bad of [
    "",
    "-u",
    "file:///etc/passwd",
    "ext::sh -c id",
    "https://10.0.0.1/a/b",
    "https://github.com/a/../b",
    "https://github.com/a/b%2f",
    "https://u:p@github.com/a/b",
    "https://github.com/a/b?x=1",
    "https://github.com/",
    "https://gith ub.com/a",
    `https://github.com/${"a".repeat(600)}`,
  ]) {
    assert.throws(() => httpsUrlOf(bad), Error, bad);
  }
});

test("a Repo's url at an address, in each spelling that proxy reads as one, is refused as proxy refuses it (ADR-0084)", () => {
  for (const bad of [
    "git@127.1:acme/app.git",
    "git@2130706433:acme/app.git",
    "git@git.0x7f:acme/app.git",
    "git@svc.10:acme/app.git",
    "git@localhost:acme/app.git",
    "git@git.localhost:acme/app.git",
    "https://localhost/acme/app",
    "https://git.localhost:8443/acme/app",
    "https://127.1/acme/app",
    "https://[fd00::1]/acme/app",
    "ssh://git@10.0.0.5:2222/acme/app",
  ]) {
    assert.throws(() => httpsUrlOf(bad), /the url's host ".*" is not a DNS name/, bad);
  }
  assert.equal(httpsUrlOf("git@git-10.corp.example:acme/app.git"), "https://git-10.corp.example/acme/app.git");
});

test("the Harness's rule for a Repo's host is the rule that jr2 up applies to a bound url (ADR-0053, ADR-0084)", () => {
  for (const host of [
    "github.com",
    "git.corp.example",
    "git-10.corp.example",
    "10-0-0-5.corp.example",
    "x0x7f.example",
    "0x",
    "a.0x",
    "0xg.example",
    "127.0.0.1",
    "127.1",
    "2130706433",
    "x.0x7f",
    "svc.10",
    "fd00::1",
    "::ffff:10.0.0.5",
    "localhost",
    "git.localhost",
    "localhost.example",
    "git_host.example",
    "a..b",
    "-a.example",
    `${"a.".repeat(127)}com`,
  ]) {
    assert.equal(repoHostFault(host), jr2UpRepoHostFault(host), host);
  }
});

test("the loopback is plain HTTP to a loopback address with no path, and nothing else", () => {
  assert.equal(proxyLoopbackOf({}), "http://127.0.0.1:9080");
  assert.equal(proxyLoopbackOf({ JR2_PROXY_LOOPBACK: "http://127.0.0.1:19080/" }), "http://127.0.0.1:19080");
  for (const bad of [
    "https://127.0.0.1:9080",
    "http://10.0.0.1:9080",
    "http://a:b@127.0.0.1:1",
    "http://127.0.0.1:1/x",
    "x",
  ]) {
    assert.throws(() => proxyLoopbackOf({ JR2_PROXY_LOOPBACK: bad }), /JR2_PROXY_LOOPBACK/, bad);
  }
});

test("the Harness holds Stand-ins by name, and a target id cannot become a route of jr2's", () => {
  assert.equal(standInOf("ANTHROPIC_API_KEY"), "jr2-held-ANTHROPIC_API_KEY");
  assert.deepEqual(
    [...heldStandIns({ JR2_HELD_SECRETS: " ANTHROPIC_API_KEY, JIRA_TOKEN ,," })],
    [
      ["ANTHROPIC_API_KEY", "jr2-held-ANTHROPIC_API_KEY"],
      ["JIRA_TOKEN", "jr2-held-JIRA_TOKEN"],
    ],
  );
  assert.throws(() => heldStandIns({ JR2_HELD_SECRETS: "A=B" }), /JR2_HELD_SECRETS/);
  assert.equal(targetUrl("http://127.0.0.1:9080", modelTargetOf("anthropic")), "http://127.0.0.1:9080/model-anthropic");
  assert.equal(targetUrl("http://127.0.0.1:9080", mcpTargetOf("jira")), "http://127.0.0.1:9080/mcp-jira");
  for (const bad of ["_jr2", "a/b", "a?b", "a#b", "a%2f", "", "x".repeat(65)]) {
    assert.throws(() => targetUrl("http://127.0.0.1:9080", bad), /no id of a target/, bad);
  }
});

const entry = (count: number, results: RepoFetches["results"]): RepoFetches => ({
  slot: "app",
  url: "https://github.com/acme/app.git",
  identity: "github.com/acme/app",
  count,
  results,
});
const result = (seq: number, freshness: "fresh" | "stale", reason?: string) => ({
  seq,
  at: "2026-12-05T09:31:02Z",
  freshness,
  lastFetched: "2026-12-05T09:30:00Z",
  ...(reason ? { reason } : {}),
  status: 200,
});

test("a fetch is stale when one of its results is stale, or when none came (ADR-0053, ADR-0075)", () => {
  assert.equal(staleOf(3, entry(5, [result(3, "stale", "old"), result(4, "fresh"), result(5, "fresh")])), undefined);
  assert.match(
    staleOf(3, entry(5, [result(4, "fresh"), result(5, "stale", "fatal: no route")]))!,
    /^jr2: remote fetch failed \(fatal: no route\); serving the cache as of 2026-12-05T09:30:00Z$/,
  );
  assert.match(staleOf(5, entry(5, [result(5, "fresh")]))!, /the cache gave no word on this fetch/);
  assert.match(staleOf(0, undefined)!, /proxy keeps no fetch of this Repo/);
  const line = staleOf(0, entry(1, [result(1, "stale", "a\nb\u0007c")]))!;
  assert.doesNotMatch(line, /[\n\u0007]/, "no control character of the remote's words reaches the answer");
});

test("a fetch with more asks than proxy keeps results of, or with a count that went down, is stale (ADR-0053)", () => {
  const seq = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => result(from + i, "fresh" as const));
  assert.match(staleOf(5, entry(30, seq(15, 30)))!, /the cache's word on 9 asks of this fetch is not known/);
  assert.equal(staleOf(14, entry(30, seq(15, 30))), undefined, "each ask of the fetch has its result");
  assert.match(staleOf(7, entry(3, seq(1, 3)))!, /count of asks went down/);
  assert.match(staleWarning("x"), /^jr2: remote fetch failed \(x\); serving the cache as of no remote fetch/);
});

test("proxy's record of the fetches is checked for its shape and bounded", () => {
  const list = fetchesOf(
    JSON.stringify({
      repos: [
        { ...entry(2, [result(1, "fresh"), result(2, "stale", "x".repeat(5000))]) },
        {
          slot: "lib",
          url: "u",
          identity: "Example.com/Lib",
          count: 1,
          results: [{ seq: 9, freshness: "fresh" }, "junk"],
        },
      ],
    }),
  );
  assert.equal(list[0]!.results[1]!.reason!.length, 1024);
  assert.deepEqual(list[1]!.results, [], "a result whose seq is past the count, or out of form, is no result");
  assert.equal(repoOf(list, "other", "example.com/lib")?.slot, "lib", "by identity first, whatever the case");
  assert.equal(repoOf(list, "app")?.slot, "app", "else by slot");
  for (const bad of ["x", "{}", '{"repos":{}}', '{"repos":[{"count":-1}]}', '{"repos":[{"count":"1"}]}']) {
    assert.throws(() => fetchesOf(bad), Error, bad);
  }
});

test("the Sandbox's processes get the Stand-in of each granted secret, which JR2_HELD_SECRETS does not name (ADR-0059)", () => {
  // The operator gives a granted secret in JR2_GRANTED_SECRETS alone, because the Harness's loopback swaps only the
  // model keys and the MCP servers' secrets. Without these Stand-ins, the Harness of a Workspace stops with "the
  // workspace() grants PROBE_KEY, and the Harness holds no Stand-in for it".
  const env = { JR2_HELD_SECRETS: "JR2_PROVIDER_API_KEY", JR2_GRANTED_SECRETS: " PROBE_KEY ,," };
  assert.deepEqual(
    [...sandboxStandIns(env)],
    [
      ["JR2_PROVIDER_API_KEY", "jr2-held-JR2_PROVIDER_API_KEY"],
      ["PROBE_KEY", "jr2-held-PROBE_KEY"],
    ],
  );
  assert.deepEqual([...heldStandIns(env)], [["JR2_PROVIDER_API_KEY", "jr2-held-JR2_PROVIDER_API_KEY"]]);
  assert.throws(() => sandboxStandIns({ JR2_GRANTED_SECRETS: "A=B" }), /JR2_GRANTED_SECRETS/);
});
