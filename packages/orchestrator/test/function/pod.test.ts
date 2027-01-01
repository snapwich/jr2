// The program in the pod of a function (ADR-0058, ADR-0090), as a real process: a small Orchestrator dials it with the real
// TLS, sends the tree of an Assembly, and speaks the real frames. Its functions are real workflow files
// (test/fixtures/functions/pod).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { connect, type TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { makeKeyCert } from "@jr2/agent-protocol/key-cert";
import { FUNCTION_ENV, encodeFrame, type FunctionAddress, type ToFunction } from "../../src/effects/function-wire.ts";
import {
  Connection,
  VALUE,
  begin,
  dial,
  imageFolder,
  queryAt,
  scriptAt,
  startOf,
  startPod,
  type KeyedPod,
} from "./_orchestrator.ts";

const scriptPod = (t: TestContext): Promise<KeyedPod> => startPod(t, "script");
const queryPod = (t: TestContext): Promise<KeyedPod> => startPod(t, "query");
const message = (result: unknown): string => (result as { message: string }).message;
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** The connection closed. An error before it is the alert of the pod. */
const closed = (socket: TLSSocket): Promise<void> => {
  socket.on("error", () => {});
  return new Promise((resolve) => socket.on("close", () => resolve()));
};
const until = async (what: () => boolean): Promise<void> => {
  while (!what()) await new Promise((resolve) => setTimeout(resolve, 20));
};

// --- The listener ---------------------------------------------------------------------------------------------------

test("the pod gives its value to the one key that it was given, and nothing to another dialer", async (t) => {
  const pod = await scriptPod(t);
  const got = async (own = pod.key): Promise<string> => {
    const socket = await dial(pod, own).catch(() => undefined);
    if (socket === undefined) return "";
    let text = "";
    socket.on("data", (bytes) => (text += bytes));
    // A dialer that sends first gets no more than one that waits.
    socket.write(encodeFrame({ frame: "attach", function: "f" }));
    await Promise.race([closed(socket), new Promise((resolve) => setTimeout(resolve, 300))]);
    socket.destroy();
    return text;
  };
  assert.equal((await got()).slice(0, VALUE.length), VALUE);
  assert.equal(await got(makeKeyCert()), "");
  // With no certificate.
  const none = connect({ host: "127.0.0.1", port: pod.port, rejectUnauthorized: false });
  let text = "";
  none.on("data", (bytes) => (text += bytes));
  await closed(none);
  assert.equal(text, "");
  // TLS 1.2 with the right key.
  const old = connect({
    host: "127.0.0.1",
    port: pod.port,
    rejectUnauthorized: false,
    key: pod.key.keyPem,
    cert: pod.key.certPem,
    maxVersion: "TLSv1.2",
  });
  await closed(old);
  assert.match(pod.log(), /^jr2\.function kind=script event=refuse-dial reason=/m);
  // The pod still answers the Orchestrator.
  assert.equal((await got()).slice(0, VALUE.length), VALUE);
});

test("the pod sends the value before the Orchestrator sends a byte, and a session is not resumed", async (t) => {
  const pod = await scriptPod(t);
  const options = { host: "127.0.0.1", port: pod.port, rejectUnauthorized: false };
  const first = connect({ ...options, key: pod.key.keyPem, cert: pod.key.certPem });
  let session: Buffer | undefined;
  first.on("session", (one) => (session = one));
  const [value] = (await once(first, "data")) as [Buffer];
  assert.equal(value.toString(), VALUE);
  first.destroy();
  assert.ok(session !== undefined);
  // The session of the first connection, with no key of its own: the pod wants the whole handshake.
  const second = connect({ ...options, session });
  let text = "";
  second.on("data", (bytes) => (text += bytes));
  await closed(second);
  assert.equal(text, "");
});

test("a frame that breaks the wire closes the connection, and the pod goes on", async (t) => {
  const pod = await scriptPod(t);
  const one = await Connection.open(pod, "script");
  one.send({ frame: "end" });
  await closed(one.socket);
  const two = await Connection.open(pod, "script", { attach: true });
  two.send({ frame: "attach", function: "nobody" });
  assert.equal((await two.next()).head.frame, "gone");
  assert.match(pod.log(), /event=refuse reason="`start` or `attach` is the first frame/);
});

test("the program ends with a line that names what is wrong in its env, and it never prints the value", () => {
  const main = fileURLToPath(new URL("../../src/function/main.ts", import.meta.url));
  const good = {
    [FUNCTION_ENV.kind]: "script",
    [FUNCTION_ENV.orchestratorKey]: makeKeyCert().publicKey,
    [FUNCTION_ENV.value]: VALUE,
  };
  const run = (env: Record<string, string>, cwd = imageFolder()) =>
    spawnSync(process.execPath, [main], { cwd, env: { ...good, ...env }, encoding: "utf8" });
  for (const [env, said] of [
    [{ [FUNCTION_ENV.kind]: "command" }, /^jr2\.function event=exit error="JR2_FUNCTION_KIND is script or query"/m],
    [{ [FUNCTION_ENV.orchestratorKey]: "abc" }, /kind=script event=exit error="JR2_ORCHESTRATOR_KEY is no key/],
    [{ [FUNCTION_ENV.value]: `${VALUE}0` }, /event=exit error="JR2_FUNCTION_VALUE is no value/],
  ] as const) {
    const { status, stderr } = run(env);
    assert.equal(status, 1, stderr);
    assert.match(stderr, said);
    assert.doesNotMatch(stderr, new RegExp(VALUE));
  }
  assert.match(run({}, "/").stderr, /has no @jr2\/orchestrator/);
});

// --- The tree and the function ------------------------------------------------------------------------------------------

test("the pod asks for the tree one time, and each function is a new process that keeps nothing", async (t) => {
  const pod = await scriptPod(t);
  const first = await begin(pod, "script", scriptAt("count"));
  const one = (await first.result()) as { value: { runs: number; pid: number; env: Record<string, string> } };
  await first.end();
  assert.deepEqual(first.lines, ["the top of the file"]);

  // `begin` sends the tree only when the pod asks, so look at the first frame of the second function here.
  const second = await Connection.open(pod, "script");
  second.send(startOf("script", scriptAt("count"), "second"));
  await second.expect("started");
  const two = (await second.result()) as typeof one;
  assert.equal(one.value.runs, 1);
  assert.equal(two.value.runs, 1);
  assert.notEqual(one.value.pid, two.value.pid);
  assert.notEqual(one.value.pid, pod.process.pid);
  const ofJr2 = [...Object.values(FUNCTION_ENV), "MALLOC_MMAP_THRESHOLD_"];
  for (const name of ofJr2) assert.ok(!(name in one.value.env), name);
  await until(() => !alive(one.value.pid) && !alive(two.value.pid));
  // The tree is in the temporary folder, and nothing else is.
  const [folder, ...rest] = readdirSync(pod.temporary).filter((name) => name.startsWith("jr2-function-"));
  assert.deepEqual(rest, []);
  assert.equal(readdirSync(join(pod.temporary, folder!)).length, 2);
});

test("the absent input of a Script is an empty object, and that of a Query is undefined", async (t) => {
  const pod = await scriptPod(t);
  const absent = await begin(pod, "script", scriptAt("absent"));
  assert.deepEqual(await absent.result(), { value: { input: {} } });
});

test("an address, a kind or a workflow file that is wrong gives `no-function`, and nothing starts", async (t) => {
  const pod = await scriptPod(t);
  const refused = async (address: FunctionAddress, change: Partial<ToFunction> = {}, id = JSON.stringify(address)) => {
    const connection = await Connection.open(pod, "script");
    const name = Buffer.from(id).toString("hex").slice(0, 100) + Object.keys(change).join("");
    connection.send({ ...startOf("script", address, name), ...change } as ToFunction);
    const { head } = await connection.next();
    if (head.frame === "want-tree") await connection.sendTree();
    const result = head.frame === "result" ? head : await connection.result();
    await connection.end();
    assert.equal((result as { outcome: string }).outcome, "no-function");
    return message(result);
  };
  assert.match(await refused(scriptAt("nobody")), /no slot of machine "body" is at nobody/);
  assert.match(await refused(queryAt("pid")), /workflows\/queries\.ts: pid is a Query, and this is a script pod/);
  assert.match(
    await refused(scriptAt("count"), { kind: "query" }),
    /this is a script pod, and the start is of a query/,
  );
  assert.match(await refused(scriptAt("count"), { cwd: undefined }), /names no working directory/);
  assert.match(
    await refused({ ...scriptAt("count"), file: "workflows/none.ts" }),
    /did not load .* 'workflows\/none\.ts'/,
  );
  const config = await refused({ file: "workflows/config.ts", path: [{ actor: "a" }] });
  assert.match(
    config,
    /workflows\/config\.ts needs jr2\.config\.ts when it loads, and the pod of a function does not get/,
  );
  assert.doesNotMatch(config, new RegExp(pod.temporary));
  assert.match(
    await refused(scriptAt("count"), { assembly: "ba9876543210" }),
    /holds the tree of the Assembly 0123456789ab, and not of ba9876543210/,
  );
});

test("an archive that leaves the folder of the tree is refused, and writes nothing", async (t) => {
  const pod = await scriptPod(t);
  const evil = join(pod.temporary, "evil");
  for (const [name, said] of [
    [evil, /starts with '\/'/],
    ["../evil", /holds a '\.\.' segment/],
    ["workflows/../../evil", /holds a '\.\.' segment/],
  ] as const) {
    const connection = await Connection.open(pod, "script");
    connection.send(startOf("script", scriptAt("count"), `f${name.length}`));
    await connection.expect("want-tree");
    connection.send({ frame: "tree" }, tarOf(name));
    connection.send({ frame: "tree-end" });
    const { head } = await connection.expect("result");
    assert.equal(head.outcome, "no-function");
    assert.match(message(head), said);
    await connection.end();
  }
  assert.ok(!existsSync(evil));
  assert.ok(!readdirSync(pod.temporary).some((name) => name.includes("evil")));
  // A good tree still comes in.
  const good = await begin(pod, "script", scriptAt("absent"));
  assert.deepEqual(await good.result(), { value: { input: {} } });
});

/** A ustar archive with one file of this name, which `packAssembly` does not make. */
function tarOf(name: string): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0);
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write("00000000000\0", 124);
  block.write("00000000000\0", 136);
  block.write("        0", 148);
  block.write("ustar\u000000", 257, "latin1");
  const sum = block.reduce((all, byte) => all + byte, 0);
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([block, Buffer.alloc(1024)]);
}

test("two Scripts of one pod run at one time, each on its own connection", async (t) => {
  const pod = await scriptPod(t);
  // Both start before the pod has a tree, so each connection brings one.
  const [a, b] = await Promise.all([
    begin(pod, "script", scriptAt("verify"), { ref: "a" }),
    begin(pod, "script", scriptAt("verify"), { ref: "b" }),
  ]);
  const [asksB] = await b.requests(1);
  const [asksA] = await a.requests(1);
  assert.deepEqual((asksA!.ask as { argv: string[] }).argv, ["git", "rev-parse", "a"]);
  assert.deepEqual((asksB!.ask as { argv: string[] }).argv, ["git", "rev-parse", "b"]);
  b.exited(1, "sha-b\n");
  assert.deepEqual(await b.result(), { value: { sha: "sha-b", cwd: "/work/app/main", name: "B" } });
  await b.end();
  a.exited(1, "sha-a\n");
  assert.deepEqual(await a.result(), { value: { sha: "sha-a", cwd: "/work/app/main", name: "A" } });
});

// --- The life of a function ---------------------------------------------------------------------------------------------

test("a function goes on while no Orchestrator is there, and an attach gets what it missed", async (t) => {
  const pod = await scriptPod(t);
  const first = await begin(pod, "script", scriptAt("programs"), { count: 3 });
  await first.requests(3);
  first.exited(2, "two");
  first.socket.destroy();

  const second = await Connection.open(pod, "script", { attach: true, last: 3 });
  second.send({ frame: "attach", function: first.id });
  await second.expect("started");
  const again = await second.requests(2);
  assert.deepEqual(again.map(({ request }) => request), [1, 3]); // prettier-ignore
  second.exited(3, "three");
  second.exited(1, "one");
  const kept = await second.expect("result");
  assert.equal(Buffer.from(kept.body).toString(), '["one","two","three"]');
  second.socket.destroy();

  // The kept result, for an attach and for a start of the same function.
  for (const head of [
    { frame: "attach", function: first.id } as const,
    startOf("script", scriptAt("programs"), first.id),
  ]) {
    const third = await Connection.open(pod, "script", { attach: true });
    third.send(head);
    await third.expect("started");
    assert.deepEqual(await third.result(), { value: ["one", "two", "three"] });
    if (head.frame === "attach") third.socket.destroy();
    else await third.end();
  }
  // After the end there is no result, and the function does not start again.
  const gone = await Connection.open(pod, "script", { attach: true });
  gone.send({ frame: "attach", function: first.id });
  await gone.expect("gone");
  const late = await Connection.open(pod, "script");
  late.send(startOf("script", scriptAt("programs"), first.id));
  await assert.rejects(late.next(), /the pod closed the connection/);
});

test("the lines that wait for an Orchestrator that does not read come before the result", async (t) => {
  const pod = await scriptPod(t);
  const run = await begin(pod, "script", scriptAt("fills"));
  run.socket.pause();
  await new Promise((resolve) => setTimeout(resolve, 2500));
  run.socket.resume();
  await run.requests(2);
  assert.deepEqual(await run.result(), { value: "done" });
  assert.deepEqual(run.lines, ["the top of the file", "the last line"]);
  // `end` closes the connection, so each frame that the pod sent came before it.
  await run.end();
  assert.deepEqual(await run.within(0), []);
  assert.equal(run.fault, undefined);
});

test("a new connection for a function takes the place of the old one", async (t) => {
  const pod = await scriptPod(t);
  const old = await begin(pod, "script", scriptAt("verify"), { ref: "a" });
  await old.requests(1);
  const next = await Connection.open(pod, "script", { attach: true });
  next.send({ frame: "attach", function: old.id });
  await next.expect("started");
  await next.requests(1);
  await assert.rejects(old.next(), /the pod closed the connection/);
  next.exited(1, "sha");
  assert.equal(((await next.result()) as { value: { sha: string } }).value.sha, "sha");
});

test("an attach before the tree came gets `want-tree` again", async (t) => {
  const pod = await scriptPod(t);
  const first = await Connection.open(pod, "script");
  first.send(startOf("script", scriptAt("absent"), "f"));
  await first.expect("want-tree");
  first.send({ frame: "tree" }, Buffer.alloc(512, 1));
  first.socket.destroy();
  const second = await Connection.open(pod, "script", { attach: true });
  second.send({ frame: "attach", function: "f" });
  await second.expect("want-tree");
  await second.sendTree();
  await second.expect("started");
  assert.deepEqual(await second.result(), { value: { input: {} } });
});

test("a script pod runs 4 functions at one time: the next ones wait in their order, and one that ends while it waits gets no process", async (t) => {
  const pod = await scriptPod(t);
  const four = [];
  for (let n = 0; n < 4; n++) four.push(await begin(pod, "script", scriptAt("hangs")));
  const wait = async (id: string, opened = {}): Promise<Connection> => {
    const connection = await Connection.open(pod, "script", opened);
    connection.send(startOf("script", scriptAt("hangs"), id));
    assert.equal((await connection.expect("place")).head.has, false);
    return connection;
  };
  const first = await wait("w1");
  const second = await wait("w2");
  let third = await wait("w3");
  // A new connection hears the wait again.
  third.socket.destroy();
  third = await wait("w3");
  assert.deepEqual(await first.within(300), []);
  await first.end();
  await four[0]!.end();
  assert.equal((await second.expect("place")).head.has, true);
  await second.expect("started");
  assert.deepEqual(await third.within(300), []);
  await four[1]!.end();
  assert.equal((await third.expect("place")).head.has, true);
  await third.expect("started");
});

test("the end of a function kills its process and what it started, and the function cannot catch it", async (t) => {
  const pod = await scriptPod(t);
  const run = await begin(pod, "script", scriptAt("hangs"));
  await run.expect("request");
  const [own, child] = run.lines.at(-1)!.split(" ").map(Number) as [number, number];
  assert.ok(alive(own) && alive(child));
  await run.end();
  await until(() => !alive(own) && !alive(child));
  assert.deepEqual(await run.within(0), []);
});

test("the processes of the functions end with the program of the pod", async (t) => {
  const pod = await scriptPod(t);
  const run = await begin(pod, "script", scriptAt("hangs"));
  await run.expect("request");
  const own = Number(run.lines.at(-1)!.split(" ")[0]);
  // No signal handler runs: the process of the function sees that its listener is gone.
  pod.process.kill("SIGKILL");
  await until(() => !alive(own));
});

test("a query pod serves one Query", async (t) => {
  const pod = await queryPod(t);
  const first = await begin(pod, "query", queryAt("pid"));
  await first.result();
  await first.end();
  const second = await Connection.open(pod, "query");
  second.send(startOf("query", queryAt("pid"), "second"));
  const { head } = await second.next();
  assert.match(message(head), /a query pod serves one Query/);
});

test("a query pod starts through jr2-launch: each process of the function has the filter, and Node works", async (t) => {
  const server = createServer((_req, res) => void res.end("the body")).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = await begin(await queryPod(t), "query", queryAt("node"), { url });
  const { value } = (await run.result()) as { value: any };
  for (const status of [value.own, value.child]) {
    assert.match(status, /^NoNewPrivs:\t1$/m);
    assert.match(status, /^Seccomp:\t2$/m);
  }
  assert.equal(value.worker, "a thread");
  assert.match(value.lookup, /^(127\.0\.0\.1|::1)$/);
  assert.ok(value.interfaces.includes("lo"));
  assert.equal(value.fetched, "the body");
});

// --- The result ---------------------------------------------------------------------------------------------------------

test("a value with no JSON form, or above 1 MiB, is `invalid`", async (t) => {
  const pod = await scriptPod(t);
  const invalid = async (what: string): Promise<unknown> => {
    const run = await begin(pod, "script", scriptAt("returns"), { what });
    const result = await run.result();
    await run.end();
    return result;
  };
  for (const [what, said] of [
    ["nothing", /the function returned no value/],
    ["circle", /the value has no JSON form: .*circular/],
    ["long", /the value has 1048578 bytes as JSON, and its bound is 1 MiB/],
    ["trap", /the value has the key __proto__/],
  ] as const) {
    const result = await invalid(what);
    assert.equal((result as { outcome: string }).outcome, "invalid", what);
    assert.match(message(result), said);
  }
  assert.equal(((await invalid("full")) as { value: string }).value.length, (1 << 20) - 2);
});

test("a function that throws, ends its process or leaves an error that nobody holds gives `threw`", async (t) => {
  const pod = await scriptPod(t);
  const threw = async (what: string): Promise<string> => {
    const run = await begin(pod, "script", scriptAt("throws"), { what });
    const result = await run.result();
    await run.end();
    assert.equal((result as { outcome: string }).outcome, "threw", what);
    return message(result);
  };
  assert.equal(await threw("error"), "the version is wrong");
  const long = await threw("long");
  assert.equal(long.length, 4096);
  assert.ok(long.endsWith("…"));
  assert.equal(await threw("text"), "it threw a text");
  assert.match(await threw("exit"), /the process of the function ended with exit code 3 before the function returned/);
  assert.equal(await threw("timer"), "in a timer");
  assert.equal(await threw("unheld"), "nobody held it");
});

// --- $ ------------------------------------------------------------------------------------------------------------------

test("a program that fails throws a ProgramError, and `nothrow` gives it as data", async (t) => {
  const pod = await scriptPod(t);
  const plain = await begin(pod, "script", scriptAt("fails"));
  await plain.requests(1);
  plain.exited(1, "", "  2 tests failed\n", 7);
  assert.deepEqual(await plain.result(), {
    frame: "result",
    outcome: "threw",
    message: "`npm test` ended with exit code 7: 2 tests failed",
  });

  const caught = async (answer: object, input: object = {}): Promise<unknown> => {
    const run = await begin(pod, "script", scriptAt("catches"), input);
    await run.requests(1);
    run.send({ frame: "answer", request: 1, answer: { call: "program", ...answer } } as ToFunction);
    const result = (await run.result()) as { value: unknown };
    await run.end();
    return result.value;
  };
  const wrote = { stdout: 0, stderr: 0, cut: false };
  assert.deepEqual(await caught({ outcome: "timeout", ...wrote }), {
    code: null,
    stderr: "",
    cut: false,
    ok: false,
    outcome: "timeout",
    message: "`npm test` ran past its timeout",
  });
  assert.deepEqual(await caught({ outcome: "killed", signal: "SIGKILL", ...wrote }), {
    code: null,
    stderr: "",
    cut: false,
    ok: false,
    outcome: "killed",
    message: "`npm test` was killed by SIGKILL",
  });
  // jr2's own word for a program that did not start is the exit code 127.
  assert.deepEqual(await caught({ outcome: "not-started", reason: "npm: not found" }), {
    code: 127,
    stderr: "npm: not found",
    cut: false,
    ok: false,
    outcome: "exited",
    message: "`npm test` did not start: npm: not found",
  });
  // A cut output throws also when the program exited with 0.
  const cut = (await caught({ outcome: "exited", code: 0, ...wrote, cut: true })) as { ok: boolean; message: string };
  assert.equal(cut.ok, true);
  assert.match(cut.message, /wrote more than its bound of 1048576 bytes.*raise `maxOutput`/);

  const data = await begin(pod, "script", scriptAt("catches"));
  await data.requests(1);
  data.exited(1, "ok");
  await data.requests(1);
  data.exited(2, "é", "warn", 1);
  assert.deepEqual(await data.result(), {
    value: { ok: false, outcome: "exited", code: 1, stdout: "é", stderr: "warn", cut: false },
  });
});

test("the options of a program are its request, and a program has at most what is left of the Script", async (t) => {
  const pod = await scriptPod(t);
  const run = await begin(pod, "script", scriptAt("options"));
  const first = await run.expect("request");
  assert.deepEqual(first.head.ask, {
    call: "program",
    argv: ["npm", "a", "b"],
    env: { CI: "1" },
    cwd: "packages/a",
    stdin: true,
    timeoutMs: 120_000,
    maxOutput: 2 << 20,
  });
  assert.equal(Buffer.from(first.body).toString(), "in");
  run.exited(1);
  const ask = (await run.requests(1))[0]!.ask as { timeoutMs: number; argv: string[]; maxOutput: number };
  assert.deepEqual(ask.argv, ["sh", "-c", "ls | wc -l"]);
  assert.equal(ask.maxOutput, 1 << 20);
  assert.ok(ask.timeoutMs <= 600_000 && ask.timeoutMs > 500_000, String(ask.timeoutMs));
  run.exited(2);
  assert.deepEqual(await run.result(), { value: "done" });
});

test("the file calls give text, bytes, and the error of the system", async (t) => {
  const pod = await scriptPod(t);
  const run = await begin(pod, "script", scriptAt("files"));
  const written = await run.expect("request");
  assert.deepEqual(written.head.ask, { call: "write", path: "a/b.txt" });
  assert.equal(Buffer.from(written.body).toString(), "é");
  run.send({ frame: "answer", request: 1, answer: { call: "write" } });
  for (const [request, maxOutput] of [
    [2, 1 << 20],
    [3, 4096],
  ] as const) {
    assert.deepEqual((await run.requests(1))[0]!.ask, { call: "read", path: "a/b.txt", maxOutput });
    run.send({ frame: "answer", request, answer: { call: "read", size: 2 } }, Buffer.from("é"));
  }
  await run.requests(1);
  run.send({ frame: "answer", request: 4, answer: { call: "failed", error: "ENOENT", reason: "no such file" } });
  await run.requests(1);
  run.send({ frame: "answer", request: 5, answer: { call: "exists", exists: true } });
  assert.deepEqual(await run.result(), {
    value: {
      text: "é",
      bytes: [0xc3, 0xa9],
      there: true,
      missing: { code: "ENOENT", message: '$.read("none"): no such file' },
    },
  });
});

test("at most 8 programs run at one time, and at most 32 MiB of output is in flight", async (t) => {
  const pod = await scriptPod(t);
  const run = await begin(pod, "script", scriptAt("programs"), { count: 20 });
  await run.requests(8);
  assert.deepEqual(await run.within(200), []);
  run.exited(5);
  assert.equal((await run.requests(1))[0]!.request, 9);
  assert.deepEqual(await run.within(100), []);
  await run.end();

  // Each program has 2 streams of 8 MiB, so 2 programs are the 32 MiB.
  const heavy = await begin(pod, "script", scriptAt("heavy"), { count: 3, maxOutput: "8Mi" });
  await heavy.requests(2);
  assert.deepEqual(await heavy.within(200), []);
  heavy.exited(1);
  await heavy.requests(1);
});

test("a line of `$.log` and of `console` is a line of the feed, with no control character", async (t) => {
  const pod = await scriptPod(t);
  const run = await begin(pod, "script", scriptAt("logs"));
  assert.deepEqual(await run.result(), { value: "done" });
  assert.deepEqual(run.lines, ["the top of the file", "one", "two red", "an error { a: 1 }"]);
});

// --- calls -----------------------------------------------------------------------------------------------------------------

const response = (status: number, body: string, more: object = {}) => ({
  outcome: "response",
  status,
  headers: { "x-a": "b" },
  contentType: "application/json",
  size: body.length,
  body,
  ...more,
});

test("a Query sends the name of a call and its input, and reads each answer", async (t) => {
  const pod = await queryPod(t);
  const run = await begin(pod, "query", queryAt("pages"));
  for (const [request, items] of [
    [1, "[1,2]"],
    [2, "[3]"],
    [3, "[]"],
  ] as const) {
    const { head, body } = await run.expect("request");
    assert.deepEqual(head, { frame: "request", request, ask: { call: "effect", name: "runs" } });
    assert.equal(Buffer.from(body).toString(), `{"page":${request}}`);
    run.output(request, response(200, items));
  }
  assert.deepEqual(await run.result(), { value: { found: [1, 2, 3], status: 200 } });
});

test("each failure of a call throws a CallError with what the server said", async (t) => {
  const one = async (name: string, output: object | { refused: string }, options?: object): Promise<any> => {
    const pod = await queryPod(t);
    const run = await begin(pod, "query", queryAt("one"), { name, options });
    await run.requests(1);
    if ("refused" in output) run.send({ frame: "refused", request: 1, reason: output.refused as string });
    else run.output(1, output);
    const { value } = (await run.result()) as { value: unknown };
    pod.process.kill("SIGTERM");
    return value;
  };
  const cases: [name: string, output: object, options: object | undefined, gives: object][] = [
    [
      "runs",
      response(503, "later"),
      undefined,
      { threw: { call: "runs", outcome: "response", status: 503, headers: { "x-a": "b" }, body: "later", reason: "status 503: later" } },
    ],
    ["runs", { outcome: "unreachable", reason: "no route" }, undefined, { threw: { call: "runs", outcome: "unreachable", reason: "no route" } }],
    // A status that the call takes is data, and another one is not.
    ["runs", response(404, "none"), { nothrow: [404] }, { gave: response(404, "none") }],
    ["pull", { outcome: "unknown", reason: "cut" }, { nothrow: true }, { gave: { outcome: "unknown", reason: "cut" } }],
    ["runs", { refused: "the input is wrong" }, undefined, { threw: { call: "runs", outcome: "refused", reason: "the input is wrong" } }],
    [
      "tool",
      { outcome: "returned", isError: true, text: "no index" },
      undefined,
      { threw: { call: "tool", outcome: "returned", body: "no index", reason: "the tool gave an error: no index" } },
    ],
    ["tool", { outcome: "returned", isError: false, text: "a" }, undefined, { gave: { outcome: "returned", isError: false, text: "a" } }],
  ]; // prettier-ignore
  await Promise.all(
    cases.map(async ([name, output, options, gives]) => assert.deepEqual(await one(name, output, options), gives)),
  );

  const { body: _body, ...answered } = response(200, '{"title":"a"}');
  assert.deepEqual(await one("pull", response(200, '{"title":"a"}')), { gave: { ...answered, value: { title: "a" } } });
  const invalid = await one("pull", response(200, '{"title":1}'));
  assert.equal(invalid.threw.outcome, "invalid");
  assert.equal(invalid.threw.status, 200);
  assert.equal(invalid.threw.body, '{"title":1}');
  assert.match(invalid.threw.reason, /the output schema refused the body — title: /);
  for (const name of ["runs", "pull"]) {
    const cut = await one(name, response(200, "{", { truncated: true }));
    assert.match(cut.threw.reason, /longer than maxBody \(4194304 bytes\)/);
  }
  // The value of a call is in no ledger, so only the bound of the body holds for it.
  const title = await begin(await queryPod(t), "query", queryAt("title"));
  await title.requests(1);
  title.output(1, response(200, JSON.stringify({ title: "x".repeat(2 << 20) })));
  assert.deepEqual(await title.result(), { value: 2 << 20 });
});

test("a Query has at most 8 calls and 32 MiB of bodies in flight, and `maxCalls` in all", async (t) => {
  const many = async (name: string, atOnce: number) => {
    const run = await begin(await queryPod(t), "query", queryAt("many"), { name, count: 10 });
    await run.requests(atOnce);
    assert.deepEqual(await run.within(200), []);
    run.output(1, response(200, "[]"));
    await run.requests(1);
  };
  // 4 MiB for each body, and 16 MiB.
  await Promise.all([many("runs", 8), many("large", 2)]);

  const few = await begin(await queryPod(t), "query", queryAt("few"));
  for (const request of [1, 2]) {
    await few.requests(1);
    few.output(request, response(200, "[]"));
  }
  assert.match(message(await few.result()), /this Query made 2 calls, which is its bound: raise `maxCalls`/);
});

test("`retry` calls again after a status that can pass", async (t) => {
  const run = await begin(await queryPod(t), "query", queryAt("again"));
  await run.requests(1);
  run.output(1, response(503, "", { headers: { "retry-after": "0" } }));
  await run.requests(1);
  run.output(2, response(200, "[]"));
  assert.deepEqual(await run.result(), { value: 200 });
});
