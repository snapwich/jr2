import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  git: {
    // The fence (ADR-0051): a per-run repo url — run input, a ticket field — must match an entry here or the
    // attach refuses it, so nothing can spend this cluster's credential against an arbitrary host. `*` is
    // today's two implicit defaults made visible (JR2_GIT_TOKEN from .env for https, the jr2-git-ssh Secret
    // for ssh). Narrow it to your hosts (`match: "github.com/yourorg/"`) before anything untrusted can start
    // a run. The longest match wins; the url's scheme picks token vs sshKey. It also PUSHES: a `push()` whose
    // Repo Slot url it matches — a per-run url included — spends the same token or key (ADR-0051, ADR-0067).
    credentials: [{ match: "*", token: "JR2_GIT_TOKEN", sshKey: "jr2-git-ssh" }],
  },
  // Every secret of the Instance, one list (ADR-0068). Where each goes is read, never declared — a pod gets
  // what something in it names. A model key goes to the pods whose Agents' provider reads it, and a
  // `workspace()` that lists a name under `secrets` gets that one: the Custodian holds it and the Agent sees
  // only a Stand-in (ADR-0059). One an Effect names with `secret("name")` is a file in that Effect's Effector
  // alone. `hosts` says where a held value may go. Read values from .env, never commit them.
  // secrets: [{ name: "ANTHROPIC_API_KEY", value: process.env.ANTHROPIC_API_KEY }],
  sandbox: {
    // Host AF_VSOCK isolation in the VM case (ADR-0085): "isolated" (the default) requires a runtime whose guest
    // cannot reach host AF_VSOCK listeners (Cloud Hypervisor, Firecracker, or Linux 7.0+ local vsock namespaces).
    // `jr2 cluster init` installs QEMU on vhost-vsock today, which does not isolate vsock on Linux 6.x — switch to
    // "no-listeners" on a dedicated Linux cluster with no host vsock listeners, or "warn" on WSL2. On a kind node,
    // jr2 does not hold this value: `jr2 up` warns and goes on, because kind is a cluster for development. Without
    // Docker access, guest seccomp blocks `socket(AF_VSOCK)` (on x86-64 a 32-bit `socketcall` bypasses it); with
    // Docker access, a privileged or unconfined container bypasses guest seccomp completely.
    // See docs/adr/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md.
    vsock: "isolated",
    // Where Sandboxes land (ADR-0052): by default wherever an ordinary pod lands — not cordoned, no taint — and
    // the Repo cache agent follows the same set. No node label is needed. To admit a tainted pool or narrow to
    // a labeled one, name it in raw pod-spec shapes; `jr2 up` reports the Sandbox nodes it sees.
    // nodeSelector: { pool: "agents" }, tolerations: [{ key: "gpu", operator: "Exists" }],
  },
});
