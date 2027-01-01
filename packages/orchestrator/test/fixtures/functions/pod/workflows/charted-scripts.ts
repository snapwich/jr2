// A Machine that lends Scripts to a Chart (ADR-0070, ADR-0090). The pod walks to them here. The Orchestrator of the tests has a
// Machine with the same keys, whose Workspace is a stand-in: test/function/chart-and-script.test.ts and
// script-in-command-pod.test.ts.

import { jr2Setup, openBody, script, workspace } from "@jr2/orchestrator";
import { z } from "zod";

const output = z.any();

const body = jr2Setup({
  actors: {
    says: script(
      async ($, { node, text, most }) => {
        const { stdout } = await $({ stdin: JSON.stringify(text) })`${node} -e ${"process.stdin.pipe(process.stdout)"}`;
        return { said: JSON.parse(stdout), most, cwd: $.cwd };
      },
      { output, input: z.object({ node: z.string(), text: z.any(), most: z.number().default(9) }) },
    ),
    // Its program ends when the test makes the file `go-on`.
    waits: script(
      async ($, { node }) => {
        const code = `const fs = require("node:fs"); fs.appendFileSync("starts", "one\\n"); fs.writeFileSync("pid", String(process.pid));
          const wait = () => (fs.existsSync("go-on") ? console.log("end") : setTimeout(wait, 20)); wait();`;
        return (await $`${node} -e ${code}`).stdout.trim();
      },
      { output, input: z.object({ node: z.string() }) },
    ),
    ends: script(async () => "end", { output }),
    pinned: script(async ($, { sha }) => ({ sha, head: (await $`git rev-parse HEAD`).stdout.trim(), cwd: $.cwd }), {
      output,
      pin: true,
    }),
    body: openBody({
      lends: { effects: ["says", "waits", "ends", "pinned"] },
      allows: { models: [], workspace: [] },
      ceilings: { turns: 1, wallClock: "5m", transitions: 20, fanOut: 2, size: 65536 },
    }),
  },
}).createMachine({ id: "body", type: "final" });

export const machine = workspace(body, {
  image: import.meta.resolve("../images/tools"),
  repos: { app: "https://github.com/ourorg/app.git" },
});
