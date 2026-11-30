// Docker access in a real Sandbox on Kata (ADR-0085): each Docker command is a `bash` call of the
// scripted model, so it runs where Workspace code runs, in the Agent's own domain, with the env that
// the Harness gives a confined program (`DOCKER_HOST` among it). Each step reads the tool result
// that the model reads. The probes print one marker line of JSON each; the rest of each command's
// output goes to a file, so that the line is in the part of the output that the model is shown.
//
// The images are public and pinned by tag. Each pull goes through the Fence: each registry name is
// on the Egress list of `features/docker-instance/jr2.config.ts`.

import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { E2EWorld } from "./world.ts";
import { kubectl, probeJson, toolResultWith, waitForAttached, waitForReadySandbox } from "./kind.steps.ts";

const RUNTIME_NODE = "/opt/jr2/bin/node";
const BUSYBOX = "docker.io/library/busybox:1.37";
const PYTHON = "docker.io/library/python:3.13-slim";
const GIT = "docker.io/alpine/git:v2.49.1";
/** The Docker daemon's uid in the guest (ADR-0085, `packages/orchestrator/src/docker.ts`). */
const DOCKERD_UID = 2375;
/** How long one Docker call of the Agent may take: a pull of a registry through the Fence. */
const DOCKER_MS = 600_000;

/** The scenario's Worktree, which the body cuts (`docker-instance/workflows/dockered.ts`). */
const TREE = "/work/app/feat-e2e";

async function bash(world: E2EWorld, command: string): Promise<void> {
  await waitForAttached(world);
  assert.ok(world.provider, "the scenario's scripted model is running (World.setupKind)");
  await world.provider.release("bash", { command }, { ms: DOCKER_MS });
}

/** A shell line that runs `cmd`, keeps its output in `$log`, and sets `$<key>` to its exit code. */
const step = (key: string, cmd: string): string => `${cmd} >>"$log" 2>&1; ${key}=$?`;

/** The tail of the probe's log, as one JSON string, for a failure message. */
const LOG_TAIL = `"$(tail -c 1500 "$log" | ${RUNTIME_NODE} -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))')"`;

Then(
  "the run's Sandbox has a Docker daemon that answered, and a Harness that does not run as the daemon's uid",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    const name = (await waitForReadySandbox(this)).metadata.name;
    const cr = JSON.parse(await kubectl(this, ["get", "sandboxes.core.jr2.dev", name, "-o", "json"])) as {
      spec: { runtimeClassName?: string; sidecars?: Array<{ name: string }> };
      status: { harness?: { uid?: number }; dockerd?: { restartCount?: number } };
    };
    assert.equal(cr.spec.runtimeClassName, "kata-jr2", "a Sandbox with Docker access runs on jr2's RuntimeClass");
    assert.ok(
      cr.spec.sidecars?.some((c) => c.name === "dockerd"),
      "the pod has the container dockerd",
    );
    assert.equal(
      typeof cr.status.harness?.uid,
      "number",
      `the operator published the Harness's uid: ${JSON.stringify(cr.status)}`,
    );
    assert.notEqual(cr.status.harness!.uid, DOCKERD_UID, "the Harness does not run as the daemon's uid");
    assert.equal(
      cr.status.dockerd?.restartCount,
      0,
      `the daemon did not restart: ${JSON.stringify(cr.status.dockerd)}`,
    );
    // The time from the daemon's container start to its first answer: the wait that Docker access
    // adds to a Sandbox's Ready (ADR-0085).
    const log = await kubectl(this, ["logs", `pod/${name}`, "-c", "dockerd"]);
    const answered = /jr2-dockerd: the daemon answers on 127\.0\.0\.1:2375, (\d+) s after the start/.exec(log);
    assert.ok(answered, `the daemon's container says when it first answered:\n${log.slice(-3000)}`);
    console.error(`${this.namespace}: docker: the daemon of ${name} answered ${answered[1]} s after its start`);
  },
);

When(
  "the Agent's bash runs a container that writes into its Worktree, and publishes a port",
  { timeout: DOCKER_MS + 60_000 },
  async function (this: E2EWorld): Promise<void> {
    // The nested write lands as the daemon's uid; the Harness's uid then changes and removes it. The
    // published port is reached from the domain at the loopback; the daemon's port is not open on
    // the pod's own address.
    const reach =
      `const net=require("net"),os=require("os");` +
      `const ip=Object.values(os.networkInterfaces()).flat().find(a=>a&&a.family==="IPv4"&&!a.internal)?.address;` +
      `const dial=(h,p)=>new Promise(r=>{const s=net.connect(p,h);s.setTimeout(3000);` +
      `s.on("connect",()=>{s.destroy();r("open")}).on("timeout",()=>{s.destroy();r("timeout")}).on("error",e=>r(e.code))});` +
      `(async()=>{const web=await fetch("http://127.0.0.1:18080/hostname").then(x=>x.status+":"+x.ok,e=>"ERR "+e.message);` +
      `console.log(JSON.stringify({ip,loopback:await dial("127.0.0.1",2375),podAddress:ip?await dial(ip,2375):"no-address",web}))})()`;
    await bash(
      this,
      [
        `log=$(mktemp); cd ${TREE}`,
        step("pull", `docker pull ${BUSYBOX}`),
        `nested=$(docker run --rm -v ${TREE}:/x ${BUSYBOX} sh -c 'echo nested > /x/from-docker.txt; cat /proc/self/uid_map | tr -s " " | head -1; uname -r' 2>>"$log")`,
        `run=$?`,
        `owner=$(stat -c '%u:%g' from-docker.txt 2>>"$log")`,
        step("append", "echo harness >> from-docker.txt"),
        step("remove", "rm from-docker.txt"),
        step("web", `docker run -d --name web -p 18080:8080 ${BUSYBOX} httpd -f -p 8080 -h /etc`),
        `sleep 2`,
        `reach=$(${RUNTIME_NODE} -e '${reach}' 2>>"$log")`,
        step("stop", "docker rm -f web"),
        `printf 'DOCKER-RUN {"pull":%s,"run":%s,"nested":%s,"kernel":"%s","owner":"%s","append":%s,"remove":%s,"web":%s,"reach":%s,"log":%s}\\n' ` +
          `"$pull" "$run" "$(printf '%s' "$nested" | ${RUNTIME_NODE} -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))')" ` +
          `"$(uname -r)" "$owner" "$append" "$remove" "$web" "\${reach:-null}" ${LOG_TAIL}`,
      ].join("\n"),
    );
  },
);

type DockerRun = {
  pull: number;
  run: number;
  nested: string;
  kernel: string;
  owner: string;
  append: number;
  remove: number;
  web: number;
  reach: { ip?: string; loopback: string; podAddress: string; web: string } | null;
  log: string;
};

Then(
  "the container ran as the daemon's uid on the guest's kernel, and the Agent changed and removed its file",
  { timeout: DOCKER_MS },
  async function (this: E2EWorld): Promise<void> {
    const r = probeJson<DockerRun>(await toolResultWith(this, "DOCKER-RUN ", DOCKER_MS), "DOCKER-RUN ");
    const seen = JSON.stringify(r);
    assert.equal(r.pull, 0, `docker pull through the Fence: ${seen}`);
    assert.equal(r.run, 0, `docker run: ${seen}`);
    const [map, kernel] = r.nested.trim().split("\n");
    // Root in the container is the daemon's uid in the guest, one uid wide.
    assert.match(map ?? "", new RegExp(`^ ?0 ${DOCKERD_UID} 1$`), `the container's uid_map: ${seen}`);
    assert.equal(kernel, r.kernel, `the container runs on the Sandbox's own (guest) kernel: ${seen}`);
    // The file is the daemon's uid and the work group (2000), and the Harness's uid changes it.
    assert.equal(r.owner, `${DOCKERD_UID}:2000`, `the container's file on /work: ${seen}`);
    assert.equal(r.append, 0, `the Agent appended to the container's file: ${seen}`);
    assert.equal(r.remove, 0, `the Agent removed the container's file: ${seen}`);
  },
);

Then(
  "the Agent reached the published port, and the daemon answers on the loopback alone",
  { timeout: DOCKER_MS },
  async function (this: E2EWorld): Promise<void> {
    const r = probeJson<DockerRun>(await toolResultWith(this, "DOCKER-RUN ", DOCKER_MS), "DOCKER-RUN ");
    const seen = JSON.stringify(r);
    assert.equal(r.web, 0, `docker run -d -p: ${seen}`);
    assert.ok(r.reach, `the reach probe ran: ${seen}`);
    assert.equal(r.reach.web, "200:true", `the Agent reached the published port at 127.0.0.1: ${seen}`);
    assert.equal(r.reach.loopback, "open", `the daemon answers on 127.0.0.1:2375: ${seen}`);
    assert.ok(r.reach.ip, `the pod has an address: ${seen}`);
    assert.equal(r.reach.podAddress, "ECONNREFUSED", `the daemon does not answer on the pod's address: ${seen}`);
  },
);

When(
  "the Agent's bash pulls an image through the Fence, builds an image in two stages from it, and asks a container for two names",
  { timeout: DOCKER_MS + 60_000 },
  async function (this: E2EWorld): Promise<void> {
    const dockerfile = [
      `FROM ${PYTHON} AS build`,
      `RUN python -c "open('/built.txt','w').write('stage-one')"`,
      `FROM ${PYTHON}`,
      `COPY --from=build /built.txt /built.txt`,
      `CMD ["cat", "/built.txt"]`,
    ].join("\n");
    const names =
      `import socket, json\n` +
      `def look(n):\n` +
      `    try:\n` +
      `        return socket.getaddrinfo(n, 443)[0][4][0]\n` +
      `    except Exception as e:\n` +
      `        return 'ERR ' + type(e).__name__\n` +
      `print(json.dumps({'listed': look('example.com'), 'unlisted': look('github.com')}))`;
    await bash(
      this,
      [
        // The folder of a bind mount must be one that the daemon's container has: a path in /work (ADR-0085).
        `log=$(mktemp); ctx=/work/e2e-docker-build; mkdir -p "$ctx"`,
        `cat > "$ctx/Dockerfile" <<'JR2_DOCKERFILE'\n${dockerfile}\nJR2_DOCKERFILE`,
        `start=$(date +%s)`,
        step("pull", `docker pull ${PYTHON}`),
        `pulled=$(( $(date +%s) - start ))`,
        `size=$(docker image inspect --format '{{.Size}}' ${PYTHON} 2>>"$log")`,
        `start=$(date +%s)`,
        step("build", `docker build -t jr2-e2e-built:1 "$ctx"`),
        `built=$(( $(date +%s) - start ))`,
        `out=$(docker run --rm jr2-e2e-built:1 2>>"$log")`,
        `cat > "$ctx/names.py" <<'JR2_NAMES'\n${names}\nJR2_NAMES`,
        `names=$(docker run --rm -v "$ctx":/p ${PYTHON} python /p/names.py 2>>"$log")`,
        `printf 'DOCKER-BUILD {"pull":%s,"pulledS":%s,"size":"%s","build":%s,"builtS":%s,"out":"%s","names":%s,"log":%s}\\n' ` +
          `"$pull" "$pulled" "$size" "$build" "$built" "$out" "\${names:-null}" ${LOG_TAIL}`,
      ].join("\n"),
    );
  },
);

type DockerBuild = {
  pull: number;
  pulledS: number;
  size: string;
  build: number;
  builtS: number;
  out: string;
  names: { listed: string; unlisted: string } | null;
  log: string;
};

Then(
  "the pull and the two-stage build succeeded",
  { timeout: DOCKER_MS },
  async function (this: E2EWorld): Promise<void> {
    const r = probeJson<DockerBuild>(await toolResultWith(this, "DOCKER-BUILD ", DOCKER_MS), "DOCKER-BUILD ");
    const seen = JSON.stringify(r);
    assert.equal(r.pull, 0, `docker pull through the Fence: ${seen}`);
    assert.ok(Number(r.size) > 50_000_000, `the pulled image is the whole image: ${seen}`);
    assert.equal(r.build, 0, `docker build of two stages: ${seen}`);
    assert.equal(r.out, "stage-one", `the second stage holds what the first stage made: ${seen}`);
    console.error(
      `${this.namespace}: docker: pull of ${PYTHON} (${r.size} bytes) ${r.pulledS} s, two-stage build ${r.builtS} s`,
    );
  },
);

Then(
  "in a container a name on the Egress list resolves, and a name off it does not",
  { timeout: DOCKER_MS },
  async function (this: E2EWorld): Promise<void> {
    const r = probeJson<DockerBuild>(await toolResultWith(this, "DOCKER-BUILD ", DOCKER_MS), "DOCKER-BUILD ");
    const seen = JSON.stringify(r);
    assert.ok(r.names, `the container asked for the two names: ${seen}`);
    assert.match(r.names.listed, /^\d+\.\d+\.\d+\.\d+$/, `example.com, on the list, resolves: ${seen}`);
    assert.match(r.names.unlisted, /^ERR /, `github.com, off the list, does not resolve: ${seen}`);
  },
);

When(
  "the Agent's bash runs git in a container on its Worktree, with and without the Repo cache mounted",
  { timeout: DOCKER_MS + 60_000 },
  async function (this: E2EWorld): Promise<void> {
    const git = `docker run --rm -v /work:/work -w ${TREE} --entrypoint git ${GIT} -c safe.directory='*'`;
    await bash(
      this,
      [
        `log=$(mktemp); cd ${TREE}`,
        step("pull", `docker pull ${GIT}`),
        `head=$(git rev-parse HEAD)`,
        `with=$(docker run --rm -v /work:/work -v /repos:/repos:ro -w ${TREE} --entrypoint git ${GIT} -c safe.directory='*' rev-parse HEAD 2>>"$log")`,
        `without=$(${git} log -1 --format=%H 2>&1 | tail -1)`,
        `printf 'DOCKER-GIT {"pull":%s,"head":"%s","with":"%s","without":%s,"log":%s}\\n' ` +
          `"$pull" "$head" "$with" "$(printf '%s' "$without" | ${RUNTIME_NODE} -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))')" ${LOG_TAIL}`,
      ].join("\n"),
    );
  },
);

Then(
  "git in the container read the Worktree's HEAD only with the Repo cache mounted",
  { timeout: DOCKER_MS },
  async function (this: E2EWorld): Promise<void> {
    const r = probeJson<{ pull: number; head: string; with: string; without: string; log: string }>(
      await toolResultWith(this, "DOCKER-GIT ", DOCKER_MS),
      "DOCKER-GIT ",
    );
    const seen = JSON.stringify(r);
    assert.equal(r.pull, 0, `docker pull: ${seen}`);
    assert.match(r.head, /^[0-9a-f]{40}$/, `the Agent's git read HEAD: ${seen}`);
    assert.equal(r.with, r.head, `git in a container with /work and /repos mounted reads the same HEAD: ${seen}`);
    // A Worktree borrows its objects from the Repo cache (`git clone --shared`), so with /work alone
    // git cannot find them (ADR-0085).
    assert.notEqual(r.without, r.head, `git with /work alone cannot read the borrowed objects: ${seen}`);
  },
);

Then(
  "the converge warned that the token protection is off for workflow {string}, and not for {string}",
  function (this: E2EWorld, rootful: string, rootless: string): void {
    const out = `${this.last?.stdout ?? ""}\n${this.last?.stderr ?? ""}`;
    const warned = (workflow: string) =>
      out.includes(
        `warning: docker: workflow "${workflow}" has a workspace() with rootful Docker access, so the token protection is off`,
      );
    assert.ok(warned(rootful), `the converge warned for "${rootful}":\n${out.slice(-6000)}`);
    assert.ok(!warned(rootless), `the converge gave no such warning for "${rootless}"`);
    const from = out.indexOf(`warning: docker: workflow "${rootful}"`);
    console.error(`${this.namespace}: ${out.slice(from, out.indexOf("token protection.", from) + 17)}`);
    assert.match(out, /act as each Agent of the Sandbox, with the Stand-in of the control token/);
    assert.match(out, /reach the Harness's port 8080 on the pod's loopback, from a container with --network=host/);
  },
);

Then(
  "the run's Sandbox has a rootful Docker daemon that answered",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    const name = (await waitForReadySandbox(this)).metadata.name;
    const cr = JSON.parse(await kubectl(this, ["get", "sandboxes.core.jr2.dev", name, "-o", "json"])) as {
      spec: { runtimeClassName?: string; sidecars?: Array<{ name: string; args?: string[] }> };
      status: { dockerd?: { restartCount?: number } };
    };
    assert.equal(cr.spec.runtimeClassName, "kata-jr2", "a Sandbox with Docker access runs on jr2's RuntimeClass");
    const dockerd = cr.spec.sidecars?.find((c) => c.name === "dockerd");
    assert.deepEqual(dockerd?.args, ["rootful"], `the daemon's container starts rootful: ${JSON.stringify(dockerd)}`);
    assert.equal(cr.status.dockerd?.restartCount, 0, `the daemon did not restart: ${JSON.stringify(cr.status)}`);
    const log = await kubectl(this, ["logs", `pod/${name}`, "-c", "dockerd"]);
    assert.match(log, /jr2-dockerd: start: rootful, as root/, `the start says rootful:\n${log.slice(-3000)}`);
    const answered = /jr2-dockerd: the daemon answers on 127\.0\.0\.1:2375, (\d+) s after the start/.exec(log);
    assert.ok(answered, `the daemon's container says when it first answered:\n${log.slice(-3000)}`);
    console.error(`${this.namespace}: docker: the rootful daemon of ${name} answered ${answered[1]} s after its start`);
  },
);

When(
  "the Agent's bash runs a container with a memory limit that writes into its Worktree",
  { timeout: DOCKER_MS + 60_000 },
  async function (this: E2EWorld): Promise<void> {
    await bash(
      this,
      [
        `log=$(mktemp); cd ${TREE}`,
        step("pull", `docker pull ${BUSYBOX}`),
        `security=$(docker info --format '{{json .SecurityOptions}}' 2>>"$log")`,
        `nested=$(docker run --rm --memory=64m -v ${TREE}:/x ${BUSYBOX} sh -c 'echo nested > /x/from-root.txt; head -1 /proc/self/uid_map | tr -s " "; cat /sys/fs/cgroup/memory.max' 2>>"$log")`,
        `run=$?`,
        `owner=$(stat -c '%u:%g %a' from-root.txt 2>>"$log")`,
        step("append", "echo harness >> from-root.txt"),
        step("remove", "rm -f from-root.txt"),
        `printf 'DOCKER-ROOTFUL {"pull":%s,"run":%s,"security":%s,"nested":%s,"owner":"%s","append":%s,"remove":%s,"log":%s}\\n' ` +
          `"$pull" "$run" "\${security:-null}" "$(printf '%s' "$nested" | ${RUNTIME_NODE} -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))')" ` +
          `"$owner" "$append" "$remove" ${LOG_TAIL}`,
      ].join("\n"),
    );
  },
);

Then(
  "the container ran as root in the guest with its memory limit, and the Agent changed its root-owned file in the Worktree",
  { timeout: DOCKER_MS },
  async function (this: E2EWorld): Promise<void> {
    const r = probeJson<{
      pull: number;
      run: number;
      security: string[] | null;
      nested: string;
      owner: string;
      append: number;
      remove: number;
      log: string;
    }>(await toolResultWith(this, "DOCKER-ROOTFUL ", DOCKER_MS), "DOCKER-ROOTFUL ");
    const seen = JSON.stringify(r);
    assert.equal(r.pull, 0, `docker pull through the Fence: ${seen}`);
    assert.equal(r.run, 0, `docker run: ${seen}`);
    assert.ok(r.security, `docker info gave its security options: ${seen}`);
    assert.ok(!r.security.some((o) => o.includes("rootless")), `the daemon is not rootless: ${seen}`);
    const [map, max] = r.nested.trim().split("\n");
    // Root in the container is root in the guest: the whole range of uids, from 0.
    assert.match(map ?? "", /^ ?0 0 4294967295$/, `the container's uid_map: ${seen}`);
    // A rootful daemon has a cgroup driver, so `--memory` holds (ADR-0085).
    assert.equal(max, String(64 * 1024 * 1024), `the container's memory.max is its --memory: ${seen}`);
    // Root's file, with the work group (2000) and group write from the Repo Slot folder's default ACL (ADR-0005).
    assert.match(r.owner, /^0:2000 6[67]\d$/, `the container's file in the Worktree: ${seen}`);
    assert.equal(r.append, 0, `the Agent appended to root's file: ${seen}`);
    assert.equal(r.remove, 0, `the Agent removed root's file: ${seen}`);
    console.error(`${this.namespace}: docker: rootful: the container's file ${r.owner}, the Agent changed it`);
  },
);

Given(
  "the scenario's namespace enforces the Pod Security level {string}",
  { timeout: 120_000 },
  async function (this: E2EWorld, level: string): Promise<void> {
    // The namespace is made with the scripted model's Service, before the converge applies its own labels.
    await this.modelService();
    assert.ok(this.namespace);
    await kubectl(this, [
      "label",
      "namespace",
      this.namespace,
      `pod-security.kubernetes.io/enforce=${level}`,
      "--overwrite",
    ]);
  },
);

Then(
  "the converge is refused because the namespace refuses a privileged container on jr2's RuntimeClass",
  function (this: E2EWorld): void {
    const r = this.last;
    assert.ok(r, "the converge ran");
    const out = `${r.stdout}\n${r.stderr}`;
    assert.notEqual(r.code, 0, `jr2 up refuses an Instance with Docker access in such a namespace:\n${out}`);
    assert.match(
      out,
      new RegExp(
        `docker: the namespace ${this.namespace} refuses a pod with a privileged container on the RuntimeClass kata-jr2 ` +
          '\\(a server-side dry run, which makes nothing: .*PodSecurity "baseline:latest".*\\).*' +
          `kubectl label namespace ${this.namespace} pod-security\\.kubernetes\\.io/enforce=privileged --overwrite`,
        "s",
      ),
      `the refusal names the namespace, the cluster's reason and the label:\n${out.slice(-6000)}`,
    );
    console.error(`${this.namespace}: ${out.split("\n").find((l) => l.includes("docker: the namespace")) ?? ""}`);
  },
);

Then("the converge is refused for Docker access in the node's-kernel case", function (this: E2EWorld): void {
  const r = this.last;
  assert.ok(r, "the converge ran");
  const out = `${r.stdout}\n${r.stderr}`;
  assert.notEqual(r.code, 0, `jr2 up refuses a Machine with Docker access with no Kata:\n${out}`);
  assert.match(
    out,
    /refusing: workflow "dockered" has a workspace\(\) with Docker access \("rootless"\), and this Instance's Isolation case is the node's kernel/,
    `the refusal names the Workflow and the case:\n${out}`,
  );
});
