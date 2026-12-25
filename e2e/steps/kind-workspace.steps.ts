// @kind steps for the `jr2 workspace` verbs (ADR-0009, ADR-0012, ADR-0021, ADR-0076) and the kept
// conversation of a real Harness (ADR-0023). The verbs read the Sandbox CRs over the kube API: the
// steps run the real `jr2` binary in the scenario's namespace and read the CRs with kubectl.

import { After, Then, When } from "@cucumber/cucumber";
import { SANDBOX_KIND } from "../lib/sandbox-cr.ts";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { connect } from "node:net";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { ANNOTATION_WORKSPACE_PATH, LABEL_SANDBOX_WORKSPACE, workspaceLabel } from "@jr2/orchestrator/internal";
import { kubectl, SANDBOX_CONTAINER, toolResultWith, waitForReadySandbox } from "./kind.steps.ts";
import { E2EWorld } from "./world.ts";

type Row = { handle: string; name: string; runId: string; path: string; hold: string };

/** The run's Workspace handle, as `jr2 workspace ls` printed it. */
const handles = new WeakMap<E2EWorld, string>();

/** The Sandbox CR of the run, whole: its labels and annotations. */
async function sandboxCr(
  world: E2EWorld,
): Promise<{ metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> } }> {
  const name = (await waitForReadySandbox(world)).metadata.name;
  return JSON.parse(await kubectl(world, ["get", SANDBOX_KIND, name, "-o", "json"])) as {
    metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  };
}

/** The handle of the run's Workspace: from `ls`, or else from the CR as `ls` makes it. */
async function handleOf(world: E2EWorld): Promise<string> {
  const known = handles.get(world);
  if (known) return known;
  const cr = await sandboxCr(world);
  const path = cr.metadata.annotations?.[ANNOTATION_WORKSPACE_PATH];
  assert.ok(path, `the Sandbox ${cr.metadata.name} names its Workspace path`);
  const handle = `${world.runId!.slice(0, 8)}/${path}`;
  handles.set(world, handle);
  return handle;
}

Then(
  "the run's Sandbox carries its Workspace path in the jr2.dev\\/workspace label",
  async function (this: E2EWorld): Promise<void> {
    const cr = await sandboxCr(this);
    const path = cr.metadata.annotations?.[ANNOTATION_WORKSPACE_PATH];
    assert.ok(path, `the Sandbox names its Workspace path: ${JSON.stringify(cr.metadata.annotations)}`);
    const label = cr.metadata.labels?.[LABEL_SANDBOX_WORKSPACE];
    assert.equal(label, workspaceLabel(path));
    // The label is for a selector: kubectl finds the Sandbox by it.
    const found = await kubectl(this, [
      "get",
      SANDBOX_KIND,
      "-l",
      `${LABEL_SANDBOX_WORKSPACE}=${label},jr2.dev/run=${this.runId}`,
      "-o",
      "jsonpath={.items[*].metadata.name}",
    ]);
    assert.equal(found.trim(), cr.metadata.name);
  },
);

When("I list the run's Workspaces", async function (this: E2EWorld): Promise<void> {
  const r = await this.runCli(["workspace", "ls", this.runId!, "--json"]);
  assert.equal(r.code, 0, `jr2 workspace ls failed: ${r.stderr}`);
});

Then(
  "the Workspace list has the run's Sandbox as {string}, by its handle",
  { timeout: 120_000 },
  async function (this: E2EWorld, hold: string): Promise<void> {
    // The hold mark changes a moment after the run ends (a kube patch): read the list again for a while.
    const started = Date.now();
    while (
      this.last?.code === 0 &&
      this.resultJson<{ workspaces: Row[] }>().workspaces[0]?.hold !== hold &&
      Date.now() - started < 60_000
    ) {
      await sleep(500);
      await this.runCli(["workspace", "ls", this.runId!, "--json"]);
    }
    const { workspaces } = this.resultJson<{ workspaces: Row[] }>();
    assert.equal(workspaces.length, 1, JSON.stringify(workspaces));
    const [row] = workspaces;
    assert.equal(row!.runId, this.runId);
    assert.ok(row!.path, "the row names the Workspace path");
    assert.equal(row!.handle, `${this.runId!.slice(0, 8)}/${row!.path}`);
    assert.equal(row!.hold, hold);
    handles.set(this, row!.handle);
  },
);

/** `jr2 workspace shell <ws> -- sh -c <command>`. The namespace flag goes before `--`, which ends
 * jr2's own words. */
When(
  "I run {string} in the run's Workspace with jr2 workspace shell",
  async function (this: E2EWorld, command: string): Promise<void> {
    const handle = await handleOf(this);
    await this.runCli(["workspace", "shell", handle, "-n", this.namespace!, "--", "sh", "-c", command], {
      namespaced: false,
    });
  },
);

/** `jr2 workspace shell <ws> --user -- sh -c <command>`: the User Container, not the Agents' domain. */
When(
  "I run {string} in the run's User Container with jr2 workspace shell --user",
  async function (this: E2EWorld, command: string): Promise<void> {
    const handle = await handleOf(this);
    await this.runCli(["workspace", "shell", handle, "--user", "-n", this.namespace!, "--", "sh", "-c", command], {
      namespaced: false,
    });
  },
);

Then("the shell's command exits 0 and prints {string}", function (this: E2EWorld, text: string): void {
  assert.equal(this.last?.code, 0, this.last?.stderr ?? "");
  assert.equal(this.last?.stdout.trim(), text);
});

/** The env that `jr2 workspace shell` printed, kept for the compare with the Agent's bash: a later
 * step runs other jr2 commands, and each one replaces `World.last`. */
const shellEnvs = new WeakMap<E2EWorld, string>();

/**
 * ADR-0076: the shell's env is the env of an Agent's program: the container's own env, with
 * /opt/jr2/bin last on PATH (ADR-0037) and git's `safe.bareRepository=explicit` (ADR-0080), and with
 * no proxy variable in any case (ADR-0084). The guest agent's own config (`JR2_GUEST_*`) holds the
 * values that say to its Custodian which pod it is (ADR-0084): no name of it, and no value of it
 * that is longer than a short word, reaches the shell. The values are read from the pod's spec.
 */
Then(
  "the shell's command exits 0 and its env is an Agent's program's, with no value of the guest agent's config",
  async function (this: E2EWorld): Promise<void> {
    assert.equal(this.last?.code, 0, this.last?.stderr ?? "");
    const env = this.last?.stdout ?? "";
    shellEnvs.set(this, env);
    const lines = env.split("\n");
    const path = lines.find((l) => l.startsWith("PATH="));
    assert.ok(path, `the shell printed its env: ${env}`);
    assert.match(path, /:\/opt\/jr2\/bin$/, "jr2's folder is last on PATH (ADR-0037)");
    const count = Number(/^GIT_CONFIG_COUNT=(\d+)$/m.exec(env)?.[1] ?? "0");
    const pins = Array.from({ length: count }, (_, i) => {
      const key = lines.find((l) => l.startsWith(`GIT_CONFIG_KEY_${i}=`))?.split("=")[1];
      const value = lines.find((l) => l.startsWith(`GIT_CONFIG_VALUE_${i}=`))?.split("=")[1];
      return `${key}=${value}`;
    });
    assert.ok(pins.includes("safe.bareRepository=explicit"), `git gets safe.bareRepository (ADR-0080): ${pins}`);
    const proxies = lines
      .map((l) => l.split("=")[0]!.toUpperCase())
      .filter((n) => ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"].includes(n));
    assert.deepEqual(proxies, [], "no proxy setting reaches the shell");
    assert.deepEqual(
      lines.filter((l) => l.startsWith("JR2_GUEST_")),
      [],
      "no name of the guest agent's config reaches the shell",
    );
    const pod = (await waitForReadySandbox(this)).metadata.name;
    const spec = JSON.parse(
      await kubectl(this, ["get", "pod", pod, "-o", `jsonpath={.spec.containers[?(@.name=="sandbox")].env}`]),
    ) as Array<{ name: string; value?: string }>;
    const config = spec.filter((e) => e.name.startsWith("JR2_GUEST_") && (e.value ?? "").length >= 16);
    assert.ok(
      config.some((e) => e.name === "JR2_GUEST_HARNESS_VALUE"),
      `the pod's spec holds the guest agent's config: ${spec.map((e) => e.name)}`,
    );
    for (const { name, value } of config) {
      assert.ok(!env.includes(value!), `the value of ${name} is not in the shell's env`);
    }
  },
);

/** The names that a shell sets in its own env, for itself: they are not the env that it was given. */
const SHELL_OWN = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);

/** Each `NAME=value` line of `env`'s output, with no name that a shell sets itself, sorted. A line
 * with no `=` continues the value of the line before it. The newline that ends the output ends the
 * last line: it is no part of a value (the tool result that the model reads has none). */
function envLines(text: string): string[] {
  const out: string[] = [];
  for (const line of text.replace(/\n$/, "").split("\n")) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(line)) out.push(line);
    else if (out.length > 0) out[out.length - 1] += `\n${line}`;
  }
  return out.filter((l) => !SHELL_OWN.has(l.slice(0, l.indexOf("=")))).sort();
}

/**
 * ADR-0076: the guest agent's own program "sets the env as it does for an Agent's program". The
 * shell's `env` (kept by the step that printed it) and the `env` of the Agent's bash Working tool, which the
 * Harness starts through the guest agent, are the same names with the same values, but for the
 * names that each shell sets itself.
 */
Then(
  "the shell's env is the env of the Agent's bash, but for the names that a shell sets itself",
  async function (this: E2EWorld): Promise<void> {
    const printed = shellEnvs.get(this);
    assert.ok(printed !== undefined, "a step before printed the shell's env");
    const shell = envLines(printed);
    const said = await toolResultWith(this, "AGENT-ENV");
    const agent = envLines(said.slice(said.indexOf("AGENT-ENV") + "AGENT-ENV".length));
    assert.ok(
      agent.some((l) => l.startsWith("PATH=")),
      `the Agent's bash printed its env: ${said}`,
    );
    const onlyShell = shell.filter((l) => !agent.includes(l));
    const onlyAgent = agent.filter((l) => !shell.includes(l));
    assert.deepEqual(
      { onlyShell, onlyAgent },
      { onlyShell: [], onlyAgent: [] },
      "the shell's env and the Agent's bash's env differ (ADR-0076)",
    );
  },
);

/** The server of the forward steps: a `kubectl exec` child that holds it until the scenario ends. */
const servers = new WeakMap<E2EWorld, ChildProcess>();

After({ tags: "@kind" }, function (this: E2EWorld): void {
  servers.get(this)?.kill("SIGTERM");
  servers.delete(this);
});

/** How many requests to `/together` the server holds until it answers them all: the proof that the
 * forward carries that many connections at once. */
const TOGETHER = 3;

When(
  "a server in the run's Sandbox answers {string} on port {int}",
  { timeout: 60_000 },
  async function (this: E2EWorld, text: string, port: number): Promise<void> {
    const pod = (await waitForReadySandbox(this)).metadata.name;
    // `/together` waits until TOGETHER of them are open, then answers each; each other path answers at once.
    const server =
      `const w=[];require("http").createServer((q,s)=>{if(q.url!=="/together")return s.end(${JSON.stringify(text)});` +
      `w.push(s);if(w.length>=${TOGETHER})w.splice(0).forEach((r)=>r.end(${JSON.stringify(text)}))}).listen(${port},"127.0.0.1")`;
    // The Sandbox Image's own node, on its PATH: jr2 brings no node into a Sandbox (ADR-0037).
    const exec = ["-n", this.namespace!, "exec", `pod/${pod}`, "-c", SANDBOX_CONTAINER, "--", "node", "-e"];
    // The exec holds the server for the scenario. Its output goes into the error below.
    const child = spawn("kubectl", [...exec, server]);
    servers.set(this, child);
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    // The probe says whether the server answers; an exec that fails is no "not yet", and fails the step.
    const probe = `fetch("http://127.0.0.1:${port}/").then(()=>console.log("up"),()=>console.log("down"))`;
    const started = Date.now();
    while (Date.now() - started < 45_000) {
      assert.equal(child.exitCode, null, `the server in the pod stopped: ${out}`);
      const answered = (await kubectl(this, [...exec.slice(2), probe])).trim() === "up";
      if (answered) return;
      await sleep(500);
    }
    throw new Error(`the server in the pod never answered on port ${port}: ${out}`);
  },
);

/** `jr2 workspace forward <ws> <port>` started, and the address that it printed. */
async function startForward(
  world: E2EWorld,
  port: number,
): Promise<{ child: ChildProcess; address: string; output: () => { stdout: string; stderr: string } }> {
  const handle = await handleOf(world);
  const started = world.startCli(["workspace", "forward", handle, String(port)]);
  let address = "";
  for (let i = 0; i < 300 && !address; i++) {
    address = /127\.0\.0\.1:\d+/.exec(started.output().stdout)?.[0] ?? "";
    if (!address) await sleep(100);
  }
  if (!address) started.child.kill("SIGINT");
  assert.ok(address, `forward printed its address: ${JSON.stringify(started.output())}`);
  return { ...started, address };
}

Then(
  "jr2 workspace forward to port {int} reaches it at the address it prints",
  { timeout: 120_000 },
  async function (this: E2EWorld, port: number): Promise<void> {
    const started = await startForward(this, port);
    try {
      const res = await fetch(`http://${started.address}/`);
      assert.equal(await res.text(), "hello from the pod");
      // The setup of one connection: one `kubectl exec` and the relay's dial, then one answer. Five
      // new connections, one after the other (HTTP/1.0: the server closes each).
      const [host, local] = started.address.split(":");
      const took: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const got = await new Promise<string>((resolve, reject) => {
          let text = "";
          const socket = connect({ host: host!, port: Number(local) }, () =>
            socket.write("GET / HTTP/1.0\r\nHost: pod\r\n\r\n"),
          );
          socket.on("data", (d: Buffer) => (text += d.toString()));
          socket.on("error", reject);
          socket.on("close", () => resolve(text));
        });
        took.push(Math.round(performance.now() - t0));
        assert.ok(got.includes("hello from the pod"), got);
      }
      console.log(`forward: a new connection's answer, in ms: ${took.join(", ")}`);
    } finally {
      started.child.kill("SIGINT");
    }
  },
);

Then(
  "jr2 workspace forward to port {int} carries three connections to it at once",
  { timeout: 120_000 },
  async function (this: E2EWorld, port: number): Promise<void> {
    const started = await startForward(this, port);
    try {
      // The server answers none of them until all three are open, so each answer proves the three.
      const answers = await Promise.all(
        Array.from({ length: TOGETHER }, () =>
          fetch(`http://${started.address}/together`, { signal: AbortSignal.timeout(60_000) }).then((r) => r.text()),
        ),
      );
      assert.deepEqual(answers, Array(TOGETHER).fill("hello from the pod"), JSON.stringify(started.output()));
    } finally {
      started.child.kill("SIGINT");
    }
  },
);

/** `<name>.jr2` is the handle that an ssh `Host *.jr2` ProxyCommand gives (ADR-0009). */
Then(
  "jr2 workspace forward --stdio to port {int}, by the Sandbox's name.jr2, carries one connection to it",
  { timeout: 120_000 },
  async function (this: E2EWorld, port: number): Promise<void> {
    const name = (await waitForReadySandbox(this)).metadata.name;
    const started = this.startCli(["workspace", "forward", `${name}.jr2`, String(port), "--stdio"]);
    const exited = new Promise<number | null>((r) => started.child.on("exit", (code) => r(code)));
    try {
      // HTTP/1.0: the server closes the connection after its answer, and the verb ends with it.
      started.child.stdin?.write("GET / HTTP/1.0\r\nHost: pod\r\n\r\n");
      let out = "";
      for (let i = 0; i < 300 && !out.includes("hello from the pod"); i++) {
        await sleep(100);
        out = started.output().stdout;
      }
      assert.match(out, /^HTTP\/1\.[01] 200/, `the answer came back on stdout: ${JSON.stringify(started.output())}`);
      assert.ok(out.includes("hello from the pod"));
      const code = await Promise.race([exited, sleep(30_000).then(() => "still running")]);
      assert.equal(code, 0, `the verb ended with its connection: ${JSON.stringify(started.output())}`);
    } finally {
      started.child.kill("SIGINT");
    }
  },
);

/** Every process below `root`, as `ps` lists them: pid and command. */
async function descendants(root: number): Promise<Array<{ pid: number; args: string }>> {
  const { stdout } = await promisify(execFile)("ps", ["-e", "-o", "pid=,ppid=,args="]);
  const rows = stdout
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3]! }));
  const found: Array<{ pid: number; args: string }> = [];
  const parents = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of rows) {
      if (parents.has(r.ppid) && !parents.has(r.pid)) {
        parents.add(r.pid);
        found.push({ pid: r.pid, args: r.args });
        grew = true;
      }
    }
  }
  return found;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

Then(
  "a SIGHUP, a SIGTERM and a Ctrl-C to jr2 workspace forward on port {int} each end every kubectl exec that it holds",
  { timeout: 300_000 },
  async function (this: E2EWorld, port: number): Promise<void> {
    for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const) {
      const started = await startForward(this, port);
      const [host, local] = started.address.split(":");
      // Two connections held open (HTTP/1.1 keep-alive), so two `kubectl exec` children live.
      const sockets = [connect({ host: host!, port: Number(local) }), connect({ host: host!, port: Number(local) })];
      try {
        const answered = sockets.map(
          (socket) =>
            new Promise<void>((resolve) => {
              let got = "";
              socket.on("data", (d: Buffer) => {
                got += d.toString();
                if (got.includes("hello from the pod")) resolve();
              });
              socket.write("GET / HTTP/1.1\r\nHost: pod\r\n\r\n");
            }),
        );
        await Promise.all(answered);
        const execs = (await descendants(started.child.pid!)).filter((p) => /\bkubectl\b.* exec /.test(p.args));
        assert.equal(execs.length, 2, `one kubectl exec for each connection: ${JSON.stringify(execs)}`);
        const exited = new Promise<number | null>((r) => started.child.on("exit", (code) => r(code)));
        started.child.kill(signal);
        assert.equal(await exited, 128 + osConstants.signals[signal], `the verb exits as ${signal} would end it`);
        for (let i = 0; i < 300 && execs.some((p) => alive(p.pid)); i++) await sleep(50);
        assert.deepEqual(
          execs.filter((p) => alive(p.pid)),
          [],
          `${signal}: no kubectl exec of the forward stays`,
        );
      } finally {
        for (const socket of sockets) socket.destroy();
        started.child.kill("SIGKILL");
      }
    }
  },
);

/** The scenario's throwaway ssh key: its folder, and the private key's path. */
const sshKeys = new WeakMap<E2EWorld, { dir: string; key: string }>();
/** The User Container image's user, whose sessions the sshd serves (ADR-0005). */
const sshUsers = new WeakMap<E2EWorld, string>();

After({ tags: "@kind" }, async function (this: E2EWorld): Promise<void> {
  const keys = sshKeys.get(this);
  sshKeys.delete(this);
  if (keys) await rm(keys.dir, { recursive: true, force: true });
});

When(
  "the sshd of the run's User Container accepts a throwaway key",
  { timeout: 60_000 },
  async function (this: E2EWorld): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "jr2-ssh-"));
    const key = join(dir, "id_ed25519");
    sshKeys.set(this, { dir, key });
    await promisify(execFile)("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "jr2-e2e", "-f", key]);
    const pub = await readFile(`${key}.pub`, "utf8");
    const pod = (await waitForReadySandbox(this)).metadata.name;
    // The seat's sessions are the image's user (ADR-0005): its own home, as the exec sees it.
    const write =
      'mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && cat > "$HOME/.ssh/authorized_keys" && ' +
      'chmod 600 "$HOME/.ssh/authorized_keys"';
    await new Promise<void>((resolve, reject) => {
      const child = spawn("kubectl", [
        "-n",
        this.namespace!,
        "exec",
        "-i",
        `pod/${pod}`,
        "-c",
        "user",
        "--",
        "sh",
        "-c",
        write,
      ]);
      let err = "";
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`the key was not written: ${err}`))));
      child.stdin.end(pub);
    });
    // The user that ssh logs in as: the image's user, as the seat's exec runs it.
    sshUsers.set(this, (await kubectl(this, ["exec", `pod/${pod}`, "-c", "user", "--", "id", "-un"])).trim());
  },
);

Then(
  "ssh to the Sandbox's name.jr2 port {int}, with jr2 workspace forward --stdio as its ProxyCommand, runs {string} in the User Container and prints {string}",
  { timeout: 120_000 },
  async function (this: E2EWorld, port: number, command: string, text: string): Promise<void> {
    const keys = sshKeys.get(this);
    const user = sshUsers.get(this);
    assert.ok(keys && user, "the scenario made its ssh key and read the seat's user");
    const name = (await waitForReadySandbox(this)).metadata.name;
    const cli = this.cliCommand();
    // ssh runs the ProxyCommand with the user's shell; each word is quoted for it. `%h` is the host
    // that ssh was given: the Sandbox's name with `.jr2` after it (ADR-0009).
    const quote = (w: string) => `'${w.replaceAll("'", "'\\''")}'`;
    const proxy = [
      ...cli.argv.map(quote),
      "workspace",
      "forward",
      "%h",
      String(port),
      "--stdio",
      "-n",
      quote(this.namespace!),
    ].join(" ");
    const args = [
      "-F",
      "/dev/null",
      "-i",
      keys.key,
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "-o",
      "ConnectTimeout=60",
      "-o",
      `ProxyCommand=${proxy}`,
      `${user}@${name}.jr2`,
      command,
    ];
    const t0 = performance.now();
    const ran = await promisify(execFile)("ssh", args, { env: cli.env, timeout: 100_000 }).then(
      (r) => ({ code: 0, ...r }),
      (e: { code?: number; stdout?: string; stderr?: string }) => ({
        code: e.code ?? 1,
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? "",
      }),
    );
    console.log(`forward: ssh through the ProxyCommand ran in ${Math.round(performance.now() - t0)} ms`);
    assert.equal(ran.code, 0, `ssh failed: ${ran.stderr}`);
    assert.equal(ran.stdout.trim(), text, ran.stderr);
  },
);

/** The hidden `jr2 completion __complete` for the handle of `jr2 workspace shell`, with the
 * namespace on the line ahead of the empty word that the cursor is in (ADR-0009). The lookup reads
 * the Sandbox CRs over kube, so it needs no Orchestrator. */
When("I complete a Workspace handle for jr2 workspace shell", async function (this: E2EWorld): Promise<void> {
  const words = ["completion", "__complete", "workspace", "shell", "-n", this.namespace!, ""];
  const r = await this.runCli(words, { namespaced: false });
  assert.equal(r.code, 0, r.stderr);
});

Then("the completions include the run's handle", async function (this: E2EWorld): Promise<void> {
  const got = (this.last?.stdout ?? "").split("\n").filter((w) => w !== "");
  const handle = await handleOf(this);
  assert.ok(got.includes(handle), `the completions include "${handle}": ${JSON.stringify(got)}`);
});

When("I remove the run's Workspace with jr2 workspace rm", async function (this: E2EWorld): Promise<void> {
  await this.runCli(["workspace", "rm", await handleOf(this)]);
});

When("I cancel the run and keep its Workspace", async function (this: E2EWorld): Promise<void> {
  await handleOf(this); // the handle, while the CR still names it
  const r = await this.runCli(["send", this.runId!, "--event", "CANCEL", "--keep"]);
  assert.equal(r.code, 0, `jr2 send CANCEL --keep failed: ${r.stderr}`);
  // Bound below the step's timeout, so that a failure gives this step's words and not a timeout.
  let last = "";
  for (const started = Date.now(); Date.now() - started < 100_000; await sleep(500)) {
    const s = await this.runCli(["status", this.runId!]);
    last = s.code === 0 ? this.resultJson<{ status: string }>().status : `exit ${s.code}: ${s.stderr.trim()}`;
    if (last === "cancelled") return;
  }
  throw new Error(`run ${this.runId} did not end as cancelled; the last status read: ${last}`);
});

/** `jr2 logs <run>` reads what the Orchestrator keeps (ADR-0023). The Harness sends each entry at the
 * end of its model message, or within about a second: the step reads again for a while. */
Then(
  "jr2 logs of the run prints a {string} line holding {string}",
  { timeout: 120_000 },
  async function (this: E2EWorld, agent: string, text: string): Promise<void> {
    let last = "";
    const started = Date.now();
    // Bound below the step's timeout, so that a failure gives this step's words and not a timeout.
    while (Date.now() - started < 100_000) {
      const r = await this.runCli(["logs", this.runId!]);
      last = `${r.stdout}${r.stderr}`;
      if (r.code === 0 && r.stdout.split("\n").some((l) => l.startsWith(`[${agent}] `) && l.includes(text))) return;
      await sleep(1000);
    }
    throw new Error(`jr2 logs never printed a ${agent} line holding "${text}":\n${last}`);
  },
);

When("the run's Sandbox pod is killed in the Turn", { timeout: 180_000 }, async function (this: E2EWorld) {
  const pod = (await waitForReadySandbox(this)).metadata.name;
  const uid = (await kubectl(this, ["get", "pod", pod, "-o", "jsonpath={.metadata.uid}"])).trim();
  await kubectl(this, ["delete", "pod", pod, "--grace-period=0", "--force", "--wait=true"]);
  // The pod that held the Turn is gone: none of that name, or a new one.
  const now = (await kubectl(this, ["get", "pod", pod, "-o", "jsonpath={.metadata.uid}", "--ignore-not-found"])).trim();
  assert.notEqual(now, uid, "the pod that held the Turn is gone");
});
