# A Sandbox lands where an ordinary pod lands, and its Custodian is an ordinary pod

A Sandbox runs Workspace code, and its Custodian holds the secrets that the code must not reach. Which nodes an
Instance's Sandboxes may use is a fact of the cluster that nothing in a Machine can know, and
[ADR-0045](0045-the-platform-joins-the-image-address-and-the-cluster-chooses-it.md) needs the same set to choose build
platforms. **Which nodes are an Instance's Sandbox nodes, and who follows that set** is one decision.

## Decision

- **A Sandbox node is where an ordinary pod lands, and where jr2 proved what the Sandbox requires. A person puts no jr2
  label on a node.** A node is in a selection when it is not cordoned, matches a `nodeSelector` of the Instance, and
  carries no taint that the `tolerations` beside that selector do not tolerate. The selection is `sandbox.nodeSelector`
  and `sandbox.tolerations`, or those of a Node class (below). With no config that is exactly the default scheduler's
  answer: taints already express "not for ordinary work" for every workload on the cluster, so jr2 reads them instead of
  asking for a second, jr2-only opt-in that every kind cluster and every fresh pool would have to perform before
  `jr2 up` could work. The Sandbox nodes are the nodes of the selection that have the Proof of each Requirement that the
  Sandbox needs ([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)). A Workspace with
  Docker access needs one more, so fewer nodes can serve it. The operator gives the Sandbox the RuntimeClass that those
  Proofs name, and the Sandbox lands only on those nodes. `jr2 up` names each node of the selection that it leaves out,
  and why. A Proof is a fact that a Trial proved, not an opt-in: jr2 asks for no label, and a person labels nothing.
- **The selection is the Instance's, and raw Kubernetes**: `sandbox: { nodeSelector?, tolerations?, nodeClasses? }` in
  `jr2.config.ts`, pod-spec shapes verbatim, the stance `harness.env` takes for `EnvVar`. A node label or taint is a
  deployment fact a Machine cannot know (ADR-0050), so it lives in the file that holds deployment facts. No `affinity`
  key: the operator writes the Sandbox's affinity (below), and a user preference beside it would need a merge rule for a
  case no cluster has asked for. A requirement (`nodeSelector`) never conflicts with a preference, so the two sit side
  by side untouched.
- **One predicate for each pod that runs Workspace code.** The Sandbox pod, each Command pod
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)) and `jr2 up`'s summary all
  use the `nodeSelector` and `tolerations` of the Workspace that they are for, and the same RuntimeClass. A pod of a
  Trial does not: `jr2 up` finds the nodes of a selection with this predicate, and then the pod is bound to its node by
  name and tolerates each taint of it. The build set (ADR-0045) is the union of the nodes an ordinary pod lands on,
  where the kit's own pods run, and the Sandbox nodes of each selection in use, intersected with the supported set as
  before.
- **A script pod lands where the Sandbox of its Workspace can land.** A script pod
  ([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)) takes the selection of the
  Workspace that it serves, its `nodeSelector` and its `tolerations`, and a RuntimeClass that the Proofs there name, as
  the Sandbox does. It needs the Proofs of the four Requirements of each Sandbox (ADR-0089), each at the Level that the
  Sandbox of that Workspace needs. So a script pod that serves a Workspace with Docker access needs a kernel of its own
  at the Level `own`, also where the admin accepted `node`, and a ready pod on a node with a lower Level does not serve
  it. It needs no Proof of the Requirement that Docker access adds.
  - **The pool of the Instance holds ready script pods for each selection that a Workspace with a Script has**, of a
    fixed size for each, which the config states (default 1). The size can be 0, for a selection whose nodes cost too
    much to hold for nobody: a Script there waits for a new pod. A Workspace takes a ready pod of its own selection
    only. When the pool has none, such as for a held run whose Assembly has another mapping, the Script waits for a new
    pod with the selection of its Workspace.
  - **The pool is empty for an Instance in which no Workflow has a Script.**
- **A query pod lands where an ordinary pod lands**, with no selector and no toleration of `sandbox.*`, on a node that
  has the Proof of its Requirement (ADR-0089).
- **A Custodian is an ordinary pod.** Each Custodian, the Instance Custodian, the check pod of the provider preflight
  and the Instance's cache land where the default scheduler puts a pod, with no selector and no toleration of
  `sandbox.*`, and on the node's own runtime. They run no Workspace code, and the Fence needs no node of its own: a
  Sandbox reaches its Custodian through the cluster's network, on one node or across two
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). The Instance Custodian alone stays off a node
  where the Fence did not hold (ADR-0084).
- **A Sandbox prefers its Custodian's node, and never needs it.** The operator makes the Custodian first
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)), and
  the template of the Sandbox carries a preferred pod affinity toward the pod with the pair's label, by node. One node
  for the pair means one node whose loss ends the Workspace, not two, and no hop between nodes for each call. It is a
  preference: where the Custodian's node is no Sandbox node, or has no room, the Sandbox lands on another, and all
  works.
- **The Sandbox CR carries the placement.** `jr2 up` resolves each Workspace's Node class and writes the `nodeSelector`
  and `tolerations` into that Workspace's converged facts. The operator writes them into the pod template, beside the
  resources, the init container and the volumes, and agent-sandbox makes the pod from the template unchanged (ADR-0001).
  The operator reads no class name, and a held run keeps the mapping of its own Assembly. agent-sandbox stays
  config-blind, and every Instance's placement is its own: its objects are namespaced, and neither shared controller
  holds placement state.
- **An empty set warns; it never refuses.** `jr2 up` prints the Sandbox nodes of each selection in use, and when one has
  none names each node with the taint or selector that excluded it and the `sandbox.*` line that would admit it, and
  then converges. A selection with no node also has nowhere to run a Trial, so `jr2 up` runs none there and says so. A
  node that joins later gets no Sandbox until the next converge, or the next `jr2 cluster prove`, tries it. The rule is
  for a selection with no node. A node of the selection that fails a Trial is left out and named, and `jr2 up` refuses
  when the selection has nodes and none of them can serve a Workspace (ADR-0089). The set moves: a pool autoscales from
  zero, a node is cordoned mid-converge, a GPU box joins tomorrow. A refusal would turn `jr2 up` into a point-in-time
  check of a moving set. The run-time truth is the scheduler's: the status of the Workspace object of a Sandbox whose
  pod is `Pending` carries the scheduler's own message (ADR-0001), so `jr2 status` shows the taint or selector while the
  run waits. While no node has the Proofs that the Sandbox needs, the operator makes no Sandbox (ADR-0089), and the
  status names the Requirement that no node proves and the command `jr2 cluster prove`, or the proven node that `jr2 up`
  left out and why. When the Proofs go away after the pod was made, the scheduler's message names only labels, so the
  operator adds to it the Requirement and the command.
- **A Machine names a Node class, and the Instance maps it to nodes.** A packaged `workspace()` that needs a node with
  much memory cannot write the consumer's label, so it writes a name: `workspace(body, { nodeClass: "highmem" })`. The
  Instance gives the nodes: `sandbox: { nodeClasses: { highmem: { nodeSelector?, tolerations? } } }`. This is the seam
  that ADR-0049 and ADR-0051 give Agents and Repos.
  - `jr2 up`, `jr2 check` and the Orchestrator's door refuse a class that the config does not map. The refusal names the
    Workflow and both fixes: map the name, or name a mapped class with `customize(machine, { nodeClass })`, which is how
    a consumer resolves two packages that use one name for different nodes. A class is a fact of the Machine, never of a
    run. A mapped class that no Machine names is permitted, and `jr2 up` does not check its nodes.
  - **A class replaces the Instance's own selection whole, and takes nothing from it.** `sandbox.nodeSelector` and
    `sandbox.tolerations` are the selection of a Workspace that names no class, not a base. So `highmem: {}` is where an
    ordinary pod lands, and a reader sees the nodes of a class in one place. Two classes share a part with a `const`.
    The Proofs that a Sandbox needs (ADR-0089) are added to each selection.
  - **A class is placement only.** It gives no device: a Sandbox on a node with a GPU does not have the GPU. How big a
    Sandbox is belongs to the Machine, not the cluster, and rides the `workspace()` as its Size
    ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)), so `resources` in a class is refused.
    `sandbox.resources` is the Instance's default Size, for a Workspace that states none, in each class.
  - **A class lowers no Requirement** (ADR-0089). A class whose nodes do not have the Proofs that a Workspace needs has
    no Sandbox node for it, and `jr2 up` says why for each node. Its Sandboxes never get a lower Level instead.
  - **`jr2 up` checks the selections in use, each with the Workspaces that use it**: each class that a registered
    Workspace names, and the Instance's own only when a Workspace names no class. What `jr2 up` learns of a node (the
    Trials, the platforms) covers these nodes, and a Size is compared only with the nodes where it can land.
  - A nested Workspace takes no class from the one around it, and jr2 does not tell an Agent its class.

## Considered options

- **A jr2 label** (`jr2.dev/sandbox=true` on nodes that opt in). Rejected: every cluster pays a labeling step before the
  first `jr2 up`, a single-node kind cluster included, and a labeled node is a candidate for every Sandbox: a GPU node
  labeled for one Machine hosts all of them. Taints already say what the label would, for every workload at once.
- **A jr2 vocabulary** (`sandbox.nodes: ["node-4"]`, or `pool: "workers"`). Rejected: simpler to type and wrong on the
  first autoscaled pool, where node names are not stable and "pool" is a cloud provider's word with a different label on
  each.
- **A class as a patch of the Instance's own selection**, merged as a kustomize overlay is. Rejected: an overlay is a
  changed version of one object, and a class is an alternative to the default, as a StorageClass is. A merge also needs
  a way to remove an inherited label or toleration, and a class then changes when somebody edits the default.
- **Raw `nodeSelector` and `tolerations` on the `workspace()`.** Rejected: a Machine would hold the labels of one
  cluster, and a package could not ship.
- **A class chosen by the run's input.** Rejected: `jr2 up` could not check that the name is mapped, or which nodes the
  Instance uses.
- **A class with a device** (`resources: { "nvidia.com/gpu": 1 }`). Not built: in a virtual machine a device must go
  through to the guest, and no run has measured that.
- **Refuse `jr2 up` on an empty set**, the ADR-0051 stance for an unbound slot. Rejected: a slot is a static fact of the
  code; the node set is a fact of the cluster right now.
- **A Custodian that must be on its Sandbox's node**, by a required affinity or as a pod of each Sandbox node. Rejected:
  a node with room for one pod of the pair and not the other would hold the Workspace `Pending` while another node has
  room, and a pod for each node costs each Instance a Custodian on each Sandbox node, with the rules and the secrets of
  each Sandbox there in one process. The Fence is a policy of the cluster's network, so it does not need one node.
- **A pool of script pods with no selection**, each one an ordinary pod with the Proofs that it needs. Rejected: on a
  cluster where only nodes with a taint have those Proofs, each ready pod stays `Pending`.
- **A Custodian that takes `sandbox.tolerations`**, so that it can follow its Sandbox onto a pool with a taint. Not
  built: a pool that an admin keeps for Workspace code is then also where the secrets are. An Instance whose Sandbox
  nodes all have a taint runs each pair on two nodes.

## Consequences

- A Sandbox node of a NEW architecture that joins after a converge meets a Sandbox Image the cluster never built for it
  and fails with `exec format error` until the next `jr2 up`; `platforms` is the answer for a pool that autoscales from
  zero.
- The Orchestrator, the operator, agent-sandbox, each Custodian, each query pod and the cache keep the placement of an
  ordinary pod; `sandbox.*` names Sandboxes, Command pods and script pods only.
- **Where the cluster's admin accepted the Level `node` of a kernel of its own, a pair on one node shares that node's
  kernel.** Workspace code that leaves its containers there is on the node of its own Custodian. At the full Level, a
  kernel boundary is between them
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)).
- A `NoExecute` taint an Instance tolerates on the Sandbox pod is tolerated verbatim: jr2 adds no `tolerationSeconds`,
  so a Sandbox stays through the taint for as long as its Lease is renewed (ADR-0021).
