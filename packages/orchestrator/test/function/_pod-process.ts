// The program of the pod as a process of a test: main.ts with a free port in place of the fixed one, so that two tests can
// run at one time.
import { FUNCTION_ENV } from "../../src/effects/function-wire.ts";
import { functionMain } from "../../src/function/pod.ts";

// `node --test` runs each file of this folder too, and that is no pod.
if (process.env[FUNCTION_ENV.kind] !== undefined) {
  const print = (line: string): void => console.error(line);
  const listening = await functionMain({ env: process.env, dir: process.cwd(), port: 0, print });
  if (listening === undefined) process.exit(1);
  process.on("SIGTERM", () => void listening.close().then(() => process.exit(0)));
}
