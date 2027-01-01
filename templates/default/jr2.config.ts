import { defineConfig } from "@jr2/orchestrator";

export default defineConfig({
  git: {
    // The fence (ADR-0051): a per-run repo url — run input, a ticket field — must match an entry here or the
    // attach refuses it, so nothing can spend this cluster's credential against an arbitrary host. `*` matches
    // every host. Narrow it to yours (`match: "github.com/yourorg/"`) before anything untrusted can start a run.
    // The longest match wins, and the url's scheme picks the credential: an ssh url takes `sshKey`, a Kubernetes
    // Secret (`jr2 up` offers to make it), and an https url takes `token`, the name of an entry of `secrets`
    // below. With no `token`, an https url is cloned with no credential. An entry also PUSHES: a `push()` whose
    // Repo Slot url it matches — a per-run url included — spends the same token or key (ADR-0051, ADR-0067).
    credentials: [{ match: "*", sshKey: { secretRef: { name: "jr2-git-ssh" } } }],
    // For private https repos: add token: "GITHUB_TOKEN" to the entry, and that name to `secrets`.
  },
  // Every secret of the Instance, one list (ADR-0068). Where each goes is read, never declared — a pod gets
  // what something in it names. A model key goes to the pods whose Agents' provider reads it, and a
  // `workspace()` that lists a name under `secrets` gets that one: the Custodian holds it and the Agent sees
  // only a Stand-in (ADR-0059). One an Effect names with `secret("name")` is a file in that Effect's Effector
  // alone. One that `git.credentials` names as a `token` goes to what clones and pushes. `hosts` says where a held
  // value may go. Read a value from .env with `value`, never commit it, or name a key of a Kubernetes Secret with
  // `valueFrom: { secretKeyRef: { name, key } }` in its place.
  // secrets: [{ name: "ANTHROPIC_API_KEY", value: process.env.ANTHROPIC_API_KEY }],
  sandbox: {
    // No key here names a RuntimeClass or lowers what a Sandbox requires of its cluster: those are facts of the
    // cluster, and its admin states them with `jr2 cluster init` and `jr2 cluster accept` (ADR-0089).
    //
    // Where Sandboxes land (ADR-0052): by default wherever an ordinary pod lands — not cordoned, no taint — and
    // the Repo cache agent follows the same set. No node label is needed. To admit a tainted pool or narrow to
    // a labeled one, name it in raw pod-spec shapes; `jr2 up` reports the Sandbox nodes it sees.
    // nodeSelector: { pool: "agents" }, tolerations: [{ key: "gpu", operator: "Exists" }],
  },
});
