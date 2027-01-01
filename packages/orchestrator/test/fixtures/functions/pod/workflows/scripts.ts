// The Scripts that the test of the pod of a function runs (test/function/pod.test.ts). The pod gets this file in the tree
// of an Assembly, so it imports the Kit by its name, as an Instance does.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { jr2Setup, ProgramError, script, workspace, type ProgramOptions, type Shell } from "@jr2/orchestrator";
import { z } from "zod";
import { upper } from "../lib/text.ts";

console.log("the top of the file");

const Any = z.any();
const of = (fn: ($: Shell, input: any) => Promise<any>, options: { timeout?: "10m" } = {}) =>
  script(fn, { output: Any, input: z.looseObject({}), ...options });

let runs = 0;

const body = jr2Setup({
  actors: {
    verify: of(async ($, input) => {
      const { stdout } = await $`git rev-parse ${input.ref}`;
      return { sha: stdout.trim(), cwd: $.cwd, name: upper(input.ref) };
    }),
    // A module keeps nothing from one function to the next: each one is a new process.
    count: of(async () => ({ runs: ++runs, pid: process.pid, env: process.env })),
    programs: of(async ($, input) => {
      const all = await Promise.all(Array.from({ length: input.count }, (_, i) => $`echo ${i}`));
      return all.map((r) => r.stdout);
    }),
    heavy: of(async ($, input) => {
      await Promise.all(Array.from({ length: input.count }, () => $({ maxOutput: input.maxOutput })`cat big`));
      return "done";
    }),
    fails: of(async ($) => {
      await $`npm test`;
      return "never";
    }),
    catches: of(async ($, input) => {
      try {
        await $`npm test`;
      } catch (error) {
        if (!(error instanceof ProgramError)) throw error;
        const { code, stderr, cut, ok, outcome } = error;
        return { code, stderr, cut, ok, outcome, message: error.message };
      }
      const options: ProgramOptions = { nothrow: true, ...input };
      return await $(options)`npm test`;
    }),
    options: of(
      async ($) => {
        await $({
          cwd: "packages/a",
          env: { CI: "1" },
          timeout: "2m",
          stdin: "in",
          maxOutput: "2Mi",
        })`npm ${["a", "b"]}`;
        await $.exec(["sh", "-c", "ls | wc -l"]);
        return "done";
      },
      { timeout: "10m" },
    ),
    files: of(async ($) => {
      await $.write("a/b.txt", "é");
      const text = await $.read("a/b.txt");
      const bytes = await $.read("a/b.txt", { bytes: true, maxOutput: "4Ki" });
      const missing = await $.read("none").catch((error) => ({ code: error.code, message: error.message }));
      return { text, bytes: [...bytes], there: await $.exists("a"), missing };
    }),
    logs: of(async ($) => {
      $.log("one\ntwo\u0007\u001b[31m red");
      console.error("an %s", "error", { a: 1 });
      return "done";
    }),
    // Each program has a long list of short arguments.
    longLists: of(async ($, input) => {
      const names = Array.from({ length: 150_000 }, () => "a");
      for (let n = 0; n < input.count; n++) await $`touch ${names}`;
      $.log("ok \u202efdp.exe\u200b");
      return "done";
    }),
    // Its requests fill the connection of an Orchestrator that does not read, and then it writes a line and returns.
    fills: of(async ($) => {
      const big = "x".repeat(15 << 20);
      for (const path of ["a", "b"]) void $.write(path, big, { maxOutput: "16Mi" }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 1000));
      $.log("the last line");
      return "done";
    }),
    returns: of(async (_$, input) => {
      const values: Record<string, () => unknown> = {
        nothing: () => undefined,
        circle: () => {
          const circle: Record<string, unknown> = {};
          circle.self = circle;
          return circle;
        },
        long: () => "x".repeat(1 << 20),
        trap: () => JSON.parse('{"__proto__":1}'),
        full: () => "x".repeat((1 << 20) - 2),
      };
      return values[input.what]!();
    }),
    throws: of(async (_$, input) => {
      if (input.what === "error") throw new Error("the version is wrong");
      if (input.what === "long") throw new Error("x".repeat(10_000));
      if (input.what === "text") throw "a text";
      if (input.what === "exit") process.exit(3);
      if (input.what === "timer") setTimeout(() => { throw new Error("in a timer"); }, 1); // prettier-ignore
      if (input.what === "unheld") void Promise.reject(new Error("nobody held it"));
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    }),
    // It writes the pid of a program that it starts in its own pod.
    hangs: of(async ($) => {
      const { spawn } = await import("node:child_process");
      const child = spawn("sleep", ["600"], { stdio: "ignore" });
      $.log(`${process.pid} ${child.pid}`);
      try {
        await $`sleep 600`;
      } finally {
        $.log("the function saw the end");
      }
    }),
    // Its process reads no answer after it asked, until the test makes the file.
    blocks: of(async ($, { until }) => {
      const asked = $({ maxOutput: "16Mi" })`cat big`;
      await $.sleep("0.3s");
      while (!existsSync(until)) execFileSync("sleep", ["0.05"]);
      return (await asked).stdout.length;
    }),
    // These run with a real Harness and a real program (test/function/script-in-sandbox.test.ts).
    builds: of(async ($, { node }) => {
      const built = await $`${node} -e ${'require("node:fs").writeFileSync("out.json", JSON.stringify({ size: 7 }))'}`;
      const said = await $({ stdin: "é", env: { CI: "1" } })`${node} -e ${"process.stdin.pipe(process.stdout)"}`;
      await $.write("notes/a.txt", "written");
      const { size } = JSON.parse(await $.read("out.json"));
      return {
        size,
        code: built.code,
        said: said.stdout,
        there: [await $.exists("notes/a.txt"), await $.exists("no")],
      };
    }),
    recovers: of(async ($, { node }) => {
      try {
        await $`${node} -e ${'console.error("broken"); process.exit(3)'}`;
        return "never";
      } catch (error) {
        if (!(error instanceof ProgramError)) throw error;
        const lost = await $({ nothrow: true })`no-such-program`;
        return { code: error.code, stderr: error.stderr, lost: lost.code };
      }
    }),
    // Each program adds a line to `starts`, so the file says how many times each one started.
    marks: of(async ($, { node }) => {
      const code = `const fs = require("node:fs"); const [, name, gate] = process.argv; fs.appendFileSync("starts", name + "\\n");
        const wait = () => (gate && !fs.existsSync(gate) ? setTimeout(wait, 20) : console.log("end of " + name)); wait();`;
      const first = await $`${node} -e ${code} one`;
      const second = await $`${node} -e ${code} two go-on`;
      const third = await $`${node} -e ${code} three`;
      return [first, second, third].map((r) => r.stdout.trim());
    }),
    // A file call before its program.
    writes: of(async ($, { node }) => {
      await $.write("says.cjs", 'console.log("says")');
      return (await $`${node} says.cjs`).stdout;
    }),
    /** A program for whose output the Harness keeps 32 MiB, half of what it has. */
    large: of(async ($, { node }) => {
      const code = `const fs = require("node:fs"); fs.appendFileSync("starts", "one\\n");
        const wait = () => (fs.existsSync("go-on") ? console.log("end") : setTimeout(wait, 20)); wait();`;
      return (await $({ maxOutput: "16Mi" })`${node} -e ${code}`).stdout;
    }),
    lives: of(async ($, { node }) => {
      await $`${node} -e ${'require("node:fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1e3)'}`;
    }),
    // These run with a real Effector and a real guest agent (test/function/script-in-command-pod.test.ts).
    pinned: script(
      async ($, input) => {
        const { stdout } = await $`git rev-parse HEAD`;
        const readme = await $.read("README.md");
        await $.write("built/a.txt", "written");
        const said = await $({ stdin: "é", cwd: "built", env: { CI: "1" } })`sh -c ${"cat a.txt -; echo $CI >&2"}`;
        const failed = await $`sh -c ${"echo broken >&2; exit 4"}`.catch((error) => [error.code, error.stderr]);
        const missing = await $({ nothrow: true })`no-such-program`;
        const outside = await $.read("/etc/hosts").catch((error) => error.code);
        const there = [await $.exists("built"), await $.exists("no")];
        const { sha } = input;
        return { sha, cwd: $.cwd, head: stdout.trim(), readme, said: [said.stdout, said.stderr], failed, missing: missing.code, outside, there }; // prettier-ignore
      },
      { output: Any, pin: true },
    ),
    waits: script(
      async ($) => {
        await $`sh -c ${"echo one >> starts"}`;
        return (
          await $`sh -c ${"echo two >> starts; echo here; echo $$ > pid; while [ ! -e go-on ]; do sleep 0.05; done; cat starts"}`
        ).stdout;
      },
      { output: Any, pin: true },
    ),
    absent: script(async (_$, input) => ({ input }), { output: Any }),
  },
}).createMachine({ id: "body", type: "final" });

export const machine = workspace(body, { image: import.meta.resolve("../images/tools") });
