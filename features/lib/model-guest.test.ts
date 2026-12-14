// The @model tier's guest harness axis (ADR-0066, ADR-0086), pinned without a cluster or a model.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { guestHarnessOf, guestRanIn, guestSkipLine, modelKeyOf, scenarioRefusal } from "./model-guest.ts";

const exec = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("./model-guest.ts", import.meta.url));

const sonnet = { id: "anthropic", api: "anthropic-messages", model: "claude-sonnet-5-5" };
const homelab = { id: "vllm", api: "openai-completions", model: "qwen4-35b-a3b" };

test("the axis is off unless the variable names a guest harness, and a typo throws", () => {
  assert.equal(guestHarnessOf({}), undefined);
  assert.equal(guestHarnessOf({ JR2_MODEL_GUEST_HARNESS: "" }), undefined);
  assert.equal(guestHarnessOf({ JR2_MODEL_GUEST_HARNESS: "claude-code" }), "claude-code");
  assert.throws(() => guestHarnessOf({ JR2_MODEL_GUEST_HARNESS: "claude" }), /names no guest harness.*claude-code/);
  // The recipe passes the raw value to `--tags`, so a space is refused, not trimmed away.
  assert.throws(() => guestHarnessOf({ JR2_MODEL_GUEST_HARNESS: " claude-code" }), /names no guest harness/);
  assert.throws(() => guestHarnessOf({ JR2_MODEL_GUEST_HARNESS: "  " }), /names no guest harness/);
});

test("a run of a guest harness is keyed apart from a run of jr2's engine on the same model", () => {
  assert.equal(modelKeyOf(sonnet), "anthropic--claude-sonnet-5-5");
  assert.equal(modelKeyOf(sonnet, "claude-code"), "anthropic--claude-sonnet-5-5+claude-code");
  assert.notEqual(modelKeyOf(sonnet, "claude-code"), modelKeyOf(sonnet));
  // A model id with a `/` is spelled with `--`, on each axis.
  assert.equal(modelKeyOf({ id: "gw", model: "a/b" }, "claude-code"), "gw--a--b+claude-code");
});

test("a profile that is not on Anthropic Messages skips the axis, and says why", () => {
  assert.equal(guestSkipLine(sonnet, "anthropic-sonnet", "claude-code"), undefined);
  assert.equal(guestSkipLine(homelab, "homelab", undefined), undefined);
  const line = guestSkipLine(homelab, "homelab", "claude-code");
  assert.match(line ?? "", /^skipped: /);
  assert.match(line ?? "", /claude-code needs a model on Anthropic Messages/);
  assert.match(line ?? "", /profile homelab is on openai-completions/);
  assert.match(line ?? "", /the @model tier did not run$/);
});

test("on the axis only a scenario tagged for the guest harness runs; off it, each one does", () => {
  assert.equal(scenarioRefusal(["@model", "@claude-code"], "claude-code"), undefined);
  assert.equal(scenarioRefusal(["@model", "@warm"], "claude-code"), undefined);
  assert.match(scenarioRefusal(["@model"], "claude-code") ?? "", /runs only the scenarios tagged @claude-code/);
  assert.equal(scenarioRefusal(["@model"], undefined), undefined);
  assert.equal(scenarioRefusal(["@model", "@claude-code"], undefined), undefined);
});

test("the recipe's skip prints the line for a profile off the API, nothing for one on it, and refuses a typo", async () => {
  const dir = await mkdtemp(join(tmpdir(), "model-guest-"));
  const on = join(dir, "on.json");
  const off = join(dir, "off.json");
  await writeFile(on, JSON.stringify(sonnet));
  await writeFile(off, JSON.stringify(homelab));
  const run = (profile: string, name: string, value?: string) =>
    exec(process.execPath, [SCRIPT, "skip", "--profile", profile, "--name", name], {
      env: { ...process.env, JR2_MODEL_GUEST_HARNESS: value ?? "" },
    });
  assert.equal(
    (await run(off, "homelab", "claude-code")).stdout.trim(),
    guestSkipLine(homelab, "homelab", "claude-code"),
  );
  assert.equal((await run(on, "anthropic-sonnet", "claude-code")).stdout, "");
  assert.equal((await run(off, "homelab")).stdout, "");
  await assert.rejects(run(on, "anthropic-sonnet", "claude"), (err: { code?: number; stderr?: string }) => {
    assert.equal(err.code, 2);
    assert.match(err.stderr ?? "", /names no guest harness/);
    return true;
  });
});

test("a trial ran the guest harness only when its own run printed the guest harness line (ADR-0086)", () => {
  const line = (iid: string, rest: string) => `2026-12-13T10:00:00.000Z [coder] [${iid}] ${rest}`;
  const guestLine =
    "[guest harness] claude-code 2.1.346, model claude-sonnet-5-5, effort low: the lines of this Turn come from a program in the Sandbox (ADR-0086)";
  const ran = [
    line("r1/body/claim/coder", guestLine),
    line("r1/body/claim/coder", "[prompt] [t0-aaaaaa] Write it."),
  ].join("\n");
  assert.equal(guestRanIn(ran, "r1", "claude-code"), true);
  // jr2's own engine: the prompt, and no guest harness line.
  assert.equal(guestRanIn(line("r1/body/coder", "[prompt] [t0-aaaaaa] Write it."), "r1", "claude-code"), false);
  // Another run's line does not count for this one.
  assert.equal(guestRanIn(ran, "r2", "claude-code"), false);
});
