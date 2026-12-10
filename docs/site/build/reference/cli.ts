// The CLI page (ADR-0072), from the command table that also prints `jr2 --help`: the global
// options, the run-id, env and output rules, the exit codes, and each command — its synopsis, its
// summary and paragraphs, its arguments, flags and env vars, what it prints, and its ADRs. The
// table holds no layout, so the page and the help cannot disagree on a fact.

import {
  COMMANDS,
  EXIT_CODES,
  GLOBAL,
  GLOBAL_OPTIONS,
  SECTIONS,
  nameOf,
  usageLine,
  type Command,
  type CommandName,
  type Flag,
} from "../../../../packages/cli/src/command-table.ts";
import { relativeHref } from "../links.ts";
import { anchor, code, fenced, table } from "../markdown.ts";
import { adrLinks, anchorOf, type RefContext } from "./context.ts";
import type { EntryPage } from "./surface.ts";

export const CLI_PAGE = "reference/cli.md";
/** What the AGENTS.md block says that the folder of the command pages holds. */
export const CLI_FOLDER_NOTE = "one file per command";

/** The page of one command. */
const commandPage = (c: Command): string => `reference/cli/${commandAnchor(c)}.md`;
const TABLE_FILE = "packages/cli/src/command-table.ts";

export const commandAnchor = (c: Command): string => anchorOf(nameOf(c));

const OUTPUT_TEXT = {
  result: "one JSON result on stdout, and activity on stderr",
  report: "a table or lines on stdout, or their JSON with `--json`, where the verb has it",
  activity: "activity on stderr only",
  value: "one value alone on stdout, for `$(…)`, and activity on stderr",
} as const;

function flagName(f: Flag): string {
  const long = `--${f.name}${f.value === undefined ? "" : ` <${f.value}>`}`;
  return f.short ? `-${f.short}, ${long}` : long;
}

/** Text from the table, where a `<placeholder>` outside code would read as an HTML tag. */
const prose = (s: string): string =>
  s.replace(/(`[^`]*`)|(<[^>\s]+>)/g, (whole, inCode: string | undefined) => (inCode ? whole : code(whole)));

/** The synopsis of a command, one usage form on each line. */
const usageOf = (c: Command): string =>
  usageLine(nameOf(c) as CommandName)
    .split("\n")
    .map((l) => l.replace(/^(usage: |\s+)/, ""))
    .join("\n");

/** The summary of a command, as one sentence. */
const summaryOf = (c: Command): string => prose(c.summary.charAt(0).toUpperCase() + c.summary.slice(1)) + ".";

/** The page of one command: its synopsis, its summary and paragraphs, its arguments, flags and env
 * vars, what it prints, and its ADRs. */
function renderCommand(ctx: RefContext, c: Command): string {
  const from = commandPage(c);
  const home = relativeHref(from, CLI_PAGE);
  const parts = [
    `This page is one command of the ${code("jr2")} CLI. The [CLI](${home}) page lists each command, the global options, the rules and the exit codes.`,
    `${anchor(commandAnchor(c))}\n\n${fenced("sh", usageOf(c))}`,
  ];
  parts.push(summaryOf(c));
  for (const l of c.lines) parts.push(prose(l.charAt(0).toUpperCase() + l.slice(1)) + ".");
  for (const f of c.forms ?? []) {
    const fixed = f.flags.map((n) => {
      const flag = c.flags.find((x) => x.name === n)!;
      const v = f.values?.[n];
      return v === undefined ? flagName(flag) : `--${n} ${v}`;
    });
    parts.push(`With ${fixed.map(code).join(", ")}: ${prose(f.summary)}.`);
  }
  if (c.aliases?.length) parts.push(`Also spelled ${c.aliases.map((a) => code(`jr2 ${a}`)).join(", ")}.`);
  if (c.args.length)
    parts.push(
      `**Arguments**\n\n${table(
        ["Argument", "Required", "Description"],
        c.args.map((a) => [code(a.name), a.optional ? "no" : "yes", prose(a.description)]),
      )}`,
    );
  // The addressing flags and env vars are the Global options: an entry names them by a link, and
  // the table there says which verbs take each, so the page states each one once.
  const isGlobalFlag = (f: Command["flags"][number]) => GLOBAL_OPTIONS.some((o) => o.flag === f);
  const isGlobalEnv = (e: Command["env"][number]) => GLOBAL_OPTIONS.some((o) => o.env === e);
  const own = c.flags.filter((f) => !isGlobalFlag(f));
  const env = c.env.filter((e) => !isGlobalEnv(e));
  const global = [...c.flags.filter(isGlobalFlag).map(flagName), ...c.env.filter(isGlobalEnv).map((e) => e.name)];
  if (own.length)
    parts.push(
      `**Flags**\n\n${table(
        ["Flag", "Description"],
        own.map((f) => [code(flagName(f)), prose(f.description) + (f.required ? " Required." : "")]),
      )}`,
    );
  if (global.length)
    parts.push(`Also takes ${global.map(code).join(", ")}: see [Global options](${home}#global-options).`);
  if (env.length)
    parts.push(
      `**Environment**\n\n${table(
        ["Variable", "Description"],
        env.map((e) => [code(e.name), prose(e.description)]),
      )}`,
    );
  const output = c.output.map((o) => `${o.form ? `${code(`jr2 ${o.form}`)}: ` : ""}${o.kind}, ${OUTPUT_TEXT[o.kind]}`);
  parts.push(`**Output**: ${output.join("; ")}. See [Output](${home}#output).`);
  if (c.adrs.length) parts.push(`**Decisions**: ${adrLinks(ctx, c.adrs, from, TABLE_FILE)}.`);
  return parts.join("\n\n") + "\n";
}

/** The contents page and the page of each command. */
export function renderCli(ctx: RefContext): { body: string; entries: EntryPage[] } {
  const entries: EntryPage[] = COMMANDS.map((c) => ({
    slug: commandPage(c).replace(/\.md$/, ""),
    title: `jr2 ${nameOf(c)}`,
    heading: code(`jr2 ${nameOf(c)}`),
    description: summaryOf(c).replace(/`/g, ""),
    body: renderCommand(ctx, c),
  }));
  // A command on the contents page: its anchor, its name with a link to its page, its synopsis and
  // its summary.
  const listed = (c: Command) =>
    [
      `${anchor(commandAnchor(c))}\n\n### ${code(`jr2 ${nameOf(c)}`)}`,
      fenced("sh", usageOf(c)),
      `${summaryOf(c)} Page: [${code(`jr2 ${nameOf(c)}`)}](${relativeHref(CLI_PAGE, commandPage(c))}).`,
    ].join("\n\n");
  const takenBy = (o: (typeof GLOBAL_OPTIONS)[number]) =>
    COMMANDS.filter((c) => (o.flag && c.flags.includes(o.flag)) || (o.env && c.env.includes(o.env)))
      .map((c) => `[${code(nameOf(c))}](#${commandAnchor(c)})`)
      .join(", ");
  const sections = SECTIONS.map(
    (s) =>
      `${anchor(anchorOf(s.title))}\n\n## ${s.title.charAt(0).toUpperCase() + s.title.slice(1)}\n\n${prose(s.text.charAt(0).toUpperCase() + s.text.slice(1))}.`,
  );
  const body =
    [
      `The ${code("jr2")} binary: ${GLOBAL.summary} (${adrLinks(ctx, GLOBAL.adrs, CLI_PAGE, TABLE_FILE)}). ${code("jr2 --help")} prints the same table as this page and the pages of the commands, and ${code("jr2 <command> --help")} prints one command.`,
      `This page gives each command its synopsis and its summary. Each command has a page of its own, in ${code("cli/")}, which gives its arguments, flags, env vars, output and decisions.`,
      `Commands: ${COMMANDS.map((c) => `[${code(nameOf(c))}](#${commandAnchor(c)})`).join(", ")}.`,
      `${anchor("global-options")}\n\n## Global options\n\nThese ${GLOBAL.addressing.summary} (${adrLinks(ctx, GLOBAL.addressing.adrs, CLI_PAGE, TABLE_FILE)}).\n\n${table(
        ["Flag", "Variable", "Description", "Taken by"],
        GLOBAL_OPTIONS.map((o) => [
          o.flag ? code(flagName(o.flag)) : "",
          o.env ? code(o.env.name) : "",
          prose(o.description),
          takenBy(o),
        ]),
      )}`,
      // The rules and the exit codes follow the commands, as in `--help`: the run-id rule says
      // "any `<runId>` above".
      "## Commands",
      ...COMMANDS.map(listed),
      ...sections,
      `${anchor("exit-codes")}\n\n## Exit codes\n\n${table(
        ["Code", "Meaning"],
        EXIT_CODES.map((e) => [String(e.code), e.meaning]),
      )}`,
    ].join("\n\n") + "\n";
  return { body, entries };
}
