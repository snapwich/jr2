// The Instance Effector as a process of a test: the real program of packages/custodian/cmd/effector, over the real mutual TLS.
// It is the test binary of that package, which runs `main` when JR2_EFFECTOR_TEST_MAIN is set: that is the same program, and
// its dial guard lets it reach a server on loopback, which the binary of the image always refuses (ADR-0068).

import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { placementKey } from "../../src/cluster/placement-key.ts";
import { instanceEffectorTransport, type EffectorTransport } from "../../src/effects/effector-wire.ts";

const CUSTODIAN = fileURLToPath(new URL("../../../custodian/", import.meta.url));
let built: Promise<string> | undefined;
/** The binary, built one time for each process of the tests. */
const binary = (): Promise<string> =>
  (built ??= (async () => {
    const out = join(mkdtempSync(join(tmpdir(), "jr2-effector-")), "effector");
    await promisify(execFile)("go", ["test", "-c", "-o", out, "./cmd/effector"], { cwd: CUSTODIAN });
    return out;
  })());

async function freePort(): Promise<string> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return String(port);
}

/** Start it with one server that it can send `secret` to, and that is the MCP server `mcpName` at `/mcp`. It gives the Orchestrator's transport to it, and its log. */
export async function startInstanceEffector(
  t: TestContext,
  { server, secret, mcpName = "tracker" }: { server: URL; secret: { name: string; value: string }; mcpName?: string },
): Promise<{ transport: EffectorTransport; log: () => string }> {
  const file = await binary();
  const own = placementKey(Buffer.alloc(32, 7), "instance");
  const key = makeKeyCert();
  const dir = mkdtempSync(join(tmpdir(), "jr2-effector-run-"));
  for (const folder of ["keys", "secrets"]) mkdirSync(join(dir, folder), { mode: 0o700 });
  writeFileSync(join(dir, "keys", "effector.key"), key.keyPem, { mode: 0o400 });
  writeFileSync(join(dir, "secrets", secret.name), `${secret.value}\n`, { mode: 0o400 });
  const target = { scheme: "http", host: server.hostname, port: Number(server.port), secrets: [secret.name] };
  const mcp = { [mcpName]: { url: new URL("/mcp", server).href, secret: secret.name, timeoutMs: 30_000 } };
  const config = { version: 1, placement: "instance", targets: [target], mcp };
  writeFileSync(join(dir, "effector.json"), JSON.stringify(config), { mode: 0o400 });
  // Another process can take a free port before the Effector binds it.
  for (let tries = 0; tries < 4; tries++) {
    const [keys, health, orchestrator, guest] = [
      await freePort(),
      await freePort(),
      await freePort(),
      await freePort(),
    ];
    const child = spawn(file, [], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        JR2_EFFECTOR_TEST_MAIN: "1",
        JR2_PLACEMENT: "instance",
        JR2_ORCHESTRATOR_KEY: own.publicKey,
        JR2_KEY_DIR: join(dir, "keys"),
        JR2_TEST_PORTS: [keys, health, orchestrator, guest].join(","),
        JR2_EFFECTOR_CONFIG: join(dir, "effector.json"),
        JR2_EFFECTOR_SECRETS: join(dir, "secrets"),
        POD_NAME: "effector-test-0",
        POD_IP: "127.0.0.1",
      },
    });
    let log = "";
    const ready = new Promise<boolean>((resolve) => {
      const heard = (bytes: Buffer): void => {
        log += bytes;
        if (log.includes("action=ready")) resolve(true);
      };
      child.stdout.on("data", heard);
      child.stderr.on("data", heard);
      child.on("exit", () => resolve(false));
    });
    t.after(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGKILL");
      await once(child, "exit");
    });
    if (await ready) {
      const address = `127.0.0.1:${orchestrator}`;
      return { transport: instanceEffectorTransport({ own, effectorKey: key.publicKey, address }), log: () => log };
    }
    if (!log.includes("address already in use")) throw new Error(`the Effector ended: ${log}`);
  }
  throw new Error("the Effector found no four free ports");
}
