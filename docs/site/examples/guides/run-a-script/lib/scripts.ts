// Scripts that a workflow file imports: `import { commit, coverage, lint, outdated } from "../lib/scripts.ts"`.
import { z } from "zod";
import { ProgramError, script } from "@jr2/orchestrator";

// #region values
export const commit = script(
  async ($, { files, message }) => {
    // `files` gives one argument for each entry, and `message` is one argument, whatever its text.
    await $`git add -- ${files}`;
    await $`git commit --quiet -m ${message}`;
    // Give the text of a result, and not the result itself.
    const head = await $`git rev-parse HEAD`;
    return { sha: head.stdout.trim() };
  },
  {
    input: z.object({ files: z.array(z.string()).min(1), message: z.string() }),
    output: z.object({ sha: z.string() }),
  },
);
// #endregion values

// #region failure
export const lint = script(
  async ($) => {
    try {
      await $`npx eslint .`;
      return { clean: true, report: "" };
    } catch (error) {
      // eslint exits with code 1 when it finds a fault. Each other code is a failure of eslint.
      if (error instanceof ProgramError && error.code === 1) return { clean: false, report: error.stdout };
      throw error;
    }
  },
  { output: z.object({ clean: z.boolean(), report: z.string() }) },
);
// #endregion failure

// #region files
export const coverage = script(
  async ($, { least }) => {
    await $.write("coverage.config.json", JSON.stringify({ reporter: ["json-summary"] }));
    await $`npx c8 --config coverage.config.json node --test`;
    const path = "coverage/coverage-summary.json";
    if (!(await $.exists(path))) throw new Error(`c8 wrote no ${path}`);
    const summary = z
      .object({ total: z.object({ lines: z.object({ pct: z.number() }) }) })
      .parse(JSON.parse(await $.read(path)));
    const { pct } = summary.total.lines;
    $.log(`the tests cover ${pct}% of the lines in ${$.cwd}`);
    return { pct, enough: pct >= least };
  },
  { input: z.object({ least: z.number() }), output: z.object({ pct: z.number(), enough: z.boolean() }) },
);
// #endregion files

// #region exec
export const outdated = script(
  async ($, { workspaces }) => {
    // The list of the arguments, when the function makes it.
    const argv: [string, ...string[]] = ["npm", "outdated", "--json"];
    for (const name of workspaces) argv.push("--workspace", name);
    // npm exits with code 1 when a package is out of date. The options come after the list.
    const { stdout, stderr, code } = await $.exec(argv, { nothrow: true, maxOutput: "4Mi" });
    if (code !== 0 && code !== 1) throw new Error(`npm outdated: ${stderr}`);
    return Object.keys(JSON.parse(stdout || "{}") as object);
  },
  { input: z.object({ workspaces: z.array(z.string()) }), output: z.array(z.string()) },
);
// #endregion exec

// #region shell
export const countLines = script(
  async ($, { folder }) => {
    // A shell is a program too. `folder` goes in as `$1`, so its text is never a part of the script.
    const { stdout } = await $`sh -c ${'find "$1" -name "*.ts" | xargs cat | wc -l'} sh ${folder}`;
    return Number(stdout.trim());
  },
  { input: z.object({ folder: z.string() }), output: z.number().int() },
);
// #endregion shell
