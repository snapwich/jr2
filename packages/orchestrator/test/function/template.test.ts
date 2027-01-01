// The arguments of `$` (ADR-0090): the rules of execa, and the refusals of a shell word, a quote, a text that touches an
// array, and the result of an earlier call.

import { test } from "node:test";
import assert from "node:assert/strict";
import { argvOf } from "../../src/function/template.ts";

const argv = (text: TemplateStringsArray, ...values: unknown[]): string[] => argvOf(text, values);
const refused = (text: TemplateStringsArray, ...values: unknown[]): string => {
  try {
    argvOf(text, values);
  } catch (error) {
    return (error as Error).message;
  }
  return "nothing was refused";
};

test("the fixed text splits at spaces, and each value is exactly one argument", () => {
  assert.deepEqual(argv`npm run  build `, ["npm", "run", "build"]);
  assert.deepEqual(
    argv`
      npm run
      build
    `,
    ["npm", "run", "build"],
  );
  const hostile = "a b; rm -rf / $(id) \n --force";
  assert.deepEqual(argv`git commit -m ${hostile}`, ["git", "commit", "-m", hostile]);
  assert.deepEqual(argv`git log --author=${hostile} -n${3}`, ["git", "log", `--author=${hostile}`, "-n3"]);
  assert.deepEqual(argv`${"git"} ${"log"}`, ["git", "log"]);
  assert.deepEqual(argv`echo ${"a"}${"b"}c`, ["echo", "abc"]);
  assert.deepEqual(argv`echo ${""} ${""}x`, ["echo", "", "x"]);
  assert.deepEqual(argv`echo a\ b \x41`, ["echo", "a b", "A"]);
});

test("an array is one argument for each entry", () => {
  assert.deepEqual(argv`git add ${["a b", "c", 1]} --verbose`, ["git", "add", "a b", "c", "1", "--verbose"]);
  assert.deepEqual(argv`git add ${[]}`, ["git", "add"]);
  assert.deepEqual(argv`${["git", "add"]} ${["a"]}`, ["git", "add", "a"]);
  for (const said of [
    refused`git add --file=${["a", "b"]}`,
    refused`git add ${["a", "b"]}.txt`,
    refused`git add ${["a"]}${["b"]}`,
    refused`git add ${["a"]}${"b"}`,
    refused`git add ${"b"}${["a"]}`,
  ]) {
    assert.match(
      said,
      /an array gives one argument for each entry, and fixed text or a value touches it\. Put a space/,
    );
  }
});

test("a shell word or a quote in the fixed text is refused, with the correct form", () => {
  for (const [said, word] of [
    [refused`ls | wc`, "|"],
    [refused`a || b`, "||"],
    [refused`a && b`, "&&"],
    [refused`a & b`, "&"],
    [refused`a; b`, ";"],
    [refused`a > b`, ">"],
    [refused`a 2>b`, ">"],
    [refused`a < b`, "<"],
    [refused`ls *.ts`, "*"],
    [refused`echo $HOME`, "$NAME"],
    [refused`echo $(id)`, "$("],
    [refused`ls ~/a`, "~"],
  ] as const) {
    assert.ok(said.includes(`has the shell word ${word}, and $ is no shell.`), said);
    assert.ok(said.includes('$`sh -c ${"ls | wc -l"}`'), said);
  }
  for (const said of [refused`git commit -m "a b"`, refused`echo 'a'`, refused`echo \`id\``]) {
    assert.match(
      said,
      /has a quote.*Give the text as a value, which is one argument: \$`git commit -m \$\{"a message"\}`/,
    );
  }
  // Inside an argument these two are no shell word, and in a value nothing is.
  assert.deepEqual(argv`git diff HEAD~1 ${"HEAD"}~2 a=1&b=2`, ["git", "diff", "HEAD~1", "HEAD~2", "a=1&b=2"]);
  assert.deepEqual(argv`sh -c ${'echo "$HOME" | cat > ~/a'}`, ["sh", "-c", 'echo "$HOME" | cat > ~/a']);
});

test("a variable before the program, and `cd`, are refused with the option of `$` that does it", () => {
  for (const said of [refused`CI=1 npm test`, refused` CI=${"a value"} npm test`]) {
    assert.match(said, /has a variable before the program, and \$ is no shell\. Give it in the options: /);
    assert.ok(said.includes('$({ env: { CI: "<value>" } })`npm test`'), said);
    assert.ok(!said.includes("a value"), said);
  }
  for (const said of [refused`cd packages/a`, refused`cd ${"packages/a"}`, refused`cd`]) {
    assert.ok(said.includes('$({ cwd: "packages/a" })`npm test`'), said);
  }
  assert.deepEqual(argv`env CI=1 npm test`, ["env", "CI=1", "npm", "test"]);
  assert.deepEqual(argv`${"CI=1"} npm`, ["CI=1", "npm"]);
  assert.deepEqual(argv`cd${"-hit"} a`, ["cd-hit", "a"]);
  // `$` expands no pattern, and each of these is ordinary text of a program.
  assert.deepEqual(argv`git show HEAD@{1} a?.ts [ab].ts`, ["git", "show", "HEAD@{1}", "a?.ts", "[ab].ts"]);
});

test("a value that is no text and no number is refused", () => {
  assert.match(
    refused`echo ${{ stdout: "a", code: 0 }}`,
    /the result of an earlier call\. Write its text: \$\{r\.stdout\.trim\(\)\}/,
  );
  assert.match(refused`echo ${Promise.resolve("a")}`, /a call with no `await`/);
  assert.match(refused`echo ${undefined}`, /this one is undefined/);
  assert.match(refused`echo ${null}`, /this one is null/);
  assert.match(refused`echo ${[["a"]]}`, /this one is an array in an array/);
  assert.match(refused`echo ${Number.NaN}`, /this one is number/);
});
