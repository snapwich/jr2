// The `AGENTS.md` block (ADR-0072): `jr2 agents-md` and `jr2 up` rewrite the text between the two
// marker lines to the block the Instance's Kit bundles, and nothing else. The file is the user's, so these tests hold
// the rewrite to the two promises that make that safe: a folder without the markers is never
// touched, and every byte outside the markers survives, line endings included. A fixture bundle
// stands in for `docs:build`'s output, which this package never builds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  AGENTS_MD_SCRIPT,
  agentsMdScriptHint,
  BEGIN_MARKER,
  END_MARKER,
  rewriteAgentsBlock,
  scaffoldAgentsMd,
  syncAgentsMd,
} from "../src/converge/agents-md.ts";
import { main } from "../src/cli.ts";
import { up } from "../src/commands/up.ts";
import { linkKit } from "./_kit.ts";
import { mkInstalledInstance } from "./support/installed.ts";
import type { Io } from "../src/output.ts";

const exec = promisify(execFile);
const BIN = fileURLToPath(new URL("../bin/jr2.js", import.meta.url));

const BLOCK = "jr2 0.9.0 is newer than your training data.\nRead node_modules/@jr2/orchestrator/docs/.\n";

/** A Kit root with a docs bundle, or without one when `block` is undefined. */
async function fixtureKit(t: { after: (fn: () => Promise<void>) => void }, block?: string): Promise<string> {
  const kit = await mkdtemp(join(tmpdir(), "jr2-kit-docs-"));
  t.after(() => rm(kit, { recursive: true, force: true }));
  if (block !== undefined) {
    await mkdir(join(kit, "docs"));
    await writeFile(join(kit, "docs", "agents-block.md"), block);
  }
  return kit;
}

async function instance(t: { after: (fn: () => Promise<void>) => void }, agents?: string | Buffer): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "jr2-agents-md-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (agents !== undefined) await writeFile(join(root, "AGENTS.md"), agents);
  return root;
}

function capture(cwd: string): { io: Io; err: string[] } {
  const err: string[] = [];
  return { io: { stdout: () => {}, stderr: (s) => void err.push(s), env: {}, cwd }, err };
}

// --- the rewrite, pure ---------------------------------------------------------------------------

test("a text with no marker line has opted out, even when it names a marker inside a line", () => {
  assert.deepEqual(rewriteAgentsBlock("# my rules\n", BLOCK), { kind: "opted-out" });
  assert.deepEqual(rewriteAgentsBlock(`see ${BEGIN_MARKER} and ${END_MARKER}\n`, BLOCK), { kind: "opted-out" });
});

test("each kind of broken pair is named, and nothing is rewritten", () => {
  const cases: Array<[string, RegExp]> = [
    [`${BEGIN_MARKER}\nold\n`, /has no <!-- END:jr2-docs --> after it/],
    [`old\n${END_MARKER}\n`, /has no <!-- BEGIN:jr2-docs --> before it/],
    [`${END_MARKER}\nold\n${BEGIN_MARKER}\n`, /<!-- END:jr2-docs --> comes before <!-- BEGIN:jr2-docs -->/],
    [`${BEGIN_MARKER}\n${BEGIN_MARKER}\n${END_MARKER}\n`, /<!-- BEGIN:jr2-docs --> occurs 2 times/],
    [`${BEGIN_MARKER}\n${END_MARKER}\n${END_MARKER}\n`, /<!-- END:jr2-docs --> occurs 2 times/],
  ];
  for (const [text, reason] of cases) {
    const r = rewriteAgentsBlock(text, BLOCK);
    assert.equal(r.kind, "broken", text);
    assert.match((r as { reason: string }).reason, reason);
  }
});

test("the same text between the markers is current", () => {
  assert.deepEqual(rewriteAgentsBlock(scaffoldAgentsMd(BLOCK), BLOCK), { kind: "current" });
});

test("a different text is replaced, and every byte outside the markers is kept", () => {
  const before = "# Mine\n\nno trailing space here  \n";
  const after = "\n## After\n\nkeep this, and no final newline";
  const text = `${before}${BEGIN_MARKER}\nold block\nsecond line\n${END_MARKER}${after}`;
  const r = rewriteAgentsBlock(text, BLOCK);
  assert.deepEqual(r, { kind: "updated", text: `${before}${BEGIN_MARKER}\n${BLOCK}${END_MARKER}${after}` });
});

test("empty markers are filled", () => {
  const r = rewriteAgentsBlock(scaffoldAgentsMd(), BLOCK);
  assert.deepEqual(r, { kind: "updated", text: scaffoldAgentsMd(BLOCK) });
});

test("a CRLF file gets the block in CRLF, keeps its own line endings, and is then current", () => {
  const text = `mine\r\n${BEGIN_MARKER}\r\nold\r\n${END_MARKER}\r\nafter\n`;
  const r = rewriteAgentsBlock(text, BLOCK);
  const crlf = BLOCK.replace(/\n/g, "\r\n");
  assert.deepEqual(r, { kind: "updated", text: `mine\r\n${BEGIN_MARKER}\r\n${crlf}${END_MARKER}\r\nafter\n` });
  assert.deepEqual(rewriteAgentsBlock((r as { text: string }).text, BLOCK), { kind: "current" });
});

// --- the step, on disk ----------------------------------------------------------------------------

test("no AGENTS.md: nothing is created and nothing is said", async (t) => {
  const kit = await fixtureKit(t, BLOCK);
  const root = await instance(t);
  const { io, err } = capture(root);
  await syncAgentsMd(io, root, kit, "0.9.0");
  await assert.rejects(stat(join(root, "AGENTS.md")));
  assert.deepEqual(err, []);
});

test("an AGENTS.md with no markers is not touched, and nothing is said", async (t) => {
  const kit = await fixtureKit(t, BLOCK);
  const root = await instance(t, "# my own rules\n");
  const { io, err } = capture(root);
  await syncAgentsMd(io, root, kit, "0.9.0");
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), "# my own rules\n");
  assert.deepEqual(err, []);
});

test("broken markers: one warning line, and the file is not touched — with or without a bundle", async (t) => {
  for (const kit of [await fixtureKit(t, BLOCK), await fixtureKit(t)]) {
    const text = `${BEGIN_MARKER}\nold\n`;
    const root = await instance(t, text);
    const { io, err } = capture(root);
    await syncAgentsMd(io, root, kit, "0.9.0");
    assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), text);
    assert.equal(err.length, 1);
    assert.match(err[0]!, /^warning: AGENTS\.md: .*has no <!-- END:jr2-docs --> after it.*not updated\n$/);
  }
});

test("a Kit with no bundle: one line that says why, and the file is not touched", async (t) => {
  const kit = await fixtureKit(t);
  const root = await instance(t, scaffoldAgentsMd());
  const { io, err } = capture(root);
  await syncAgentsMd(io, root, kit, "0.9.0");
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), scaffoldAgentsMd());
  assert.equal(err.length, 1);
  assert.match(err[0]!, /^AGENTS\.md: jr2 block not updated: .*docs\/agents-block\.md/);
});

test("a current block: nothing is written and nothing is said", async (t) => {
  const kit = await fixtureKit(t, BLOCK);
  const root = await instance(t, scaffoldAgentsMd(BLOCK));
  const { mtimeMs } = await stat(join(root, "AGENTS.md"));
  const { io, err } = capture(root);
  await syncAgentsMd(io, root, kit, "0.9.0");
  assert.equal((await stat(join(root, "AGENTS.md"))).mtimeMs, mtimeMs);
  assert.deepEqual(err, []);
});

test("a stale block is rewritten, the bytes outside kept exactly, and the one line names the version", async (t) => {
  const kit = await fixtureKit(t, BLOCK);
  // Not valid UTF-8 outside the markers, and a BOM: a decode-and-encode would change both.
  const head = Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0x20, 0xff, 0xfe, 0x0d, 0x0a]);
  const tail = Buffer.from("\r\nmine é\n", "utf8");
  const file = Buffer.concat([head, Buffer.from(`${BEGIN_MARKER}\nold\n${END_MARKER}`), tail]);
  const root = await instance(t, file);
  const { io, err } = capture(root);
  await syncAgentsMd(io, root, kit, "0.9.0");
  const written = await readFile(join(root, "AGENTS.md"));
  assert.deepEqual(written, Buffer.concat([head, Buffer.from(`${BEGIN_MARKER}\n${BLOCK}${END_MARKER}`), tail]));
  assert.deepEqual(err, ["AGENTS.md: jr2 block updated for 0.9.0\n"]);
});

test("a block that is not ASCII is written as UTF-8 and is then current", async (t) => {
  const block = "jr2 — the Kit’s docs\n";
  const kit = await fixtureKit(t, block);
  const root = await instance(t, scaffoldAgentsMd());
  const { io } = capture(root);
  await syncAgentsMd(io, root, kit, "0.9.0");
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), scaffoldAgentsMd(block));
  const again = capture(root);
  await syncAgentsMd(again.io, root, kit, "0.9.0");
  assert.deepEqual(again.err, []);
});

test(
  "a file that cannot be written: one warning line, and the step does not throw",
  { skip: process.getuid?.() === 0 && "root writes each file" },
  async (t) => {
    const kit = await fixtureKit(t, BLOCK);
    const root = await instance(t, scaffoldAgentsMd("old\n"));
    await chmod(join(root, "AGENTS.md"), 0o444);
    const { io, err } = capture(root);
    await syncAgentsMd(io, root, kit, "0.9.0");
    assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), scaffoldAgentsMd("old\n"));
    assert.equal(err.length, 1);
    assert.match(err[0]!, /^warning: AGENTS\.md: .*EACCES.*, so the jr2 block was not updated\n$/);
  },
);

// --- `jr2 agents-md`, and the script that runs it ------------------------------------------------

/** An Instance with a Kit of version 0.9.0 installed under `node_modules`. The verb reads only the
 * Kit's manifest and its bundle, so the Kit here is those two and an entry that resolves. */
async function installed(t: Parameters<typeof instance>[0], agents?: string, block?: string): Promise<string> {
  const root = await instance(t, agents);
  await writeFile(join(root, "jr2.config.ts"), "export default {};\n");
  const kit = join(root, "node_modules", "@jr2", "orchestrator");
  await mkdir(join(kit, "docs"), { recursive: true });
  const manifest = { name: "@jr2/orchestrator", version: "0.9.0", main: "index.js" };
  await writeFile(join(kit, "package.json"), JSON.stringify(manifest));
  await writeFile(join(kit, "index.js"), "");
  if (block !== undefined) await writeFile(join(kit, "docs", "agents-block.md"), block);
  return root;
}

async function runVerb(root: string): Promise<{ code: number; err: string[] }> {
  const { io, err } = capture(root);
  return { code: await main(["agents-md"], io), err };
}

test("jr2 agents-md updates an old block with one line, and a second run says and writes nothing", async (t) => {
  const around = (block: string) => `# Mine\r\n${BEGIN_MARKER}\n${block}${END_MARKER}\n\nBe brief.`;
  const root = await installed(t, around("old\n"), BLOCK);
  const file = join(root, "AGENTS.md");
  // An install is no reader of secrets: the verb loads no `.env`, and prints no line of it.
  await writeFile(join(root, ".env"), "SOME_KEY=secret\n");
  assert.deepEqual(await runVerb(root), { code: 0, err: ["AGENTS.md: jr2 block updated for 0.9.0\n"] });
  assert.equal(await readFile(file, "utf8"), around(BLOCK), "each byte outside the markers stays");
  const { mtimeMs } = await stat(file);
  assert.deepEqual(await runVerb(root), { code: 0, err: [] });
  assert.equal((await stat(file)).mtimeMs, mtimeMs);
});

test("jr2 agents-md exits 0 with no file, no markers, a broken pair, no bundle, and no installed Kit", async (t) => {
  const absent = await installed(t, undefined, BLOCK);
  assert.deepEqual(await runVerb(absent), { code: 0, err: [] });
  await assert.rejects(stat(join(absent, "AGENTS.md")), { code: "ENOENT" });

  const unmarked = await installed(t, "# Mine\n", BLOCK);
  assert.deepEqual(await runVerb(unmarked), { code: 0, err: [] });
  assert.equal(await readFile(join(unmarked, "AGENTS.md"), "utf8"), "# Mine\n");

  const broken = await installed(t, `${BEGIN_MARKER}\nold\n`, BLOCK);
  assert.deepEqual(await runVerb(broken), {
    code: 0,
    err: [`warning: AGENTS.md: ${BEGIN_MARKER} has no ${END_MARKER} after it, so the jr2 block was not updated\n`],
  });
  assert.equal(await readFile(join(broken, "AGENTS.md"), "utf8"), `${BEGIN_MARKER}\nold\n`);

  const bare = await installed(t, scaffoldAgentsMd("old\n"));
  const said = await runVerb(bare);
  assert.equal(said.code, 0);
  assert.equal(said.err.length, 1);
  assert.match(said.err[0]!, /^AGENTS\.md: jr2 block not updated: the Kit at /);

  await rm(join(bare, "node_modules"), { recursive: true });
  assert.deepEqual(await runVerb(bare), { code: 0, err: [] });
  assert.equal(await readFile(join(bare, "AGENTS.md"), "utf8"), scaffoldAgentsMd("old\n"));
});

test(
  "jr2 agents-md exits 0 with a warning when the file cannot be written",
  { skip: process.getuid?.() === 0 && "root writes each file" },
  async (t) => {
    const root = await installed(t, scaffoldAgentsMd("old\n"), BLOCK);
    await chmod(join(root, "AGENTS.md"), 0o444);
    const { code, err } = await runVerb(root);
    assert.equal(code, 0);
    assert.equal(err.length, 1);
    assert.match(err[0]!, /^warning: AGENTS\.md: .*EACCES/);
  },
);

test("jr2 agents-md outside an Instance is a clear error, exit 1", async (t) => {
  const { code, err } = await runVerb(await instance(t, scaffoldAgentsMd("old\n")));
  assert.equal(code, 1);
  assert.deepEqual(err, ["error: not inside a jr2 instance — no jr2.config.ts found walking up from cwd\n"]);
});

test("jr2 agents-md does nothing with the Kit of a kit checkout: `pnpm install` there runs the script of templates/default", async (t) => {
  // The broken pair would be said whether or not this checkout has run docs:build.
  const root = await instance(t, `${END_MARKER}\n`);
  await writeFile(join(root, "jr2.config.ts"), "export default {};\n");
  await linkKit(root);
  assert.deepEqual(await runVerb(root), { code: 0, err: [] });
});

test("the script passes an install that has no jr2 bin, as `npm ci --omit=dev` leaves none", async (t) => {
  const root = await instance(t);
  // A shell with an empty PATH finds no `jr2`, also on a computer that has a global one.
  const sh = (script: string) => exec("/bin/sh", ["-c", script], { cwd: root, env: { PATH: root } });
  await sh(AGENTS_MD_SCRIPT);
  await assert.rejects(sh("jr2 agents-md"), { code: 127 });
});

test("the script hint: the exact line for no script, one that keeps the user's own, and none when a script names the verb", async (t) => {
  const root = await instance(t);
  const hint = async (pkg: string) => {
    await writeFile(join(root, "package.json"), pkg);
    return agentsMdScriptHint(root);
  };
  assert.equal(
    await hint(`{"scripts":{"check":"jr2 check"}}`),
    'AGENTS.md: to update it in each install, add this line in "scripts" of package.json: "postinstall": "jr2 agents-md || exit 0"',
  );
  assert.equal(
    await hint(`{"scripts":{"postinstall":"node \\"a b.js\\""}}`),
    'AGENTS.md: to update it in each install, change this line in "scripts" of package.json: ' +
      '"postinstall": "node \\"a b.js\\" && (jr2 agents-md || exit 0)"',
  );
  assert.equal(await hint(JSON.stringify({ scripts: { postinstall: AGENTS_MD_SCRIPT } })), undefined);
  assert.equal(await hint(`{"scripts":{"postinstall":"node a.js && npx --no jr2 agents-md"}}`), undefined);
  assert.equal(await hint("not JSON"), undefined);
  // The line with the user's own script: its failure still fails the install, and a missing jr2 does not.
  const sh = (script: string) => exec("/bin/sh", ["-c", script], { cwd: root, env: { PATH: root } });
  await sh(`: && (${AGENTS_MD_SCRIPT})`);
  await assert.rejects(sh(`(exit 3) && (${AGENTS_MD_SCRIPT})`), { code: 3 });
});

// --- the wiring in `jr2 up` ----------------------------------------------------------------------

test("up checks AGENTS.md before anything can refuse: a converge that fails still says so", async (t) => {
  // The broken pair is the one outcome that does not depend on whether this checkout has run
  // docs:build, so it is the wiring's probe.
  const root = await instance(t, `${END_MARKER}\n`);
  await writeFile(join(root, "jr2.config.ts"), "export default {};\n");
  await linkKit(root);
  const { io, err } = capture(root);
  // No kube context: the first thing `up` refuses on, before the typecheck and the cluster.
  io.kubeAdmin = { context: async () => undefined } as unknown as Io["kubeAdmin"];
  await assert.rejects(up([], io), /no kube context/);
  assert.match(err.join(""), /^warning: AGENTS\.md: .*has no <!-- BEGIN:jr2-docs --> before it/);
});

test("up names the script line only when it had to update the block and package.json has no such script", async (t) => {
  const root = await mkInstalledInstance({ cli: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const docs = join(root, "node_modules", "@jr2", "orchestrator", "docs");
  await mkdir(docs, { recursive: true });
  await writeFile(join(docs, "agents-block.md"), BLOCK);
  /** What `jr2 up` says of AGENTS.md. With no kubectl on the PATH it stops after this step. */
  const said = async (block: string): Promise<string[]> => {
    await writeFile(join(root, "AGENTS.md"), scaffoldAgentsMd(block));
    const run = exec(process.execPath, [BIN, "up"], { cwd: root, env: { PATH: root } });
    const { stderr } = await run.then(
      () => assert.fail("up needs a cluster"),
      (e: { stderr: string }) => e,
    );
    assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), scaffoldAgentsMd(BLOCK));
    return stderr.split("\n").filter((l) => l.startsWith("AGENTS.md"));
  };
  const old = await said("old\n");
  assert.equal(old.length, 2, old.join("\n"));
  assert.match(old[0]!, /^AGENTS\.md: jr2 block updated for \d/);
  assert.equal(old[1], await agentsMdScriptHint(root));
  assert.deepEqual(await said(BLOCK), [], "a current block: no line");

  const scripts = { postinstall: AGENTS_MD_SCRIPT };
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "staged", type: "module", scripts }));
  const scripted = await said("old\n");
  assert.equal(scripted.length, 1, scripted.join("\n"));
});
