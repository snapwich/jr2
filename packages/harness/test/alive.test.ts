// The helper that says if a process runs (`support/alive.ts`).

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { alive, ends } from "./support/alive.ts";

test("a zombie has ended, and a process that runs has not", async () => {
  // The shell becomes a `sleep`, which never reaps the child that the shell started.
  const parent = spawn("sh", ["-c", "sleep 0.2 & echo $!; exec sleep 100"], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = (await once(parent.stdout, "data")) as [Buffer];
  const pid = Number(line.toString("utf8"));
  assert.ok(await ends(pid), "the child ended");
  assert.doesNotThrow(() => process.kill(pid, 0), "and no one reaped it");
  assert.ok(alive(parent.pid!));
  parent.kill("SIGKILL");
  await once(parent, "exit");
  assert.ok(!alive(parent.pid!));
});
