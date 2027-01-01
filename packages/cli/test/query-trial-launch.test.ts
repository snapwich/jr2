// The Trial of a query pod with its real programs (ADR-0089), and no cluster: the command that jr2 writes for the pod of the
// Trial, with jr2-launch and jr2-probe built from packages/custodian, on the kernel of this machine. The judge of the CLI
// reads the line that they print.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { FunctionRole } from "../src/converge/deploy.ts";
import type { FenceTarget } from "../src/converge/fence-trial.ts";
import { functionSeenOf, functionTrialPod, judgeFunctionPod, type FunctionTrial } from "../src/converge/query-trial.ts";
import { fenceLine, type Json } from "./_trials.ts";

const CUSTODIAN = fileURLToPath(new URL("../../custodian/", import.meta.url));
/** Nothing listens on this port of loopback, so the dials end at once. */
const targets: FenceTarget[] = [{ name: "closed", proto: "tcp", host: "127.0.0.1", port: 1 }];

async function freePort(): Promise<string> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return String(port);
}

/** Run the command of the Trial's pod until it wrote its line. */
async function lineOf(t: TestContext, command: string[]): Promise<string> {
  const child = spawn(command[0]!, command.slice(1), {
    env: { PATH: process.env.PATH },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  let log = "";
  for await (const bytes of child.stdout) {
    log += bytes;
    if (/^jr2\.function-trial .*\n/m.test(log)) break;
  }
  child.kill("SIGKILL");
  return log;
}

test("the real programs of the Trial pass its judge on this kernel, and fail it when jr2-launch is left out", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jr2-query-trial-"));
  const build = ["build", "-o", dir, "./cmd/jr2-launch", "./cmd/jr2-probe"];
  await promisify(execFile)("go", build, { cwd: CUSTODIAN, env: { ...process.env, CGO_ENABLED: "0" } });
  const commandOf = async (kind: FunctionRole): Promise<string[]> => {
    const of = { namespace: "jr2-system", instance: "jr2-trial", image: "harness", node: "a", id: "abc", name: "q" };
    const pod = functionTrialPod({ ...of, kind, runtimeClass: "no_runtime_class", targets }) as Json;
    const command = pod.spec.containers[0].command as string[];
    const built = command.map((word) => (word.startsWith("/usr/local/bin/") ? join(dir, basename(word)) : word));
    return [...built.slice(0, -1), await freePort()];
  };
  const wire = (clause: "own" | "outside") => {
    const line = fenceLine([{ name: "wire", clause, proto: "tcp", host: "10.244.0.6", port: 8445 }]);
    return { seen: JSON.parse(line.slice("jr2.fence-trial ".length))[0] };
  };
  const judge = (log: string) => {
    const seen = functionSeenOf(log);
    assert.ok(seen !== undefined, log);
    const trial: FunctionTrial = {
      seen,
      added: [],
      arrived: { out: false, in: false },
      place: wire("own"),
      peer: wire("outside"),
    };
    const arch = process.arch === "x64" ? "amd64" : process.arch;
    return judgeFunctionPod(trial, targets, { kind: "query", network: false, where: { cni: "kindnet" }, arch });
  };
  // A script pod runs the same program with no jr2-launch, which is a query pod that lost it.
  const [closed, open] = await Promise.all([lineOf(t, await commandOf("query")), lineOf(t, await commandOf("script"))]);
  const passed = judge(closed);
  assert.ok("level" in passed && passed.level === "full", JSON.stringify(passed));
  assert.equal(passed.less !== undefined, process.arch !== "x64");
  const failed = judge(open);
  assert.ok("cause" in failed && failed.cause === "broken", JSON.stringify(failed));
  assert.match(failed.why, /the seccomp filter that jr2-launch puts on a query pod does not refuse .*not permit/);
});
