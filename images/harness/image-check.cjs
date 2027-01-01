// The build-time check of the Kit image `jr2-harness` (images/harness/Dockerfile, ADR-0005). The
// Harness reads what the model and the Sandbox answer, so a fault in node must find no shell, no
// package tool, no git and no setuid file in the container that holds the Harness's wire key and
// its Stand-ins. The image is built on `scratch`, and this check runs in it with no shell: it fails
// the build when the image holds a file with a setuid or setgid bit, a shell or a tool, or any file
// that is not in the list below; when it holds a `claude` program (a guest harness runs in the
// Sandbox, never here, ADR-0086); and when node cannot load the Harness's wires and their dependencies.
// A new file in the root fails the build until it is added to the list.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const allowed = [
  /^\/usr\/local\/bin\/(node|tini|jr2-probe|jr2-launch)$/,
  /^\/opt\/jr2-harness\//,
  // The libraries that node links (`ldd`), and the dynamic loader, at their paths for each arch.
  /^\/(usr\/)?lib(64)?\/([^/]+-linux-gnu[^/]*\/)?[^/]+\.so(\.[0-9]+)*$/,
  /^\/(usr\/)?lib(64)?\/([^/]+-linux-gnu[^/]*\/)?ld-linux[^/]*$/,
  /^\/etc\/(ld\.so\.cache|passwd|group)$/,
  // What the build itself mounts, and the runtime writes, for this step.
  /^\/etc\/(hosts|hostname|resolv\.conf)$/,
  /^\/\.dockerenv$/,
  /^\/tmp\/image-check\.cjs$/,
];
const skip = new Set(["/proc", "/sys", "/dev"]);
const forbidden = [
  "/bin/sh",
  "/usr/bin/sh",
  "/bin/bash",
  "/usr/bin/bash",
  "/usr/bin/git",
  "/usr/bin/apt",
  "/usr/bin/dpkg",
  "/usr/bin/perl",
  "/usr/bin/su",
];

const bad = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (skip.has(p)) continue;
    const st = fs.lstatSync(p);
    if (st.mode & 0o6000) bad.push(`a setuid or setgid bit: ${p}`);
    if (e.isDirectory()) walk(p);
    else if (!allowed.some((r) => r.test(p))) bad.push(`not in the list: ${p}`);
    // The Agent SDK's platform packages each hold a `claude` program (ADR-0086).
    if (/\/@anthropic-ai\/claude-agent-sdk-[^/]+\//.test(p) || /\/claude(\.exe)?$/.test(p)) {
      bad.push(`a claude program: ${p}`);
    }
  }
};
walk("/");
for (const p of forbidden) if (fs.existsSync(p)) bad.push(`present: ${p}`);
if (bad.length > 0) {
  console.error(`jr2-harness image check:\n${bad.join("\n")}`);
  process.exit(1);
}
Promise.all([
  import("/opt/jr2-harness/src/server/custodian-wire.ts"),
  // The guest protocol's client and listener, with its generated code and the protobuf runtime (ADR-0088).
  import("/opt/jr2-harness/src/guest/guest-listener.ts"),
  // The Turn of a guest harness, with the Agent SDK and its peers (ADR-0086).
  import("/opt/jr2-harness/src/claude-code/claude-turn.ts"),
]).then(
  () => console.log("jr2-harness image check: ok"),
  (err) => {
    console.error(`jr2-harness image check: node cannot load the Harness's code: ${err}`);
    process.exit(1);
  },
);
