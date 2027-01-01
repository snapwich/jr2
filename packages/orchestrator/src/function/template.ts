// The arguments of `$` (ADR-0090): a tagged template that makes a list of arguments by the rules of execa. The fixed
// text splits at spaces, and each value is exactly one argument, or one for each entry of an array. A value that
// touches fixed text is a part of that argument. So text from the Sandbox can never add an argument or a second
// command. `$` is no shell, and three things that an author can expect of one are refused, each with the correct form.

/** The shell words that no fixed text has, in the order in which a message names them. */
const SHELL_WORDS: readonly (readonly [found: RegExp, name: string])[] = [
  [/\|\|/, "||"],
  [/\|/, "|"],
  [/>/, ">"],
  [/</, "<"],
  [/&&/, "&&"],
  [/;/, ";"],
  [/\*/, "*"],
  [/\$\(/, "$("],
  [/\$[A-Za-z_{]/, "$NAME"],
];
const QUOTE = /["'`]/;

/** What the fixed text splits at. */
const SPACES = new Set([" ", "\t", "\r", "\n"]);
/** How many characters of the raw text are in an escape after its `\`, when it is not 1. */
const ESCAPES: Record<string, number> = { x: 3, u: 5 };

const A_SHELL = 'To use a shell, start one: $`sh -c ${"ls | wc -l"}` (ADR-0090)';
const ARRAY =
  "$: an array gives one argument for each entry, and fixed text or a value touches it. Put a space on each side: " +
  "$`git add ${files} --verbose`. To join a text and each entry, make the entries first: " +
  "${files.map((f) => `--file=${f}`)} (ADR-0090)";

/** The arguments of a template. It throws for each refusal. */
export function argvOf(strings: TemplateStringsArray, values: readonly unknown[]): string[] {
  const argv: string[] = [];
  /** The next text or value is a part of the last argument. */
  let open = false;
  let afterArray = false;
  // The arguments that begin with fixed text. A `~` at the start of one, and an `&` alone, are shell words. Inside an
  // argument they are not: `HEAD~1`, `a=1&b=2`.
  const fixed: number[] = [];
  const add = (text: string, isFixed: boolean): void => {
    if (open) argv[argv.length - 1] += text;
    else {
      argv.push(text);
      if (isFixed) fixed.push(argv.length - 1);
    }
    open = true;
  };
  strings.forEach((text: string | undefined, i) => {
    if (text === undefined) throw new Error("$: the fixed text has a `\\` that JavaScript cannot read (ADR-0090)");
    refuseShell(text);
    const { words, before, after } = split(text, strings.raw[i]!);
    if (afterArray && (text === "" ? i < values.length : !before)) throw new Error(ARRAY);
    if (before) open = false;
    words.forEach((word, n) => {
      if (n > 0) open = false;
      add(word, true);
    });
    if (after) open = false;
    if (i >= values.length) return;
    const value = values[i];
    afterArray = Array.isArray(value);
    if (Array.isArray(value)) {
      if (open) throw new Error(ARRAY);
      // No spread: a long array would fill the stack.
      for (const entry of value) argv.push(argumentOf(entry));
    } else add(argumentOf(value), false);
  });
  // A shell reads these two itself, and as the program of a start each one is only a name that is not found.
  const variable = /^\s*([A-Za-z_]\w*)=/.exec(strings[0]!)?.[1];
  if (variable !== undefined) {
    const how = `$({ env: { ${variable}: "<value>" } })\`npm test\``;
    throw new Error(
      `$: the fixed text ${JSON.stringify(strings[0]!.trim())} has a variable before the program, and $ is no shell. ` +
        `Give it in the options: ${how} (ADR-0090)`,
    );
  }
  if (argv[0] === "cd" && fixed[0] === 0) {
    throw new Error(
      "$: `cd` is a word of a shell, and $ is no shell: each program starts in `$.cwd`. Give the folder in the options: " +
        '$({ cwd: "packages/a" })`npm test` (ADR-0090)',
    );
  }
  for (const i of fixed) {
    if (argv[i] === "&" || argv[i]!.startsWith("~")) throw shellWord(argv[i]![0]!, argv[i]!);
  }
  return argv;
}

/** The words of one fixed text, and if a space is at its start and at its end. A space after a `\` is no split. */
function split(text: string, raw: string): { words: string[]; before: boolean; after: boolean } {
  const words: string[] = [];
  let from = 0;
  for (let at = 0, inRaw = 0; at < text.length; at++, inRaw++) {
    const char = raw[inRaw]!;
    if (SPACES.has(char)) {
      if (from !== at) words.push(text.slice(from, at));
      from = at + 1;
    } else if (char === "\\") {
      const next = raw[inRaw + 1]!;
      if (next === "\n") {
        // A `\` at the end of a line gives no character.
        at -= 1;
        inRaw += 1;
      } else if (next === "u" && raw[inRaw + 2] === "{") inRaw = raw.indexOf("}", inRaw + 3);
      else inRaw += ESCAPES[next] ?? 1;
    }
  }
  if (from < text.length) words.push(text.slice(from));
  return { words, before: SPACES.has(raw[0] ?? ""), after: text !== "" && from === text.length };
}

function refuseShell(text: string): void {
  for (const [found, name] of SHELL_WORDS) if (found.test(text)) throw shellWord(name, text);
  if (!QUOTE.test(text)) return;
  throw new Error(
    `$: the fixed text ${JSON.stringify(text.trim())} has a quote, and $ is no shell: a quote joins nothing. Give the ` +
      `text as a value, which is one argument: $\`git commit -m \${"a message"}\`, or use $.exec([...]). ${A_SHELL}`,
  );
}

function shellWord(name: string, text: string): Error {
  const how =
    name === "~"
      ? "Write the whole path: $ does not put the home folder there"
      : `To give it to the program, write it as a value: $\`echo \${${JSON.stringify(name)}}\`, or use $.exec([...])`;
  return new Error(
    `$: the fixed text ${JSON.stringify(text.trim())} has the shell word ${name}, and $ is no shell. ${how}. ${A_SHELL}`,
  );
}

function argumentOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (value instanceof Promise) {
    throw new Error(
      "$: a value is a call with no `await`. Write: const r = await $`git rev-parse HEAD`, and then " +
        "${r.stdout.trim()} (ADR-0090)",
    );
  }
  if (typeof value === "object" && value !== null && "stdout" in value) {
    throw new Error("$: a value is the result of an earlier call. Write its text: ${r.stdout.trim()} (ADR-0090)");
  }
  const got = value === null ? "null" : Array.isArray(value) ? "an array in an array" : typeof value;
  throw new Error(`$: a value is a string, a number, or an array of them, and this one is ${got} (ADR-0090)`);
}
