// The probe of Kata on a CI runner (ADR-0055, ADR-0085): can a runner run a Sandbox on a kernel of its own in a kind
// cluster made from jr2's kind config? It prints the runner's facts (/dev/kvm, the size of /dev/shm, the CPU and the
// memory), installs jr2's shipped kata-deploy manifest with jr2's handler on the cluster's one node, starts one pod on
// the RuntimeClass `kata-jr2`, and prints the time from its create to Ready, its kernel against the node's, and its
// seccomp mode. It exits 1 when the pod does not run on a kernel of its own.
//
//   node scripts/kata-probe.ts [--context <kube context>]   (default: kind-jr2, the cluster of `just e2e-kind-up`)
//
// It changes nothing in jr2: the release job's tier choice reads its result (ADR-0055). The pod's image is a public
// busybox, so the probe builds no Kit image.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import {
  KATA_INSTALL_DISPATCHER,
  KATA_NAMESPACE,
  KATA_RUNTIME_CLASS,
  kataManifest,
  kataObjects,
} from "../packages/cli/src/kata-install.ts";

const run = promisify(execFile);
const at = process.argv.indexOf("--context");
const context = at > 0 ? process.argv[at + 1]! : "kind-jr2";
const POD = "jr2-kata-probe";

async function sh(cmd: string, args: string[], input?: string): Promise<string> {
  if (input === undefined) return (await run(cmd, args, { maxBuffer: 64 << 20 })).stdout.trim();
  return await new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { maxBuffer: 64 << 20 }, (err, out, errOut) =>
      err ? reject(new Error(`${cmd} ${args.join(" ")}: ${errOut || err.message}`)) : resolve(out.trim()),
    );
    child.stdin!.end(input);
  });
}
const kubectl = (args: string[], input?: string) => sh("kubectl", ["--context", context, ...args], input);
const tryOr = async (f: () => Promise<string>, or: string) => f().catch((e: Error) => `${or} (${e.message.trim()})`);

// ---- the runner ---------------------------------------------------------------------------------------
const mem = await readFile("/proc/meminfo", "utf8");
const cpuinfo = await readFile("/proc/cpuinfo", "utf8");
console.log(`probe: /dev/kvm: ${await tryOr(() => sh("ls", ["-l", "/dev/kvm"]), "absent")}`);
console.log(`probe: /dev/shm: ${(await sh("df", ["-h", "--output=size,avail", "/dev/shm"])).split("\n").pop()}`);
console.log(`probe: cpus: ${await sh("nproc", [])}, with vmx or svm: ${/\b(vmx|svm)\b/.test(cpuinfo)}`);
console.log(
  `probe: memory: ${/MemTotal:\s+(\d+ kB)/.exec(mem)?.[1]}, available ${/MemAvailable:\s+(\d+ kB)/.exec(mem)?.[1]}`,
);
console.log(`probe: disk of /: ${(await sh("df", ["-h", "--output=size,avail", "/"])).split("\n").pop()}`);

// ---- jr2's Kata on the cluster's node -----------------------------------------------------------------
const nodes = (await kubectl(["get", "nodes", "-o", "jsonpath={.items[*].metadata.name}"])).split(" ").filter(Boolean);
const m = await kataManifest();
const items = (JSON.parse(kataObjects(m, "install", { nodes })) as { items: Array<Record<string, any>> }).items;
const isDispatcher = (o: Record<string, any>) => o.kind === "Job" && o.metadata?.name === KATA_INSTALL_DISPATCHER;
const t0 = Date.now();
await kubectl(
  ["apply", "-f", "-"],
  JSON.stringify({ apiVersion: "v1", kind: "List", items: items.filter((o) => !isDispatcher(o)) }),
);
await kubectl(["create", "-f", "-"], JSON.stringify(items.find(isDispatcher)));
const installed = await kubectl([
  "-n",
  KATA_NAMESPACE,
  "wait",
  "--for=condition=complete",
  "--timeout=900s",
  `job/${KATA_INSTALL_DISPATCHER}`,
]).then(
  () => true,
  (e: Error) => (console.log(`probe: the install did not complete: ${e.message}`), false),
);
console.log(
  `probe: kata-deploy ${m.chart} on ${nodes.join(", ")}: ${installed ? "installed" : "FAILED"} in ${Math.round((Date.now() - t0) / 1000)} s`,
);
if (!installed) {
  console.log(
    await tryOr(
      () => kubectl(["-n", KATA_NAMESPACE, "logs", "--all-containers", "-l", "name=kata-deploy", "--tail=80"]),
      "no log",
    ),
  );
  process.exit(1);
}

// ---- one pod on kata-jr2 ------------------------------------------------------------------------------
const pod = {
  apiVersion: "v1",
  kind: "Pod",
  metadata: { name: POD, namespace: "default" },
  spec: {
    runtimeClassName: KATA_RUNTIME_CLASS,
    restartPolicy: "Never",
    securityContext: { seccompProfile: { type: "RuntimeDefault" } },
    containers: [
      {
        name: "probe",
        image: "busybox:1.37.0",
        command: ["sleep", "600"],
        resources: { requests: { cpu: "100m", memory: "256Mi" }, limits: { cpu: "1", memory: "256Mi" } },
      },
    ],
  },
};
// The image is pulled first, so the start time is the VM's and not the pull's.
await sh("docker", ["exec", nodes[0]!, "crictl", "pull", "busybox:1.37.0"]).catch(() => "");
const t1 = Date.now();
await kubectl(["apply", "-f", "-"], JSON.stringify(pod));
const ready = await kubectl(["-n", "default", "wait", "--for=condition=Ready", "--timeout=300s", `pod/${POD}`]).then(
  () => true,
  (e: Error) => (console.log(`probe: the pod was not Ready: ${e.message}`), false),
);
const startS = ((Date.now() - t1) / 1000).toFixed(1);
if (!ready) {
  console.log(await tryOr(() => kubectl(["-n", "default", "describe", "pod", POD]), "no description"));
  process.exit(1);
}
const guest = await kubectl(["-n", "default", "exec", POD, "--", "uname", "-r"]);
const node = await kubectl(["get", "node", nodes[0]!, "-o", "jsonpath={.status.nodeInfo.kernelVersion}"]);
const seccomp = await kubectl(["-n", "default", "exec", POD, "--", "grep", "Seccomp:", "/proc/self/status"]);
const memTotal = await kubectl(["-n", "default", "exec", POD, "--", "grep", "MemTotal", "/proc/meminfo"]);
console.log(`probe: pod on ${KATA_RUNTIME_CLASS}: Ready ${startS} s after its create`);
console.log(
  `probe: pod kernel ${guest}, node kernel ${node}; ${seccomp.replace(/\s+/g, " ")}; guest ${memTotal.replace(/\s+/g, " ")}`,
);
await kubectl(["-n", "default", "delete", "pod", POD, "--wait=false"]).catch(() => "");
if (guest === node) {
  console.log("probe: FAILED: the pod ran on the node's kernel");
  process.exit(1);
}
console.log("probe: a pod runs on a kernel of its own on this runner");
