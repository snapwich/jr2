// The start of the program in the pod of a function: its env, its packages, its temporary folder and its listener. main.ts
// is the process around it.

import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRawKey } from "@jr2/agent-protocol/key-cert";
import { logParts } from "@jr2/agent-protocol/log-line";
import { FUNCTION_ENV, FUNCTION_KINDS, FUNCTION_VALUE_PATTERN, type FunctionKind } from "../effects/function-wire.ts";
import { functionLine, serveFunctions, type Listening } from "./listener.ts";
import { Trees } from "./tree.ts";

/** The env of the pod. A fault names the variable, and never its value. */
function podOf(env: NodeJS.ProcessEnv): { kind: FunctionKind; orchestratorKey: string; value: string } {
  const kind = FUNCTION_KINDS.find((known) => known === env[FUNCTION_ENV.kind]);
  if (kind === undefined) throw new Error(`${FUNCTION_ENV.kind} is ${FUNCTION_KINDS.join(" or ")}`);
  const orchestratorKey = parseRawKey(env[FUNCTION_ENV.orchestratorKey]);
  if (orchestratorKey === undefined) throw new Error(`${FUNCTION_ENV.orchestratorKey} is no key: 32 bytes as base64`);
  const value = env[FUNCTION_ENV.value];
  if (value === undefined || !FUNCTION_VALUE_PATTERN.test(value)) {
    throw new Error(`${FUNCTION_ENV.value} is no value: 64 lowercase hex digits`);
  }
  return { kind, orchestratorKey, value };
}

/** Start the program, or print why it cannot start and give undefined. `dir` has the `node_modules` of the image. */
export async function functionMain(opts: {
  readonly env: NodeJS.ProcessEnv;
  readonly dir: string;
  readonly port: number;
  readonly print: (line: string) => void;
}): Promise<Listening | undefined> {
  const { env, dir, port, print } = opts;
  try {
    const pod = podOf(env);
    const trees = new Trees(join(dir, "node_modules"), tmpdir());
    return await serveFunctions({ ...pod, trees, port, print });
  } catch (error) {
    const kind = FUNCTION_KINDS.find((known) => known === env[FUNCTION_ENV.kind]);
    print(functionLine(kind, "exit", ...logParts("error", (error as Error).message)));
    return undefined;
  }
}
