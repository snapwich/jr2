// The check of a call of an exec (ADR-0067, ADR-0090): the head of `POST /exec/<id>/calls/<n>`, whose
// definition is `ExecCall` in `@jr2/agent-protocol/wire`. packages/agent-protocol/testdata/exec-calls.json
// has the examples: this check takes each of `requests` and refuses each of `reject.requests`.

import { MAX_EXEC_CALLS, MAX_EXEC_OUTPUT_BYTES, MAX_EXEC_PATH_BYTES, type ExecCall } from "@jr2/agent-protocol/wire";

const PROGRAM = ["call", "worktree", "argv", "env", "cwd", "stdin", "timeoutMs", "maxOutput"];
const FIELDS: Record<ExecCall["call"], readonly string[]> = {
  program: PROGRAM,
  read: ["call", "worktree", "path", "maxOutput"],
  write: ["call", "worktree", "path"],
  exists: ["call", "worktree", "path"],
};

const isText = (value: unknown): value is string => typeof value === "string" && !value.includes("\0");
const isPath = (value: unknown): value is string =>
  isText(value) && value !== "" && Buffer.byteLength(value) <= MAX_EXEC_PATH_BYTES;
const isBound = (value: unknown): boolean =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_EXEC_OUTPUT_BYTES;

/** Why `head` is not an {@link ExecCall}, or undefined. */
export function execCallFault(head: unknown): string | undefined {
  if (typeof head !== "object" || head === null || Array.isArray(head)) return "the head is not a call";
  const call = head as Record<string, unknown>;
  if (typeof call.call !== "string" || !Object.hasOwn(FIELDS, call.call)) {
    return "call must be program, read, write or exists";
  }
  const other = Object.keys(call).find((key) => !FIELDS[call.call as ExecCall["call"]].includes(key));
  if (other !== undefined) return `a ${call.call} call has no field ${JSON.stringify(other)}`;
  if (call.worktree !== undefined) {
    const parts = isPath(call.worktree) ? call.worktree.split("/") : [];
    if (parts[0] !== "" || parts[1] !== "work" || parts.length < 3 || !parts.slice(2).every(isName)) {
      return "worktree must be an absolute path beneath /work";
    }
  }
  if (call.call === "program") return programFault(call);
  if (!isPath(call.path)) return `path must be 1 to ${MAX_EXEC_PATH_BYTES} bytes`;
  if (call.call === "read" && !isBound(call.maxOutput)) return boundFault;
  return undefined;
}

const isName = (part: string): boolean => part !== "" && part !== "." && part !== "..";
const boundFault = `maxOutput must be a whole number from 1 to ${MAX_EXEC_OUTPUT_BYTES}`;

function programFault({ argv, env, cwd, stdin, timeoutMs, maxOutput }: Record<string, unknown>): string | undefined {
  if (!Array.isArray(argv) || argv.length === 0 || argv[0] === "" || !argv.every(isText)) {
    return "argv must be a list of strings that names a program first — each one argument, never shell text";
  }
  if (env !== undefined) {
    if (typeof env !== "object" || env === null || Array.isArray(env)) return "env must be a record of strings";
    for (const [name, value] of Object.entries(env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return `env: ${JSON.stringify(name)} is not the name of a variable`;
      if (!isText(value)) return `env: the value of ${name} must be a string`;
    }
  }
  if (cwd !== undefined && !isPath(cwd)) return `cwd must be 1 to ${MAX_EXEC_PATH_BYTES} bytes`;
  if (stdin !== undefined && typeof stdin !== "boolean") return "stdin must be true, false or absent";
  if (!Number.isInteger(timeoutMs) || (timeoutMs as number) <= 0) return "timeoutMs must be a positive whole number";
  return isBound(maxOutput) ? undefined : boundFault;
}

/** The number of a call, from its route, or undefined when it is none. */
export function callNumberOf(text: string): number | undefined {
  const n = /^[1-9][0-9]*$/.test(text) ? Number(text) : 0;
  return n >= 1 && n <= MAX_EXEC_CALLS ? n : undefined;
}
