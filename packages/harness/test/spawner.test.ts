// The spawner's client (ADR-0076, ADR-0084): a real guest agent, and fake channels that break the
// contract. The claims: the domain's processes see and signal each other across calls; a frame that
// breaks the contract ends that channel and never the Harness; after a channel ends, the next call
// gets a new one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runIn } from "../src/children.ts";
import { Spawner, SpawnerGoneError, type ChannelSink, type SpawnerTransport } from "../src/spawner.ts";
import { workingToolsFor } from "../src/working-tools.ts";
import { testChildren } from "./support/children.ts";

const children = testChildren();

async function bash(command: string, cwd = children.env.TMPDIR!): Promise<string> {
  const tool = workingToolsFor({ instructions: "test", model: "anthropic/claude-x" }, cwd, { children }).find(
    (t) => t.name === "bash",
  );
  assert.ok(tool);
  const first = (await tool.execute("call-1", { command })).content[0];
  assert.ok(first && first.type === "text");
  return first.text;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a later bash call finds a server that an earlier call started, reads its environ and cwd, and ends it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-spawner-server-"));
  const pidFile = join(dir, "server.pid");
  const started = await bash(
    `cd ${dir}; SERVER_MARK=here nohup sleep 300 >/dev/null 2>&1 & echo $! > ${pidFile}; echo started`,
  );
  assert.equal(started, "started\n");
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(alive(pid), "the server runs after its call returned");
  const seen = await bash(
    `p=$(cat ${pidFile}); tr '\\0' '\\n' < /proc/$p/environ | grep '^SERVER_MARK='; readlink /proc/$p/cwd; kill $p && echo killed`,
  );
  assert.equal(seen, `SERVER_MARK=here\n${dir}\nkilled\n`);
  for (let i = 0; i < 500 && alive(pid); i++) await sleep(20);
  assert.ok(!alive(pid), "the later call ended it");
});

/** A fake channel: it answers each frame with `reply`, and counts the channels that it opens. */
function fake(reply: (frame: { id: string; op: string }) => string): { spawner: Spawner; starts: () => number } {
  let starts = 0;
  const transport: SpawnerTransport = {
    restartWords: () => "a new channel is waited for",
    open(sink: ChannelSink) {
      starts++;
      let ended = false;
      const end = (why: string) => {
        if (ended) return;
        ended = true;
        queueMicrotask(() => sink.ended(why));
      };
      return {
        write: (text) => {
          if (ended) return false;
          const answer = reply(JSON.parse(text) as { id: string; op: string });
          queueMicrotask(() => {
            if (!ended) sink.data(Buffer.from(answer));
          });
          return true;
        },
        hold: () => {},
        kill: () => end("killed"),
        end: () => end("ended"),
      };
    },
  };
  const lines: string[] = [];
  const spawner = new Spawner({ transport, log: (l) => lines.push(l) });
  return { spawner, starts: () => starts };
}

for (const [name, reply] of [
  ["a frame that is not JSON", () => "this is not json\n"],
  ["a frame that is not an object", () => "[1,2]\n"],
  ["a frame with no id", () => `{"op":"ok"}\n`],
  ["a frame for no open call", () => `{"id":"nobody","op":"ok"}\n`],
  [
    "output before its process started",
    (f: { id: string }) => `{"id":"${f.id}","op":"out","stream":"stdout","data":"aGk="}\n`,
  ],
  ["a started frame with no pid", (f: { id: string }) => `{"id":"${f.id}","op":"started","pid":"1; rm -rf /"}\n`],
  [
    "an error frame with a wrong code",
    (f: { id: string }) => `{"id":"${f.id}","op":"error","code":"<b>","message":"x"}\n`,
  ],
  ["a frame longer line by line, with no newline", () => "x".repeat(100_000)],
] as const) {
  test(`the Harness survives ${name}: the open call fails, the channel ends, and the next call gets a new one`, async () => {
    const { spawner, starts } = fake(reply as (f: { id: string; op: string }) => string);
    const call = spawner.spawn({ argv: ["echo"], env: {}, cwd: "/" });
    if (name.startsWith("a frame longer")) {
      // No newline: the frame is not over. The read answers nothing, and the spawner is closed.
      const read = spawner.read("/x");
      await sleep(200);
      spawner.close();
      await assert.rejects(read, SpawnerGoneError);
      await assert.rejects(call.exited, SpawnerGoneError);
      return;
    }
    await assert.rejects(
      call.exited,
      (err: Error) => err instanceof SpawnerGoneError && /the guest agent sent/.test(err.message),
    );
    // A new call opens a new channel, which breaks again: still no throw out of the Harness.
    await assert.rejects(spawner.stat("/"), SpawnerGoneError);
    for (let i = 0; i < 1000 && starts() < 2; i++) await sleep(10);
    assert.ok(starts() >= 2, `a new channel was opened (${starts()})`);
    spawner.close();
  });
}

test("a stat answer that is not an absolute real path breaks the contract", async () => {
  const { spawner } = fake(
    (f) => `{"id":"${f.id}","op":"ok","kind":"file","size":1,"mtimeMs":1,"realpath":"relative"}\n`,
  );
  await assert.rejects(spawner.stat("/x"), /the guest agent sent a stat answer with wrong fields/);
  spawner.close();
});

for (const [what, reply] of [
  ["a name with a slash", (f: { id: string }) => `{"id":"${f.id}","op":"ok","names":["ok","../../run/jr2"]}\n`],
  ["the name ..", (f: { id: string }) => `{"id":"${f.id}","op":"ok","names":[".."]}\n`],
  ["an empty name", (f: { id: string }) => `{"id":"${f.id}","op":"ok","names":[""]}\n`],
  ["a name that is not a string", (f: { id: string }) => `{"id":"${f.id}","op":"ok","names":[7]}\n`],
  ["no names", (f: { id: string }) => `{"id":"${f.id}","op":"ok"}\n`],
] as const) {
  test(`a readdir answer with ${what} breaks the contract`, async () => {
    const { spawner } = fake(reply);
    await assert.rejects(spawner.readdir("/x"), /the guest agent sent a readdir answer with wrong names/);
    spawner.close();
  });
}

test("an answer of the right shape is taken", async () => {
  const { spawner } = fake((f) => `{"id":"${f.id}","op":"ok","data":"aGVsbG8="}\n`);
  assert.equal((await spawner.read("/x")).toString(), "hello");
  spawner.close();
});
