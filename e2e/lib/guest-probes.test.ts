// The programs that the guest harness steps run in the Sandbox (`guest-probes.ts`) find the Turn's
// `claude` by its argv and its env alone: here, on the host, against stand-in processes. The test
// gives the probe a base URL of its own, so the probe finds only the stand-ins of this test: never a
// process of another suite on the host (the Harness's conformance test runs a fake `claude` with
// the guest harness's real base URL).

import assert from "node:assert/strict";
import { spawn, execFile, execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { GUEST_BASE_URL, KILL_PROBE, TOKEN_PROBE } from "./guest-probes.ts";

/** A process that idles with `argv` and `env`, as a stand-in for `claude`. */
function standIn(argv: string[], env: Record<string, string>): ChildProcess {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", ...argv], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdio: "ignore",
  });
}

test("KILL_PROBE kills the process with the argv and the model host of a guest harness, and no other", async (t) => {
  const url = `${GUEST_BASE_URL}.${randomBytes(8).toString("hex")}`;
  const host = { ANTHROPIC_BASE_URL: url };
  const claude = standIn(["--output-format", "stream-json"], host);
  // Each of these lacks one of the two marks, or has the word only inside a longer argument.
  const others = [
    standIn(["--output-format", "stream-json"], { ANTHROPIC_BASE_URL: "https://api.anthropic.com" }),
    // The base URL of the real guest harness, and a longer one: only the whole value matches.
    standIn(["--output-format", "stream-json"], { ANTHROPIC_BASE_URL: GUEST_BASE_URL }),
    standIn(["--output-format", "stream-json"], { ANTHROPIC_BASE_URL: `${url}0` }),
    standIn(["--output-format", "text"], host),
    standIn(["--format=stream-json"], host),
  ];
  t.after(() => {
    for (const p of [claude, ...others]) p.kill("SIGKILL");
  });
  await Promise.all([claude, ...others].map((p) => once(p, "spawn")));
  const exited = once(claude, "exit");
  const killed = JSON.parse(execFileSync(process.execPath, ["-e", KILL_PROBE, url], { encoding: "utf8" })) as number[];
  assert.deepEqual(killed, [claude.pid]);
  const [, signal] = await exited;
  assert.equal(signal, "SIGKILL");
  for (const p of others) assert.equal(p.exitCode ?? p.signalCode, null, `pid ${p.pid} still runs`);
});

test("TOKEN_PROBE takes the token of the Turn's claude, makes each call with it, and keeps it for the call after", async (t) => {
  // A local stand-in for the model host, at a port of its own: the base URL is this test's alone.
  const seen: Array<{ method: string; path: string; key: string | undefined; body: unknown }> = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      seen.push({
        method: req.method!,
        path: req.url!,
        key: req.headers["x-api-key"] as string | undefined,
        body: raw ? JSON.parse(raw) : undefined,
      });
      res.writeHead(req.url === "/v1/messages/count_tokens" ? 200 : 403).end(`answer ${seen.length}`);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The temp folder of the probe: the token file is this test's alone.
  const tmp = mkdtempSync(join(tmpdir(), "e2e-token-probe-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const token = `tok-${randomBytes(8).toString("hex")}`;
  const claude = standIn(["--output-format", "stream-json"], { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: token });
  // A process with the argv of a guest harness and another model host: its key is not the Turn's.
  const other = standIn(["--output-format", "stream-json"], {
    ANTHROPIC_BASE_URL: `${url}0`,
    ANTHROPIC_API_KEY: "tok-not-this-turns",
  });
  t.after(() => {
    for (const p of [claude, other]) p.kill("SIGKILL");
  });
  await Promise.all([claude, other].map((p) => once(p, "spawn")));
  const probe = async (mode: string) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["-e", TOKEN_PROBE, url, mode, "model-a", "model-b", "web_search_x"],
      { encoding: "utf8", env: { PATH: process.env.PATH ?? "", TMPDIR: tmp } },
    );
    return JSON.parse(stdout) as Record<string, { status?: number; body?: string; error?: string }>;
  };

  const live = await probe("live");
  assert.deepEqual(Object.fromEntries(Object.entries(live).map(([k, v]) => [k, v.status])), {
    admitted: 200,
    model: 403,
    path: 403,
    serverTool: 403,
  });
  assert.equal(live.admitted!.body, "answer 1");
  const messages = [{ role: "user", content: "hi" }];
  assert.deepEqual(seen, [
    { method: "POST", path: "/v1/messages/count_tokens", key: token, body: { model: "model-a", messages } },
    { method: "POST", path: "/v1/messages", key: token, body: { model: "model-b", max_tokens: 16, messages } },
    { method: "GET", path: "/v1/models", key: token, body: undefined },
    {
      method: "POST",
      path: "/v1/messages",
      key: token,
      body: { model: "model-a", max_tokens: 16, messages, tools: [{ type: "web_search_x", name: "web_search" }] },
    },
  ]);
  const file = join(tmp, "e2e-guest-token");
  assert.equal(readFileSync(file, "utf8"), token);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  // After the Turn: no claude, and the kept token makes the one call.
  claude.kill("SIGKILL");
  await once(claude, "exit");
  const after = await probe("after");
  assert.deepEqual(after, { after: { status: 403, body: "answer 5" } });
  assert.deepEqual(seen[4], {
    method: "POST",
    path: "/v1/messages",
    key: token,
    body: { model: "model-a", max_tokens: 16, messages },
  });

  // With no claude of the Turn, `live` finds no token, and calls nothing.
  assert.deepEqual(await probe("live"), { error: "no claude process with a token" });
  assert.equal(seen.length, 5);
});
