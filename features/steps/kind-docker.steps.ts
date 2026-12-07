// Docker access in a real Sandbox on Kata (ADR-0085): each Docker command is a `bash` call of the
// scripted model, so it runs where Workspace code runs, in the Agent's own domain, with the env that
// the Harness gives a confined program (`DOCKER_HOST` among it). Each step reads the tool result
// that the model reads. The probes print one marker line of JSON each; the rest of each command's
// output goes to a file, so that the line is in the part of the output that the model is shown.
//
// The images are public and pinned by tag, from Docker's official images on ECR Public, which limits a
// pull with no login by its rate and not by a count for each address: the release job's hosted runners
// share their addresses, and Docker Hub's count for each address would fail its runs. Each pull goes
// through the Fence: each registry name is on the Egress list of `features/docker-instance/jr2.config.ts`.

import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { E2EWorld } from "./world.ts";
import { kubectl, probeJson, toolResultWith, waitForAttached, waitForReadySandbox } from "./kind.steps.ts";

const RUNTIME_NODE = "/opt/jr2/bin/node";
const BUSYBOX = "public.ecr.aws/docker/library/busybox:1.37";
const PYTHON = "public.ecr.aws/docker/library/python:3.13-slim";
/** An official image with git (Debian's), as no small official image has it. */
const GIT = "public.ecr.aws/docker/library/buildpack-deps:bookworm-scm";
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

/** The Sandbox's pod, as agent-sandbox made it from the pod template that the Orchestrator wrote
 * (ADR-0001): the facts that the Orchestrator's Pod watch reads (ADR-0063). */
type SandboxPod = {
  spec: { runtimeClassName?: string; containers: Array<{ name: string; args?: string[] }> };
  status: {
    containerStatuses?: Array<{ name: string; restartCount?: number; user?: { linux?: { uid?: number } } }>;
  };
};

async function sandboxPod(world: E2EWorld, name: string): Promise<SandboxPod> {
  return JSON.parse(await kubectl(world, ["get", "pod", name, "-o", "json"])) as SandboxPod;
}

const containerStatus = (pod: SandboxPod, container: string) =>
  pod.status.containerStatuses?.find((c) => c.name === container);

/** A shell line that runs `cmd`, keeps its output in `$log`, and sets `$<key>` to its exit code. */
const step = (key: string, cmd: string): string => `${cmd} >>"$log" 2>&1; ${key}=$?`;

/** The start of each probe: its log file, and `pull <image>`, which tries a pull three times, because
 * ECR Public answers a burst of requests with no login with 429. Each failed try stays in the log. */
const START = `log=$(mktemp); pull() { for i in 1 2 3; do docker pull "$1" && return 0; sleep 5; done; return 1; }`;

/** The tail of the probe's log, as one JSON string, for a failure message. */
const LOG_TAIL = `"$(tail -c 1500 "$log" | ${RUNTIME_NODE} -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))')"`;

Then(
  "the run's Sandbox has a Docker daemon that answered, and a Harness that does not run as the daemon's uid",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    const name = (await waitForReadySandbox(this)).metadata.name;
    const pod = await sandboxPod(this, name);
    assert.equal(pod.spec.runtimeClassName, "kata-jr2", "a Sandbox with Docker access runs on jr2's RuntimeClass");
    assert.ok(
      pod.spec.containers.some((c) => c.name === "dockerd"),
      "the pod has the container dockerd",
    );
    const statuses = JSON.stringify(pod.status.containerStatuses);
    const harness = containerStatus(pod, "harness")?.user?.linux?.uid;
    assert.equal(typeof harness, "number", `the kubelet reports the Harness's uid: ${statuses}`);
    assert.notEqual(harness, DOCKERD_UID, "the Harness does not run as the daemon's uid");
    // The kubelet reports the uid of each container on jr2's RuntimeClass; the daemon's container starts as root.
    assert.equal(
      containerStatus(pod, "dockerd")?.user?.linux?.uid,
      0,
      `the kubelet reports the daemon container's uid: ${statuses}`,
    );
    assert.equal(containerStatus(pod, "dockerd")?.restartCount, 0, `the daemon did not restart: ${statuses}`);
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
        `${START}; cd ${TREE}`,
        step("pull", `pull ${BUSYBOX}`),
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
        `${START}; ctx=/work/e2e-docker-build; mkdir -p "$ctx"`,
        `cat > "$ctx/Dockerfile" <<'JR2_DOCKERFILE'\n${dockerfile}\nJR2_DOCKERFILE`,
        `start=$(date +%s)`,
        step("pull", `pull ${PYTHON}`),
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
        `${START}; cd ${TREE}`,
        step("pull", `pull ${GIT}`),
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
    assert.match(
      out,
      /act as each Agent of the Sandbox with the Stand-in of the control token: read each Agent's Menu, deliver its picks, and mark its notices heard, so that the Agent never gets them/,
    );
    assert.match(
      out,
      /change the Harness's record of the conversations of the Sandbox, and send entries to the record of each Agent's conversation that the Orchestrator keeps/,
    );
  },
);

Then(
  "the run's Sandbox has a rootful Docker daemon that answered",
  { timeout: 120_000 },
  async function (this: E2EWorld): Promise<void> {
    const name = (await waitForReadySandbox(this)).metadata.name;
    const pod = await sandboxPod(this, name);
    assert.equal(pod.spec.runtimeClassName, "kata-jr2", "a Sandbox with Docker access runs on jr2's RuntimeClass");
    const dockerd = pod.spec.containers.find((c) => c.name === "dockerd");
    assert.deepEqual(dockerd?.args, ["rootful"], `the daemon's container starts rootful: ${JSON.stringify(dockerd)}`);
    assert.equal(
      containerStatus(pod, "dockerd")?.restartCount,
      0,
      `the daemon did not restart: ${JSON.stringify(pod.status.containerStatuses)}`,
    );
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
        `${START}; cd ${TREE}`,
        step("pull", `pull ${BUSYBOX}`),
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

/** The daemon container's count of kernel kills before the scenario's container grows, by scenario. */
const oomKillsBefore = new WeakMap<E2EWorld, number>();

/** The memory of the guest that the daemon's container reads in its own cgroup (ADR-0085): its limit and its
 * count of kernel kills. */
async function daemonCgroup(world: E2EWorld, pod: string): Promise<{ max: string; oomKills: number }> {
  const out = await kubectl(world, [
    "exec",
    pod,
    "-c",
    "dockerd",
    "--",
    "sh",
    "-c",
    "cat /sys/fs/cgroup/memory.max; grep '^oom_kill ' /sys/fs/cgroup/memory.events",
  ]);
  const [max, events] = out.trim().split("\n");
  return { max: max ?? "", oomKills: Number(/^oom_kill (\d+)$/.exec(events ?? "")?.[1] ?? NaN) };
}

Then(
  "the daemon's container of the run's Sandbox has a memory limit of {int} MiB in the pod and in the guest",
  { timeout: 120_000 },
  async function (this: E2EWorld, mib: number): Promise<void> {
    const name = (await waitForReadySandbox(this)).metadata.name;
    const pod = JSON.parse(await kubectl(this, ["get", "pod", name, "-o", "json"])) as {
      spec: { containers: Array<{ name: string; resources?: { limits?: { memory?: string } } }> };
    };
    const limit = (c: string) => pod.spec.containers.find((x) => x.name === c)?.resources?.limits?.memory;
    assert.equal(limit("dockerd"), `${mib}Mi`, `the daemon's container has the share as its limit`);
    // The Harness container gets the rest of the Size (2Gi, `features/docker-instance/jr2.config.ts`).
    assert.equal(limit("harness"), `${2048 - mib}Mi`, `the Harness container has the rest of the Size`);
    const cgroup = await daemonCgroup(this, name);
    assert.equal(
      cgroup.max,
      String(mib * 1024 * 1024),
      `the guest's kernel holds the limit: ${JSON.stringify(cgroup)}`,
    );
    oomKillsBefore.set(this, cgroup.oomKills);
  },
);

When(
  "the Agent's bash runs a container that grows past the daemon's memory limit",
  { timeout: DOCKER_MS + 60_000 },
  async function (this: E2EWorld): Promise<void> {
    // `dd` holds one block of `bs` in memory, so a block of 900 MiB grows past a limit of 512 MiB.
    await bash(
      this,
      [
        `${START}; cd ${TREE}`,
        step("pull", `pull ${BUSYBOX}`),
        step("grow", `docker run --name grow ${BUSYBOX} dd if=/dev/zero of=/dev/null bs=900M count=1`),
        `state=$(docker inspect --format '{{.State.ExitCode}} {{.State.OOMKilled}}' grow 2>>"$log")`,
        step("rm", "docker rm grow"),
        step("info", "docker info --format '{{.ServerVersion}}'"),
        `printf 'DOCKER-GROW {"pull":%s,"grow":%s,"state":"%s","info":%s,"log":%s}\\n' ` +
          `"$pull" "$grow" "$state" "$info" ${LOG_TAIL}`,
      ].join("\n"),
    );
  },
);

Then(
  "the container was killed at the daemon's limit, and the daemon and the Harness live",
  { timeout: DOCKER_MS },
  async function (this: E2EWorld): Promise<void> {
    const r = probeJson<{ pull: number; grow: number; state: string; info: number; log: string }>(
      await toolResultWith(this, "DOCKER-GROW ", DOCKER_MS),
      "DOCKER-GROW ",
    );
    const seen = JSON.stringify(r);
    assert.equal(r.pull, 0, `docker pull through the Fence: ${seen}`);
    // A kernel kill: SIGKILL, so `docker run` gives 128 + 9.
    assert.equal(r.grow, 137, `the container that grew past the limit was killed: ${seen}`);
    assert.equal(r.info, 0, `the daemon answers after the kill: ${seen}`);
    const name = (await waitForReadySandbox(this)).metadata.name;
    // The kill is the daemon container's: its cgroup counts it, so the kernel killed at that limit, not at the pod's.
    const cgroup = await daemonCgroup(this, name);
    const before = oomKillsBefore.get(this) ?? 0;
    assert.ok(
      cgroup.oomKills > before,
      `the daemon container's cgroup counts a kernel kill (before ${before}, after ${cgroup.oomKills}): ${seen}`,
    );
    const pod = await sandboxPod(this, name);
    const statuses = JSON.stringify(pod.status.containerStatuses);
    assert.equal(
      containerStatus(pod, "dockerd")?.restartCount,
      0,
      `the daemon's container did not restart: ${statuses}`,
    );
    assert.equal(containerStatus(pod, "harness")?.restartCount, 0, `the Harness did not restart: ${statuses}`);
    console.error(
      `${this.namespace}: docker: a container that grew past the daemon's share exited ${r.grow} ` +
        `(exit code and OOMKilled: ${r.state}); the daemon container's cgroup counted ${cgroup.oomKills} kernel kill(s)`,
    );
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
  "the scenario's namespace enforces the Pod Security level {string}, and the converge proved the policy",
  async function (this: E2EWorld, level: string): Promise<void> {
    const r = this.last;
    assert.ok(r, "the converge ran");
    const out = `${r.stdout}\n${r.stderr}`;
    assert.equal(
      r.code,
      0,
      `jr2 up converges an Instance with Docker access in such a namespace:\n${out.slice(-6000)}`,
    );
    assert.ok(this.namespace);
    const labels = JSON.parse(
      await kubectl(this, ["get", "namespace", this.namespace, "-o", "jsonpath={.metadata.labels}"]),
    ) as Record<string, string>;
    assert.equal(
      labels["pod-security.kubernetes.io/enforce"],
      level,
      `the namespace's labels: ${JSON.stringify(labels)}`,
    );
    assert.match(
      out,
      /docker: jr2-sandbox-privileged is in force: a server-side dry run of a Sandbox pod with the daemon's privileged container on kata-jr2 was admitted, and one of the same pod with no RuntimeClass was denied by it/,
      `the converge proved the policy:\n${out.slice(-6000)}`,
    );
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
