// The generated code of the guest protocol (ADR-0088): the checked-in files are what `buf` and the pinned generators
// make of the definition, so a hand edit, a changed definition or a bump without `just guest-protocol` fails here.
// `buf lint` runs here too.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { goMissing, ROOT } from "../support/guest-protocol.ts";

const BIN = join(ROOT, "node_modules/.bin");
/** The folders that hold generated files alone. */
const GENERATED = ["packages/custodian/internal/guestpb", "packages/harness/src/guest/guestpb"];

function buf(...args: string[]): void {
  const run = spawnSync(join(BIN, "buf"), args, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, PATH: `${BIN}:${process.env.PATH}` },
  });
  assert.equal(run.status, 0, `buf ${args.join(" ")}: ${run.error ?? ""}${run.stdout}${run.stderr}`);
}

/** Each file beneath a folder, with its text. */
function filesOf(dir: string): Record<string, string> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  return Object.fromEntries(
    files
      .map((e) => join(e.parentPath, e.name))
      .sort()
      .map((file) => [file.slice(dir.length), readFileSync(file, "utf8")]),
  );
}

test("buf lint takes the definition, and its format is buf's", () => {
  buf("lint", "proto");
  buf("format", "--diff", "--exit-code", "proto");
});

test("the checked-in files are what the generators make", { skip: goMissing() }, () => {
  const out = mkdtempSync(join(tmpdir(), "jr2-guest-protocol-"));
  try {
    buf("generate", "proto", "--template", "proto/buf.gen.yaml", "--output", out);
    for (const dir of GENERATED) {
      const made = filesOf(join(out, dir));
      const there = filesOf(join(ROOT, dir));
      assert.deepEqual(Object.keys(there), Object.keys(made), `${dir}: run \`just guest-protocol\``);
      for (const [name, text] of Object.entries(made)) {
        assert.ok(there[name] === text, `${dir}${name} is not what the generators make: run \`just guest-protocol\``);
      }
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
