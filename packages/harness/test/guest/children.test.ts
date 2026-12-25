// The Harness's children (ADR-0076, ADR-0084): a child's explicit env, the refusal of a grant with no
// Stand-in, the Harness's output folder, and the mark of a process's oom_score_adj.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  childEnv,
  grantedOf,
  runIn,
  useOutputDir,
  makeOutputDir,
  isProxyEnv,
  isReservedEnv,
  PROXY_ENV,
  RESERVED_ENV,
} from "../../src/guest/children.ts";
import { testChildren } from "../support/children.ts";

test("childEnv: the container's start env, HOME, TMPDIR and the granted Stand-ins — no JR2_* but the CPU hint, no proxy variable, never an ungranted Stand-in", () => {
  const lines: string[] = [];
  const env = childEnv(
    {
      PATH: "/usr/bin:/bin",
      // No proxy variable reaches the domain (ADR-0084): the Fence takes each connection to the
      // Custodian, whatever the image's ENV or `harness.env` says.
      HTTPS_PROXY: "http://corp-proxy:3128",
      https_proxy: "http://corp-proxy:3128",
      HTTP_PROXY: "http://elsewhere:3128",
      ALL_PROXY: "socks5://elsewhere:1080",
      // In any ASCII case: Python's urllib reads `Https_Proxy` too.
      Https_Proxy: "http://corp-proxy:3128",
      all_proxy: "socks5://elsewhere:1080",
      NO_PROXY: "localhost",
      NODE_USE_ENV_PROXY: "1",
      NODE_EXTRA_CA_CERTS: "/etc/jr2/ca/extra.crt",
      GIT_CONFIG_SYSTEM: "/opt/jr2/etc/gitconfig",
      // The CPU hint that jr2 sets in the container (ADR-0060): a Machine passes `--workers=$JR2_CPUS`.
      JR2_CPUS: "2",
      // The guest agent's own config is not a program's (ADR-0076).
      JR2_GUEST_HARNESS_VALUE: "guest-value",
      JR2_HARNESS_TOKEN_SHA256: "digest",
      JR2_HARNESS_JSON: "{}",
      JR2_GRANTED_SECRETS: "JIRA_TOKEN",
      // An image's ENV and the author's `harness.env` reach the domain (ADR-0076).
      SOME_IMAGE_VAR: "x",
      VIRTUAL_ENV: "/app/.venv",
      // A held secret's Stand-in in the start env that no grant names is withheld, by its value.
      ANTHROPIC_API_KEY: "jr2-held-ANTHROPIC_API_KEY.model",
      OTHER_NAME: "jr2-held-ANTHROPIC_API_KEY.model",
      HOME: "/start-home",
      TMPDIR: "/start-tmp",
    },
    new Map([
      ["ANTHROPIC_API_KEY", "jr2-held-ANTHROPIC_API_KEY.model"],
      ["JIRA_TOKEN", "jr2-held-JIRA_TOKEN.granted"],
    ]),
    ["JIRA_TOKEN"],
    { home: "/home/jr2", tmp: "/tmp" },
    (line) => lines.push(line),
  );
  assert.deepEqual(env, {
    PATH: "/usr/bin:/bin",
    NODE_EXTRA_CA_CERTS: "/etc/jr2/ca/extra.crt",
    GIT_CONFIG_SYSTEM: "/opt/jr2/etc/gitconfig",
    JR2_CPUS: "2",
    SOME_IMAGE_VAR: "x",
    VIRTUAL_ENV: "/app/.venv",
    HOME: "/home/jr2",
    TMPDIR: "/tmp",
    JIRA_TOKEN: "jr2-held-JIRA_TOKEN.granted",
    // An Agent's git (ADR-0080; agent-git.test.ts).
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.bareRepository",
    GIT_CONFIG_VALUE_0: "explicit",
  });
  assert.deepEqual(lines, [
    "jr2.harness action=env-dropped names=HTTPS_PROXY,https_proxy,HTTP_PROXY,ALL_PROXY,Https_Proxy,all_proxy,NO_PROXY,NODE_USE_ENV_PROXY " +
      'msg="no process of the Sandbox gets these names of the start env, because each connection of a Sandbox goes ' +
      'through the Fence to the Custodian, so a program needs no proxy setting (ADR-0084)"',
  ]);
  assert.throws(
    () => childEnv({}, new Map(), ["JIRA_TOKEN"], { home: "/h", tmp: "/t" }),
    /grants JIRA_TOKEN, and the Harness holds no Stand-in for it/,
  );
  assert.deepEqual(grantedOf(" JIRA_TOKEN, ,GH_TOKEN "), ["JIRA_TOKEN", "GH_TOKEN"]);
  assert.deepEqual(grantedOf(undefined), []);
});

// ADR-0076: pi's bash writes a long command's whole output in this process's TMPDIR, and opens it
// by its path again. So the Harness's TMPDIR is its own output folder, and the domain keeps the
// TMPDIR of the start env, whatever the image sets.
test("useOutputDir: the Harness's TMPDIR is its output folder, and the domain keeps the start env's TMPDIR", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jr2-output-dir-")));
  const output = join(root, "output");
  mkdirSync(output);
  const env: NodeJS.ProcessEnv = { TMPDIR: "/tmp" };
  useOutputDir(output, env);
  assert.equal(env.TMPDIR, output);
  const link = join(root, "link");
  symlinkSync(output, link);
  assert.throws(() => useOutputDir(link, {}), /output folder .*link is not a folder: give the `harness` container/);
  assert.throws(() => useOutputDir(join(root, "missing"), {}), /output folder .*missing is not there/);
  writeFileSync(join(root, "file"), "");
  assert.throws(() => useOutputDir(join(root, "file"), {}), /is not a folder/);
  const imageTmp = mkdtempSync(join(tmpdir(), "jr2-image-tmp-"));
  const domain = testChildren({ tmp: imageTmp });
  assert.equal(domain.env.TMPDIR, imageTmp, "the domain's TMPDIR is the image's, not the Harness's");
});

test("makeOutputDir: the output folder is made once, and never the folder above it", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jr2-harness-folder-")));
  const output = join(root, "output");
  makeOutputDir(output);
  assert.ok(lstatSync(output).isDirectory());
  assert.equal(lstatSync(output).mode & 0o777, 0o700);
  writeFileSync(join(output, "kept"), "x");
  makeOutputDir(output);
  assert.equal(readFileSync(join(output, "kept"), "utf8"), "x", "a folder that is there stays as it is");
  assert.throws(
    () => makeOutputDir(join(root, "none", "output")),
    /cannot make its output folder .*none\/output .*give the `harness` container a TMPDIR/,
  );
});

test("runIn marks a process it starts with the oom_score_adj it is given, and its children inherit it (ADR-0061)", async () => {
  const domain = testChildren();
  // The mark lands after the start; a child forked after it inherits it.
  const argv = ["sh", "-c", "sleep 0.5; cat /proc/self/oom_score_adj"];
  const marked = await runIn(domain, argv, { cwd: "/", oomScoreAdj: 1000 });
  assert.equal(marked.stdout.trim(), "1000");
  const plain = await runIn(domain, argv, { cwd: "/" });
  assert.notEqual(plain.stdout.trim(), "1000");
});

// packages/operator/testdata/reserved-env.json is the one table of jr2's own env names: the operator's
// converge and `jr2 up` refuse a Held secret's name from it too, so the Harness cannot let a Stand-in
// take a name that the domain's env, the trust or the proxy owns (ADR-0059, ADR-0084).
test("RESERVED_ENV is each name of the table, PROXY_ENV is its proxy names, and a proxy name is reserved in any ASCII case", async () => {
  const table = JSON.parse(
    await readFile(new URL("../../../operator/testdata/reserved-env.json", import.meta.url), "utf8"),
  ) as { names: Array<{ name: string; role: string }> };
  const of = (...roles: string[]) =>
    table.names
      .filter((n) => roles.includes(n.role))
      .map((n) => n.name)
      .sort();
  assert.deepEqual([...RESERVED_ENV].sort(), of("trust", "proxy", "loader", "container", "domain"));
  assert.deepEqual([...PROXY_ENV].sort(), of("proxy"));
  for (const name of RESERVED_ENV) assert.equal(isReservedEnv(name), true, name);
  for (const name of of("proxy")) {
    const mixed = name[0] + name.slice(1).toLowerCase();
    for (const form of [name, name.toLowerCase(), mixed]) {
      assert.equal(isProxyEnv(form), true, form);
      assert.equal(isReservedEnv(form), true, form);
    }
  }
  // The fold is of the proxy names alone, and of ASCII alone: `ſ` (U+017F) is not `S`.
  for (const name of ["path", "Ssl_Cert_File", "HTTPS_PROXY_2", "HTTPſ_PROXY", "MY_HTTPS_PROXY", ""]) {
    assert.equal(isReservedEnv(name), false, name);
  }
});
