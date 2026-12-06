// PATH and HOME of the domain's env (ADR-0037): the image's own PATH comes first and jr2's bin is
// the fallback, and an image with no HOME gets the pod template's.

import { test } from "node:test";
import assert from "node:assert/strict";
import { conditionPathAndHome, FALLBACK_HOME, RUNTIME_BIN } from "../src/startup.ts";

function rig(env: Record<string, string | undefined>): { env: Record<string, string | undefined> } {
  conditionPathAndHome(env);
  return { env };
}

test("PATH APPENDS /opt/jr2/bin — the image's own toolchain still wins", () => {
  const { env } = rig({ PATH: "/usr/local/bin:/usr/bin" });
  assert.equal(env.PATH, `/usr/local/bin:/usr/bin:${RUNTIME_BIN}`);
});

test("PATH: the append does not accumulate — the stock image carries it as ENV too", () => {
  const { env } = rig({ PATH: `/usr/bin:${RUNTIME_BIN}` });
  assert.equal(env.PATH, `/usr/bin:${RUNTIME_BIN}`);
});

test("PATH: an image that cleared PATH gets a POSIX base under the append, never jr2's bin alone", () => {
  const { env } = rig({});
  const entries = (env.PATH ?? "").split(":");
  assert.ok(entries.includes("/usr/bin"), "the toolchain a bare PATH would have deleted");
  assert.equal(entries.at(-1), RUNTIME_BIN, "jr2's bin stays the fallback, never the first hit");
});

test("PATH: an empty entry — which means the cwd, and the cwd is agent-authored — is dropped", () => {
  const { env } = rig({ PATH: "/usr/bin::" });
  assert.equal(env.PATH, `/usr/bin:${RUNTIME_BIN}`);
});

test("HOME: an image's own HOME is left alone — the exec'ing human lands where its author built", () => {
  const { env } = rig({ HOME: "/home/dev" });
  assert.equal(env.HOME, "/home/dev");
});

test("HOME: unset or empty falls back to the pod template's no-USER home", () => {
  assert.equal(rig({}).env.HOME, FALLBACK_HOME);
  assert.equal(rig({ HOME: "" }).env.HOME, FALLBACK_HOME);
});
