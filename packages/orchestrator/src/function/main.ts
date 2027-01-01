// The program in the pod of a function (ADR-0058, ADR-0069, ADR-0090): a script pod or a query pod. It runs from the Kit
// image of the Orchestrator, and it is not the Orchestrator: it holds no secret, it reads no config, and it opens no
// connection. The container starts it with one command, in the working directory of the image:
//
//   tsx node_modules/@jr2/orchestrator/src/function/main.ts
//
// Its env is FUNCTION_ENV of function-wire.ts, which the operator writes from the Function object. The packages of the
// image are `node_modules` of its working directory. It writes to the temporary folder alone (`TMPDIR`, else `/tmp`).
// The logic is in pod.ts: this file has only what a process has.

import { FUNCTION_PORT } from "../effects/function-wire.ts";
import { functionMain } from "./pod.ts";

const listening = await functionMain({
  env: process.env,
  dir: process.cwd(),
  port: FUNCTION_PORT,
  print: (line) => console.error(line),
});
if (listening === undefined) process.exit(1);

const stop = (): void => void listening.close().then(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
