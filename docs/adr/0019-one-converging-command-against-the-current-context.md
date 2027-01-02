# The operational surface is one converging command against the current kube context

Bringing the first real workflow to a cluster (2026-07-18) took four command surfaces (`jr2`, `just`, `kind`,
`kubectl`), three long-running shells, and a runbook of ordered steps whose footguns the CLI absorbed none of: kind
cluster names were host-global and instance-bound, images had to be re-`kind load`-ed after every cluster recreate, a
missing `.jr2/cluster.json` surfaced as a provision-time routing error, and a missing Secret parked pods in
`CreateContainerConfigError`. Root cause: the **local/remote split**. `jr2 dev` ran the Orchestrator on the host while
Sandboxes ran in the cluster, which forced two host↔cluster seams (the pod→host callback route and the `repos/` hostPath
baked at cluster creation) — and every footgun above is one of those seams leaking. If a runbook is needed to use `jr2`,
the interface has failed.

## Decision

**The Orchestrator always runs in-cluster.** There is no host dev mode. `jr2` targets whatever cluster the current
`kubectl` context points at (the argo/cilium model), which may be a local kind cluster. No baked mounts, no recorded
pod→host route, no `.jr2/dev.json` / `.jr2/cluster.json`. A kind cluster is special in one way only, because its nodes
are containers on the user's own host that jr2 reaches through docker: `up` delivers images with `kind load`
([ADR-0038](0038-jr2-up-builds-every-image-it-deploys.md)). `jr2 dev` and `jr2 harness build` are removed.

**`jr2 up` is the one command that an Instance needs, and it changes no node.** It converges the target namespace to
match the instance, every layer, with a line for each, and it is safe to run again. All that it writes is an object of
the Kubernetes API. It installs no runtime, writes no file on a node, loads no kernel module and restarts no service of
a node. It writes the Proofs of its Trials on the API objects of the nodes, unless `operator.manage: false`
([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)). So a person who may not change
the nodes of a cluster can converge an Instance there with `operator.manage: false`, and a cluster that permits no
change of its nodes can run one. What a cluster lacks never makes `up` change its nodes: `up` refuses a cluster that
does not prove each Requirement that the Instance needs, at the Level that the cluster's admin accepted (ADR-0089). A
cluster that enforces no NetworkPolicy is one ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)).
`jr2 cluster init` is the command that changes nodes, for a person who may (below).

**One converge of an Instance runs at a time.** jr2 has no lock for it, and two at the same time are not supported: each
one reads the live objects, decides, and applies over the other. For example, the nodes that the Instance Custodian
stays off (ADR-0084) are then the list of the converge that applied last. Converges of different Instances can run at
the same time.

The layers of `up`:

- **Operator** (per-cluster, shared): its two CRDs, `workspaces.jr2.dev` and `commands.jr2.dev`, its ClusterRole and its
  Deployment
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)),
  applied from manifests shipped _inside the installed npm package_. The image ref follows
  [ADR-0038](0038-jr2-up-builds-every-image-it-deploys.md): in a kit checkout, `up` builds the operator image and
  content-addresses it; installed from npm, the ref is the published `<kitversion>` tag at the canonical home, re-homed
  by `kitRegistry` ([ADR-0044](0044-kit-images-live-at-a-canonical-home-a-self-host-mirrors-it.md)). `up` upgrades an
  older deployed operator and **never downgrades**: if another instance upgraded it past this kit's pin, it warns and
  leaves it. The operator composes each Sandbox and its Custodian from an Instance's Workspace object and converged
  ConfigMap, so the versions of the two CRDs and the shape of that ConfigMap are the skew contract between an Instance
  and a newer operator. `operator.manage: false` skips the layer to run the controller loop in the foreground (kit
  development); `up` then writes no object in `jr2-system` (ADR-0051,
  [ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)), and, before its first
  write, refuses while the admission policy that holds the operator's writes is not on the cluster as this Kit's
  `jr2 cluster init` applies it (ADR-0001). For an Instance with Docker access, the same is true of the policy
  `jr2-sandbox-privileged` (ADR-0085). With `metrics.serviceMonitor`, the layer also has the operator's ServiceMonitor,
  which only `jr2 cluster remove` deletes ([ADR-0087](0087-jr2-tells-what-it-does.md)).
- **The lifecycle controller** (per-cluster, shared): agent-sandbox (ADR-0001), from the core manifest of its pinned
  release that the CLI ships: the namespace `agent-sandbox-system` with the controller's ServiceAccount, Deployment and
  metrics Service, a ClusterRole and its binding, and the CRD `sandboxes.agents.x-k8s.io`, and none of agent-sandbox's
  extensions. `up` converges this layer at each converge of an Instance whose Machines have a Workspace, and at no other
  converge: an Instance with no Workspace makes no Sandbox, so `up` installs nothing of agent-sandbox for it and pulls
  no image of it. `up` marks each object that it applies with the annotation `jr2.dev/agent-sandbox`, and it runs the
  controller with `--cache-label-selectors=true`. A CRD `sandboxes.agents.x-k8s.io` without jr2's annotation is an
  agent-sandbox of another owner: `up` uses it as it is and never changes it, when the CRD serves
  `agents.x-k8s.io/v1beta1` with each field of the spec that the operator writes (`podTemplate`, `service`,
  `shutdownPolicy`, `shutdownTime`, `failedPodPolicy` and `operatingMode`). Otherwise it refuses, and names the version
  of agent-sandbox that the Kit pins as the version that jr2 needs. `up` cannot read the version of another owner's
  controller, so it does not judge it, and it says so at each converge that uses such an install: it prints that the
  agent-sandbox is another owner's and that jr2 needs a controller of the pinned version or newer. A controller older
  than its CRD can, for example, ignore `service: false` or `shutdownTime`. Then it can make a Service for a Sandbox,
  which the Sandbox's policy admits no connection from (ADR-0084); and it can keep a Sandbox after its shutdown time, so
  a Sandbox whose Orchestrator is gone holds its Size until a person deletes it. A later converge of a newer Kit changes
  jr2's install with no question, as it does the operator, and never downgrades it. With it, in each case, `up` applies
  jr2's ValidatingAdmissionPolicy `jr2-sandbox-created-once`, with a binding of the same name that binds it to the
  namespaces with the label `jr2.dev/instance`: it refuses a second pod for a Sandbox
  ([ADR-0021](0021-workspace-continuity-is-a-lease-that-answers-back.md)). `up` makes no proof of it: the verdict by the
  pod's UID does not depend on it, and a second pod is `Lost` whatever the policy did (ADR-0021).
- **The first install of a cluster-wide part is under the first-contact confirmation**, which lists each part: the
  operator's CRDs and ClusterRole; the objects of agent-sandbox when `up` installs it, with the statement that the
  controller can make pods in each namespace of the cluster; each admission policy and its binding, with what it
  refuses; and the two PriorityClasses ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)).
  Beside an agent-sandbox of another owner, the list does not name it. A converge that finds each part asks nothing.
  `up` applies the operator, agent-sandbox and its policy after every check of the converge passed.
- **Orchestrator** (per-instance): a Kit image at the Kit version, resolved like the operator's, plus the instance's
  **Assembly** — its `workflows/`, config and deps, with the kit's packages stripped — staged, sealed, and
  **content-addressed by the staged tree**, then published to the running Orchestrator over its API
  ([ADR-0069](0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md)). A kit upgrade rolls the
  image; a Machine edit publishes an Assembly and rolls nothing. Its Service `jr2-orchestrator` has three ports: `api`
  (4000), `harnesses` (9443, the listener for Harnesses) and `metrics` (9464, ADR-0087). With `metrics.serviceMonitor`,
  `up` also writes a ServiceMonitor for that Service, and it refuses a cluster that has no ServiceMonitor CRD. Hashing
  the instance _folder_ instead — where deps appear only as version ranges — is what let `up` skip work it needed.
  `--force` publishes against an unchanged hash.
- **The kit's other images**: no image is built for an Agent (ADR-0018). The three containers of a Custodian, the init
  container that carries the guest agent, the cache and the stock Sandbox Image are Kit images, resolved like the
  operator's (checkout-built or published, ADR-0038/0044). The guest agent reaches each Sandbox as a volume that is
  filled at pod time, over a Sandbox Image that the instance builds or brings
  ([ADR-0037](0037-a-sandbox-image-is-built-or-brought-jr2-adds-only-the-guest-agent.md)). Each Turn carries its Agent's
  definition to the Harness in the admission (ADR-0049); `up` delivers no roster.
- **The converged ConfigMap**: for each Assembly, `up` writes one immutable ConfigMap of the facts of its Machines,
  names and no value, which the operator and each Custodian read (ADR-0001,
  [ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). `up` writes it before it publishes
  the Assembly, and deletes one that neither the current Assembly nor a live run holds.
- **Secrets**: values declared in config (which may read `process.env`, populated from the uncommitted `.env`) are
  materialized into Secrets that the instance owns, by server-side apply, so that no value is in a
  `last-applied-configuration` annotation (ADR-0059). `up` is the only writer of a Secret of jr2's: the Orchestrator and
  the operator write none (ADR-0001). Referenced-but-unmanaged Secrets and ConfigMaps (the `envFrom` refs of `harness`
  and of `sandbox`, a `valueFrom` of a secret, git credentials) are **preflighted**: `up` fails naming the missing
  Secret or ConfigMap with the exact creation hint, which turns the `CreateContainerConfigError` hang into an immediate
  error. jr2's contract is "a Secret named X exists", however it got there. So Sealed Secrets and External Secrets need
  nothing of jr2, and the object that makes such a Secret can be an Instance manifest (below). `up` also refuses a held
  secret's name that is a key of an `envFrom` source, and names the source, the key and the held secret (ADR-0059, R14).
  A credential that an Agent's work uses is a held secret: `up` writes a literal value into `jr2-held-secrets-<key>` for
  each placement that names it, which only that placement's `proxy` mounts, and each Effect secret into its placement's
  own Secret ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)). The signing key
  and the key pairs of the Instance Custodian ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)) are kept
  across converges: made on first need, never rotated by `up`, because live pods verify against them. `up` makes no CA:
  the `proxy` of each Sandbox's Custodian makes its own (ADR-0059).
- **Instance manifests**: `up` applies each object of the Instance's folder `manifests/` to the Instance's namespace.
  They are the objects that the Instance needs there and that jr2 does not make: an `ExternalSecret` with its
  ServiceAccount, a `SealedSecret`, an `HTTPRoute` to `jr2-orchestrator`. Their life is the life of the namespace: each
  `up` makes them, and `jr2 down` removes them with it. jr2 applies them as they are written. It fills in no value and
  knows no tool that reads them.
  - **The folder.** `up` reads each `*.yaml`, `*.yml` and `*.json` file directly in it, and no subfolder. The config
    field `manifests` names a different folder, or is `false` for none. Clusters differ, and a kind cluster often has no
    External Secrets, so the field can read `process.env`, as each value that varies by deployment does. A folder that
    the field names and that does not exist is a refusal, because an empty folder removes each object (below).
  - **What is refused.** A `Secret`, because its value would be in git. An object that states a namespace other than the
    Instance's: jr2 sets the namespace, and a file can omit it. An object of jr2's own: a kind of `jr2.dev`, a label or
    an annotation of `jr2.dev/`, or a name that starts with `jr2-` on a kind that jr2 writes in the namespace. A
    `SealedSecret` with the name `jr2-git-ssh` is thus permitted. `jr2 check` gives these refusals with no cluster
    ([ADR-0050](0050-what-code-names-config-declares-what-the-cli-names-discovery-finds.md)). `up` also refuses a kind
    that the cluster does not have, and a cluster-scoped object, because `jr2 down` would leave it. One object in two
    places is a refusal too. Each refusal names the file and the object, and comes before the first write.
  - **Each other namespaced kind is permitted.** The apply has the rights of the user's kubectl and no more, so RBAC
    needs no rule of its own. A NetworkPolicy can open the Fence, so the objects are applied before the Trial in the
    Instance's namespace, which then refuses the converge (ADR-0084).
  - **The apply is server-side, with a field manager of its own and no force.** An object can have a second manager,
    such as Argo CD. Where the two state different values, the converge stops, and the error names the other manager.
    Equal values are no conflict, so `up` adopts an object that a person applied by hand.
  - **An object whose file is gone is deleted.** `up` records what it applied in a ConfigMap of the namespace, and
    deletes only what that record has. The record comes before the apply, so a converge that stops leaves no object that
    jr2 forgot. A new object is marked there until its apply completes, because a conflict can stop it: when its file
    then goes, `up` leaves an object that only other field managers have. It deletes last, after the publish of the
    Assembly, with a line for each object. A Secret that a tool made goes with the object that made it, and Kubernetes
    records that owner on the Secret. So `up` keeps an object while the config or a held Assembly names a Secret or a
    ConfigMap that the object is, or that it owns. It keeps each one when it cannot learn which Assemblies are held. It
    prints why, and a later `up` deletes it.
  - **The wait.** A tool makes a Secret some time after the apply. So when a Secret or a ConfigMap that the config names
    is absent, or has no such key, `up` waits up to 60 s for it. It waits only when an applied object can make one: a
    custom resource, or an object that runs a pod. An Instance with only an `HTTPRoute` does not wait. It does so before
    the checks that read it, and before the question of ADR-0047. On a timeout, the refusal names what is absent, and
    prints each condition in the `status.conditions` of the applied objects that is not `True`, in the words of the
    tool: a sealed Vault and a wrong path show there. An ssh key that is still absent goes to the question of ADR-0047
    only when no applied object has a condition `Ready` or `Synced` that is not `True`: a key that `up` generates must
    not take the name that a tool writes.
  - **What `converged` says of them.** They are applied, and each Secret that the config names exists. `up` waits for
    nothing else of them. At the end it warns for each applied object whose condition `Ready` or `Synced` is `False`,
    also when its Secret exists: the last value can still be good. jr2 cannot see that a Secret holds an old value. When
    only the source of a key changed, a pod that reads the value at its start gets the new one at the next `up`.
- **Repos**: `up`'s walk of the registered Machines collects every bound Repo Slot (ADR-0049,
  [ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md)), to refuse an open slot nobody
  bound, and to see which urls need a key. For an Instance with a Repo Slot it deploys the Instance's cache, one pod
  with a volume, and tells it each bound identity, which the cache probes; no object names a Repo (ADR-0051). There is
  no `repos` config list and no host `repos/` directory. Private repos: `git.credentials` matches each url to a token of
  the `secrets` list or an ssh Secret by longest prefix (ADR-0051); the scaffold's wildcard entry names an ssh Secret
  and no token, so an https url is cloned anonymously until the user adds one; for ssh URLs whose entry names a Secret
  that does not exist, `up` asks where the key comes from: a new deploy key pair in the cluster (the recommended
  default, public key printed to register), a local key, or one pasted on stdin
  ([ADR-0047](0047-the-git-ssh-key-source-is-the-users-choice.md)); a "no" stops the converge. A personal key never
  enters a cluster silently: only by that explicit, warned choice.
- **The Fence**: `up` writes NetworkPolicies in the Instance's namespace and nothing else: the policy that denies all
  traffic of each Sandbox and Command pod, before the first such pod, the policy that closes each script pod and query
  pod, and the policies of the Instance's own pods (ADR-0084). The Orchestrator's policy admits its ports 4000 and 9464
  from each source, and 9443 from the Custodians (ADR-0087). The operator writes the policy of each pair. Then `up` runs
  the Fence's Trial in that namespace, on one proven node of each selection, also with `operator.manage: false`, and
  refuses to converge while the Fence does not hold there. For an Instance with a Query, it also runs the network part
  of the Trial of a query pod there. The Trial for the Proof, on each Sandbox node, is one of the Requirements (below).
  A cluster that enforces no NetworkPolicy, or enforces it only some time after a pod starts, fails that one, and the
  refusal names the CNI as the likely cause. `up` installs no CNI and no part of one. ADR-0084 states what the Trial
  proves and what it cannot see.
- **The Requirements** (ADR-0089): the Fence is one, and what the Machines of the Instance ask for decides which others
  it needs. At each converge, `up` runs the Trial of each one on each Sandbox node, and that of a query pod on each node
  where an ordinary pod of the Instance lands, in `jr2-system` or in a namespace that it makes for that Trial, writes
  the Proofs, and prints one line for each Requirement, below a line with the count of the Sandbox nodes and their
  RuntimeClass. `jr2 status` shows the last record of these lines and runs no Trial. `up` always asks for the full
  Level. A Requirement that no node proves, and for which the cluster's record accepts no lower Level that covers the
  cause, is a refusal that names each node and the fact, and the command for the cluster's admin: `jr2 cluster init` or
  `jr2 cluster accept` (below). `up` installs no runtime. With `operator.manage: false` it runs no Trial for a Proof,
  writes no Proof and makes no pod in `jr2-system`, and it refuses when no node has the Proofs that the Instance needs.
  A fault of one node, such as a `/dev/shm` that cannot hold one Sandbox's VM on jr2's Kata (ADR-0085), leaves that node
  out, and `up` refuses only when no node can serve a Workspace. For Docker access, it refuses each Machine whose
  `workspace()` asks for it when no Sandbox node has the Proofs that Docker access needs, and names the Machine and the
  Requirement. It also sets the Pod Security level of the Instance's namespace, and applies and proves the admission
  policy `jr2-sandbox-privileged`, which is a cluster-wide object under the first-contact confirmation. With
  `operator.manage: false` it applies no such policy, and only reads and proves it (ADR-0085).
- **The Kubernetes version**: `up` reads the server's version and refuses below 1.30, where ValidatingAdmissionPolicy is
  stable, and a Workspace or the Instance Custodian below 1.33, where the ServiceCIDR object states the Service range.
  It refuses a Workspace whose User Container or Docker daemon states no split of the Size's memory and cpu on a server
  that drops pod-level resources ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)).
- **Provider preflight**: `up` checks each provider that a carried model names, and the tool list of each remote MCP
  server that an Agent names (below). It checks from inside the cluster, with one trivial tool-call completion for a
  model. An endpoint that the pods cannot reach, a wrong or missing key, or a vLLM without `--enable-auto-tool-choice`
  then fails at converge time, not as `agent.fault` in a run. Reachability is the user's concern (`localhost` never
  works from a pod). The Harness is in a Custodian, on the cluster's network, and it calls a model through that
  Custodian's `proxy`, whose dial guard permits the url that the config names (ADR-0059). So the host of a model or of
  an MCP server needs no entry on an Egress list, with a secret or with none (ADR-0084). The check must take the path
  that the Harness takes. If it does not, a pass means nothing.
  - **One path for every provider.** `up` checks the custom provider (`harness.provider`, ADR-0018) and a provider of
    pi's catalog (for example `anthropic/…`) in the same way. A key of either is a held secret, and only a `proxy` holds
    it (ADR-0059). So no key enters a pod spec, an argv or a script. The check calls the custom provider as a Turn calls
    it: it does not force the tool, because a vLLM without a tool parser answers a forced tool and then fails every
    Turn. When the custom provider answers twice with no tool call, the check fails. `up` refuses a
    `harness.provider.api` that the Harness does not speak before it builds or applies anything: the list is the
    Harness's own (`CUSTOM_APIS`, held equal to `CUSTOM_PROVIDER_APIS` in `@jr2/orchestrator` by a test). When the check
    container cannot build its registry from the config, each model's result says why, in words.
  - **The check pod.** It is made as a Custodian is made, with no Harness in it: a `proxy` container, and a check
    container with the Harness image's `provider-preflight.ts`. The function that gives each Custodian's `proxy` its
    rules gives the check pod's `proxy` its rules too. The check container gets the env of a Harness container: the
    harness config, `harness.env`, the keys of `harness.envFrom` (ADR-0059), the Stand-ins, and the rest of that
    container's env, the trust included. It gets no `sandbox.env` and no `sandbox.envFrom`: those are the Sandbox's
    (ADR-0059). It calls `proxy` on the pod's loopback, as the Harness does, and `proxy` swaps each Stand-in and dials
    through its guard. pi resolves each model and uses its api, as in a Turn. The `harness.catalog` gateway applies. The
    key never enters the check container, its argv or its log. The check pod runs no Workspace code and has no Sandbox.
  - **Its own objects.** The check pod reads no object that an Instance's pod reads. `up` writes copies from the values
    on the host:
    - a ConfigMap with the harness config and the rules of its `proxy`;
    - a ConfigMap with the trust bundle;
    - a Secret with the literal values of the held secrets that it checks, which only its `proxy` container mounts;
    - a Secret with the literal `harness.env` values.

    A held secret from `valueFrom` stays a reference to the user's Secret. A literal value is thus held twice while the
    check pod lives. `up` deletes these objects after the check, and also when it stops on a signal (below).

  - **What it checks.** It checks every carried model that a Harness runs, in one check pod. A typo, a retired model and
    a model that the key cannot use are each per model. Each Harness, of a Sandbox's Custodian or of the Instance
    Custodian, calls out from an ordinary pod of the Instance's namespace through a `proxy` with the same guard. So one
    check pod stands for all of them. For each provider, it holds the keys that the first placement that runs one of its
    models holds, with that placement's binding, and it holds the secret of each MCP server that an Agent names.

    When no placement holds a key of the provider, the check pod holds none. Then pi refuses the call
    (`not configured`), and the converge fails. A signing credential in `harness.env` reaches the check pod, as it
    reaches a Turn. An id that pi does not know (a typo) fails, because pi resolves no model for it. An id that pi
    knows, and for which jr2 knows no key name, is checked with no held key, as a Turn runs it. The model of an Agent
    with a guest harness is checked in the same way, through pi's adapter for its provider, and so is each model that
    its `extraModels` gives
    ([ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)):
    that proves the key, the model's id and the path, and not the guest harness's own request. The check pod finds those
    models with the Harness's catalog, as a Turn does, so it checks the model that `"cheaper"` gives. The check pod has
    the priority class of the control tier (ADR-0060).

  - **MCP servers.** The check pod also checks each remote MCP server that an Agent names
    ([ADR-0079](0079-an-agent-holds-mcp-tools-a-machine-calls-them-as-an-effect-and-the-machine-is-the-approval.md)). It
    reads the server's `tools/list` through its `proxy`, with the Stand-in of the server's secret, as a Turn reads it.
    An allowlisted tool name that the list does not have fails the converge, and the result names the server and the
    tool. A server that refuses the request (a 401 or a 403: a wrong or expired token) fails the converge, as a model
    key that the provider refuses does. A server that does not answer is a warning: the first Turn of a conversation
    fails with a named error when the server does not answer then. A stdio server is not checked: it runs as Workspace
    code in the Sandbox, and the check pod runs none. Each server has 60 s for its whole listing, after the models. Two
    literals set it, `PREFLIGHT_MCP_BUDGET_SECONDS` in `preflight-line.ts` and `CHECK_MCP_SECONDS` in `up.ts`, and a
    test holds them equal. The pod writes the list, and `up` compares it with the allowlists.
  - **The request.** The check's request shares these with a Turn's: the model, its api, its endpoint and key, the
    completion limit (what pi-ai sends for a Turn), the retries, no forced tool, and the level of a definition with no
    `thinkingLevel` (`off`: no `reasoning` is sent). It does not share these: it has no system prompt, one tool, no
    session id, and a one-line prompt (one text part, as a Turn's user message has parts). These are limits of the
    check:
    - An endpoint whose context is too small for a Turn's prompt can pass the check.
    - A `thinkingLevel` that a Turn gets as a Dial, in the input of its invoke or from a Chart, is not checked: `up`
      reads the definitions of the Agents, and not the Turns.
    - The `thinkingLevel` of an Agent with a guest harness is not checked: the guest harness makes the Turn's request,
      and the check cannot send the same one.
  - **The thinking levels.** An endpoint can take one level and refuse the next: a vLLM answers a 400 to a
    `reasoning_effort` that the model does not have. So after a model passes, the check pod calls it once more at each
    `thinkingLevel` of a definition that names it, other than `off`, with the same rules and no forced tool. Each level
    has the time of a model. A level that the endpoint refuses fails the converge, and the result names the Agents that
    have it. When the model's own check fails, its levels are not checked, because they would fail for the same cause.
  - **The call.** The first call is the request that a Turn sends. So a pass always means that the Turn's request works.
    Its answer decides:
    - A tool call: the check passes.
    - An error: the check fails, or it is busy (below). A forced tool could pass where a Turn fails: a vLLM behind a
      `harness.catalog` gateway, with no `--enable-auto-tool-choice`, answers a named tool by guided decoding and
      refuses the Turn's request.
    - Text from the custom provider: a Turn there gets a nudge after text, so the check sends the same call once more. A
      tool call then passes, an error decides as above, and text again fails, because that is how a vLLM with no tool
      parser answers.
    - Text from any other model: a warning. When the model is of pi's catalog, has `off`, is not moved to a gateway, and
      its api has a form for a forced tool, a second call forces the tool. It does not change the verdict, only the
      words of the warning: with a tool call, the model answered in text when the tool was not forced; with text or an
      error, the model gave no tool call either way. Anthropic refuses a forced tool while the model thinks, so a model
      with no `off` gets no second call.
  - **Busy.** A provider that is busy after the retries of a Turn ([ADR-0064](0064-a-workspace-waits-for-capacity.md))
    is a warning: it answered, and it took the key. Busy is a 429, a 529, an overload, a rate limit or
    `ResourceExhausted`. A 503 alone is a failure, because a gateway with no backend and a server that still loads its
    model answer 503, and a Turn there fails. The check waits at most 20 s for one `retry-after`. When a provider asks
    for more, the call stops with its 429, and that is busy.
  - **Time.** A call waits 120 s for its first event (text, thinking, a tool call or the end), and then 60 s for each
    gap between two events. An Ollama endpoint loads the model on the first request, and a llama.cpp on a CPU reads the
    prompt before it writes: both are slow to start, and then they stream. An endpoint that stops for a minute in the
    middle of an answer is one that a Turn cannot use either. Each model has 360 s for all its calls: two calls, each
    with 120 s to its first event and 60 s of the gaps that follow. Each model has its own 360 s, so one slow model does
    not use the time of the others. Two literals set it, `PREFLIGHT_MODEL_BUDGET_SECONDS` in `preflight-line.ts` for the
    check and `CHECK_MODEL_SECONDS` in `up.ts` for the pod, and a test holds them equal. A call or a model that runs out
    fails. For the custom provider and a gateway, the error adds that a model that loads on first use can take longer.
  - **Busy, when a call runs out.** The rule: the last status that any try of the call got was a 429 or a 529, and then
    the call ran out. A later 200 or 503 clears it. pi-ai sends each retry as a new request. The check sees each try
    through a `fetch` wrapper of its own. It sees Bedrock's tries through `onResponse`, because Bedrock's retries are
    the AWS SDK's own (pi-ai's `maxRetries` does not reach them). Google's and Vertex's adapters refuse a `fetch` that
    is not `globalThis.fetch`, so the check passes them none and does not replace the global one. For them only the
    final error counts: a 429 followed by a retry that never answers fails the check, where for the other apis it is
    busy. A second call that runs out does not change the verdict of the first.
  - **The order.** With `metrics.serviceMonitor`, the read of the ServiceMonitor CRD comes before the first apply, so
    `up` applies nothing to a cluster that has no such CRD (ADR-0087). The checks run before `up` writes an object that
    the Orchestrator, the operator or a Custodian reads. Only these come before them, in this order: the namespace, its
    label and its Pod Security level; the Instance manifests, because the checks read the Secrets that they make, and a
    tool makes them while `up` builds; the admission policy of Docker access with its binding (ADR-0085); the
    PriorityClasses; the policy that denies all traffic of each Sandbox and the policy that closes each pod of a
    function; the images that `up` builds and delivers; the Trials of what a Sandbox requires, each with objects of its
    own, and the Proofs (ADR-0084, ADR-0089). The operator (its CRDs, RBAC and Deployment, its label and its rollout),
    agent-sandbox and jr2's policy of it, a deploy key and the wait for its registration (ADR-0047), the trust bundle,
    each Secret of values, the converged ConfigMap and the instance List come after every check passes. The
    ServiceMonitors come after the publish of the Assembly, as a List of their own, so a refusal of their apply leaves
    the Instance and its Assembly in place.
  - **When a check fails.** The converge stops. `up` applied only the items above and the check pod with its own
    objects, and it deleted the check pod and its objects. The Instance manifests stay applied, and none is deleted. It
    also deleted the leftovers of earlier runs (below). The admission policy of Docker access stays. The operator,
    agent-sandbox, the Orchestrator, its Assembly and every pod of the Instance continue to run as before. Nothing else
    is deleted, and no Assembly is published.
  - **The pod.** `up` reports every failure of the check pod in one error. When the cluster refuses the check pod (a
    quota, a Pod Security level, a webhook), the check of each of its models fails. In a new namespace, `up` waits up to
    10 s for the `default` ServiceAccount before it calls a refusal a refusal. The check container writes a start line
    and a result line for each model. `up` reads its log while it runs, and writes each result as it comes. When the pod
    stops before the end, the error names the model that the check was on, and each model that it never reached. The
    name of the pod is unique to the run (`jr2-provider-preflight-<run>-<n>`), and each object of the check carries that
    name, so two runs in one namespace do not touch each other. `up` deletes the objects of the check after it. `up`
    waits up to 300 s for the check container to start (two cold image pulls), and it writes each new reason that the
    pod gives for the wait. Then it waits 360 s for each model (the model's own budget in the check), and 30 s more for
    the Node.js process, which runs under tini as the Harness does, to start. It stops at once in these cases:
    - A container cannot start: a crash loop, a missing Secret or key in the env (`CreateContainerConfigError`), or a
      pull that the registry refuses (not found, manifest unknown, unauthorized, denied). A slow or limited pull, and a
      `CreateContainerError`, can pass by themselves, so the wait goes on.
    - A volume cannot mount: the trust ConfigMap or a Secret of the check pod is missing. This is a jr2 defect, and the
      error says to run `up` again. The kubelet says so in a `FailedMount` event. It counts when the kubelet says it
      again (its count or its last time goes up), because the first can be a race with the objects of the same apply.
  - **Leftovers.** While the check pod lives, `up` handles `SIGINT` (Ctrl-C) and `SIGTERM` (a supervisor): it deletes
    the check pod and each of its objects, because its Secrets can hold a literal model key, and then it exits as the
    signal would end it (128 and the signal's number). A second signal while it deletes takes the signal's default
    action. A stop that no handler sees (`SIGKILL`, a lost host) leaves the pod: the kubelet stops a running pod at its
    `activeDeadlineSeconds`, and a pod that no node took has no start time, so that deadline never applies to it. So a
    later `up` of the same Instance deletes these objects:
    - each check pod that ended more than 10 minutes before: in that time, the run that made the pod can still read its
      log;
    - each check pod, in any phase, that is older than its `activeDeadlineSeconds` and 10 minutes;
    - the objects of those pods, and each object of a check that is more than one hour old and whose pod is gone.

    It never deletes the objects of another Instance.

  - **Skipping it.** `jr2 up --skip-provider-preflight` runs no check pod, so it checks no model and no MCP server's
    tool list. A check can fail when the model works, for example when a model loads for longer than the check waits.
    That fault must not stop every converge until jr2 is fixed. The skip is never silent: `up` writes one warning line,
    which names each model and each MCP server that it did not check. `up` still deletes the leftovers of earlier runs,
    because their Secrets can hold a key. The flag has no config key, because no flag of `up` has one (CI gives `--yes`
    as a flag). A model that does not work then fails in a run, as `agent.fault`.
  - **Its labels.** The check pod has labels of its own, which no Custodian has. So no policy of a pair admits a Sandbox
    to it, and neither the operator nor the Orchestrator reads it as a Custodian. Its own NetworkPolicy gives it what a
    Custodian's gives for calls out, and admits nothing in.

**`jr2 down`** removes the Instance from the cluster: its namespace, with all that is in it. It asks for confirmation
unless `--yes` is given (for CI). It removes nothing that Instances share, and nothing on a node. When no other Instance
is left on the cluster, its last line says that the shared parts stay, and names `jr2 cluster remove`.

## `jr2 cluster init` prepares the nodes, for a person who may change them

`jr2 up` proves the Requirements of an Instance and changes no node to meet one. The admin of a cluster meets them by
the means of their choice, and names the RuntimeClasses for Sandboxes in the cluster's record (ADR-0089).
`jr2 cluster init` is the easy way for a cluster with no runtime that gives a Sandbox a kernel of its own: a kind
cluster on a laptop, a home lab, a cluster whose owner is the person at the keyboard.

- **Three commands act on the Requirements of a cluster** (ADR-0089). `jr2 cluster prove` runs each Trial on each node,
  for each RuntimeClass of the cluster's record, and the Trial of a query pod one time on each node, writes the Proofs,
  and installs nothing. `jr2 cluster accept <requirement> <level>` writes a lower Level into the cluster's record, after
  it asks, and with the full Level it takes the lower one back and asks nothing. `jr2 cluster init` prepares a cluster:
  it prints its steps as a plan, asks one time, and runs them (ADR-0089 has the steps). It installs jr2's Kata, or with
  `--runtime-class <name>` it uses a RuntimeClass that exists and installs no runtime. Then it applies jr2's cluster
  policies, names each such RuntimeClass in the cluster's record, and does what `prove` does. Each choice is also a
  flag. With no person at the keyboard, `init` accepts no lower Level and names the `accept` command. `init`, `prove`
  and `remove` of jr2's Kata take a label selector, `-l`, and then act only on the nodes that it selects. The exit code
  of `prove` and `init` is 0 when at least one node can serve a Sandbox, at least one can serve a query pod, and the
  operator's bound holds, and 1 in each other case (ADR-0089).
- **`up` needs none of them on a cluster that meets each Requirement, but with `operator.manage: false`.** On a cluster
  with no VM runtime, `up` refuses an Instance whose Machines have a Workspace until the admin runs `jr2 cluster init`
  or accepts the Level `node`, and the refusal prints the command. With `operator.manage: false`, `up` writes no Proof,
  so the admin runs `jr2 cluster prove`. `up` then also refuses while the admission policy `jr2-operator-boundary` and
  its binding, and for Docker access `jr2-sandbox-privileged` and its binding, are not on the cluster as this Kit
  applies them: each run of `jr2 cluster init` that does not abort applies them (ADR-0001, ADR-0085), so the cluster's
  admin runs it again after each upgrade of the Kit. They change no node, so no question comes before them.
- **`jr2 cluster init` is the only command of jr2 that changes a node, and only when it installs jr2's Kata.** It
  installs Kata Containers with jr2's handler on each node of its selection that has KVM, but for a control-plane node
  that no `-l` selects (ADR-0085). Before it applies anything, it lists each part: the objects in the cluster, the files
  and the kernel modules on each node, and that the install restarts containerd on each such node. It asks under its own
  confirmation, which `--yes` answers. The question names each such node, and says that `-l` chooses others: no Instance
  limits the install, whatever its `sandbox.nodeSelector` is. Each run that does not refuse or abort reads each node
  with a short pod and records its facts. The read asks nothing, and before a read that no question comes before, the
  command prints what the read does on a node (ADR-0085). A run that finds each part asks nothing and installs nothing
  on a node: it reads each node of jr2's Kata again, runs the Trials there again, and writes the Proofs or takes them
  away (ADR-0089). A node that joins later has no Kata until the next run.
- **Each of them targets the current context**, as each command does, and reads no instance: it needs no
  `jr2.config.ts`, so the owner of a cluster can run it before an Instance exists, and after the last one is gone.
- **None of them creates a cluster or installs a CNI.** A kind cluster needs node settings that only a kind config file
  can give; jr2 ships that file, and the install page gives the command (ADR-0085). The file also turns kind's own CNI
  off, and the install page gives the install of a CNI that holds the Fence (ADR-0084).
- **`jr2 cluster remove` removes each part of jr2 that belongs to the cluster.** It is the counterpart of
  `jr2 cluster init`, and of what each `jr2 up` adds for all Instances. It reads no Instance, so it also cleans a
  cluster where `init` ran and no Instance was ever there. Its other two forms remove less: with `-l` it removes jr2's
  Kata, with its Proofs, from the selected nodes alone, and an Instance can be there; with `--runtime-class <name>` it
  removes no runtime, and takes the name out of the cluster's record, and then the Proofs of that RuntimeClass off each
  node (ADR-0089).
  - **It removes** the cluster's record and the record of the nodes, each Proof, jr2's admission policies with their
    bindings, the operator with its CRDs and its namespace `jr2-system` (and so the operator's ServiceMonitor), the
    PriorityClasses that `up` made, the agent-sandbox that jr2 installed, and jr2's Kata, as ADR-0085 states. Then it
    sweeps the images that nothing uses, as `down` does (ADR-0039). `--keep-kata` keeps Kata, so that no containerd
    restarts and the next `init` finds it. It prints this as a plan, with what it keeps, and asks one time.
  - **It refuses while an Instance is there,** before it asks and with no change, and names each namespace with its
    Instance. It refuses too when it cannot list the namespaces. What it removes is what each Instance needs: with no
    admission policy of Docker access, a namespace that Docker access made `privileged` admits a privileged pod on the
    node's kernel. No flag overrides the refusal; the user removes each Instance first.
  - **A removal of Kata refuses while a pod uses it.** This holds for the whole cluster and for `-l`, for a pod of any
    owner on the RuntimeClass `kata-jr2` on one of the nodes. The cleanup takes the runtime of such a pod away under it.
    The refusal names each pod, and no flag overrides it. A pod that is being deleted is waited for first.
  - **It refuses when a part is newer than its Kit:** the operator or a policy, jr2's Kata, or the agent-sandbox that
    jr2 installed. A newer Kit can have installed an object that an older one does not know, and the removal would leave
    it with no word. The refusal names the version to run. An older part is no reason: this Kit knows its objects.
  - **It keeps a part of another owner, and names it.** An operator whose Deployment has no label `jr2.dev/version` is
    the cluster admin's (`operator.manage: false`). It stays with its CRDs, with `jr2-system`, with the policy
    `jr2-operator-boundary`, because an operator with no policy writes pods in each namespace (ADR-0001), and with the
    PriorityClass `jr2-control`, which its pod can name. An agent-sandbox or a Kata that jr2 did not install stays, and
    so does a PriorityClass that does not have jr2's label.
  - **It takes jr2's agent-sandbox** (the namespace `agent-sandbox-system` with the controller's leader-election Lease,
    the ClusterRole and its binding, and the CRD `sandboxes.agents.x-k8s.io`) only while no Sandbox CR exists in a
    namespace without the label `jr2.dev/instance`. A delete of the CRD deletes each Sandbox of each owner at once, with
    its pod (measured on kind, 2026-11-29), and a Sandbox with no controller runs on with nothing to delete it at its
    shutdown time (measured on kind: a Sandbox of another owner stayed `Running` after the controller went, 2026-11-29).
    So while such a Sandbox exists, or when the list fails, the CRD and the controller stay, and the command names what
    it kept, why, and the commands that remove it.
  - **The order.** It deletes the cluster's record, takes each Proof off each node, and then does the rest. It takes the
    Proofs off one more time when the operator's namespace is gone (ADR-0089 has the reason). So its user needs `patch`
    on nodes. Kata goes last, because its cleanup restarts containerd. Each step takes an object that is not there for
    done, so a second run does what a first one left. When a write of a node fails the first time, nothing but the
    record is gone. When one fails the last time, the rest is removed, and the command ends with the exit code 1 and
    prints the `kubectl label nodes` command that takes the label off.

## Addressing: cluster is address, namespace is identity, the cluster is the record

- **Cluster = address**: always the current kube context (`--context` to override), never recorded in the repo. The
  instance repo must stay deployable anywhere. So the RuntimeClasses for Sandboxes and each lower Level that the admin
  accepted are in the cluster's record, a ConfigMap in `jr2-system`, and never in the repo (ADR-0089).
- **Namespace = identity**: set in `jr2.config.ts` (default: the instance `name`), `-n` overrides. The same namespace on
  kind and prod is what makes switching painless. `up` refuses the namespace `jr2-system`, from the name or from `-n`,
  before it reads the cluster or applies anything: it is the operator's namespace, and an Instance there would put its
  pods and its user's env beside the operator's own objects.
- **Convergence is claimed only of observed state.** Every layer `up` rolls out is checked against the pod actually
  serving — the running image must be the intended one before `up` says `converged`. The staleness labels `up` stamps
  decide whether to spend a build; they are never evidence that the cluster is correct, because a run that reports
  success off its own bookkeeping can deploy nothing and still congratulate itself. Tag equality is the whole check, and
  is only sound because the tag is a content address: on the `kind load` path a pod's `imageID` is containerd's manifest
  digest under a rewritten repo name, comparable to nothing the host holds.
- **No local target state.** Whether this cluster hosts the instance is derived from the cluster: `up` finds the
  instance's labeled objects → converge silently (it's home); finds nothing → confirm first-time setup interactively
  (`--yes` for CI); finds objects labeled as a _different_ instance → refuse. Run-verbs against a cluster with no
  instance error with "not deployed here — right context?". This is the guardrail against silently pointing at the wrong
  cluster, without a state file that can itself go stale.
- **CLI transport**: run-verbs port-forward the Orchestrator Service via the kube API for the duration of the command
  and read the Instance token from its Secret — kube RBAC is the real gate. `--url`/`JR2_URL` (+ token env, any Caller's
  credential, [ADR-0078](0078-a-caller-comes-from-one-authenticator-seam-and-acts-within-its-scopes.md)) is the escape
  hatch for ingress-exposed instances and callers without cluster creds.
- **A dead ADDRESS and an absent IDENTITY are two faults, and resolution names which.** They share a verb and a context
  but not a fix: one is the network, the other is `jr2 up`. A cluster that answered and holds no instance Secret is "not
  deployed here — right context?"; a cluster that could not answer at all is "cannot reach the cluster — context X: …",
  carrying kubectl's own reason. Merging them — which is the easy shape, since both end in no token — sends a user whose
  VPN is down to go and check a context that was right all along. They are told apart by EXIT CODE, not by matching on
  kubectl's English: the Secret read passes `--ignore-not-found`, so an absent Secret exits 0 with empty output and
  everything else (no route, no credentials, RBAC refusing the read) exits non-zero and is reported.
- **Resolution is bounded; converge is not.** A run-verb waits **10s** to find out whether the cluster is there, and
  then fails with the reason above. Unbounded, it does not fail at all: a cluster whose API server accepts the
  connection and says nothing (a dropped SYN, a sleeping VPN) makes `jr2 runs` hang with no ceiling, which is the one
  outcome a CLI must never have. The bound is spent twice over, because `--request-timeout` bounds a single server
  request while kubectl retries API discovery behind it — measured, a 5s flag bought a 25s command — so the flag makes
  each attempt give up promptly and a process deadline is what bounds the command. It covers the resolution path only:
  `jr2 up` legitimately waits on rollouts for minutes and says so with its own `--timeout`.

## Sharing is npm; the instance repo is a deployment assembly

Nothing in `jr2.config.ts` is useful to others _by design_ — it is the boundary where shared code meets your repos and
your cluster. Reusable work is published as npm packages, and a package exports a **Machine**, nothing beside it: its
Agents are its own actor slots and its Sandbox Image is a `workspace()` option, so a workflow file imports the Machine
and the parts ride along (ADR-0049). Nobody clones an instance repo to reuse it — `jr2 init` + a dependency is the path.
`up` typechecks the instance before it builds anything and refuses on errors (ADR-0050): a wrong Agent slot or a
`customize()` of a part the Machine does not carry is a compile error at the door, not a mid-run failure.
`jr2.config.ts` stays committed (the instance repo is the GitOps unit, ADR-0008); everything deployment-varying resolves
from env.

## Considered options

- **Keep host dev mode as an accelerator** (hot reload, in-process debugging) beside a context-targeted everything else.
  Rejected: the two-worlds split _is_ the footgun factory, and "same folder runs locally and deployed" (ADR-0008) is
  only actually delivered when there is one world. Inner-loop cost is absorbed by staleness-checked builds; a `--watch`
  rebuild-redeploy loop can come later.
- **A setup command that `up` needs first** (`jr2 install`, then `jr2 up`). Rejected: a two-step runbook reintroduces
  "you forgot step 1", which `up` would have to detect anyway. So each object that an Instance needs, `up` converges. A
  Requirement that the cluster does not meet is the one thing that it cannot converge, because the nodes and their risk
  are the admin's: it refuses, and the refusal prints the command (ADR-0089).
- **`up` installs the runtime on the nodes when a node can run it**, after it asks. Rejected: the person who converges
  an Instance is often not a person who may restart containerd on a node, and a command that sometimes changes nodes
  cannot be given to a pipeline or to a team with rights in one namespace. A cluster whose nodes nobody may change could
  not converge at all.
- **A committed or locally-cached deployment target.** Rejected twice: committed addresses break repo reuse; a local
  cache (`.jr2/target.json`) is derived state that can lie. The cluster itself is the record.
- **`jr2 down --all`, which also removed the shared parts.** Rejected: it ran from the folder of an Instance that is
  still there, so after a plain `jr2 down`, or an `init` with no Instance, no command removed them.
- **A flag that removes the shared parts, or Kata, under an Instance or a pod that uses them.** Rejected: the Instance
  or the pod fails later, far from the cause, and the user can remove it first.
- **`jr2 cluster init` installs Kata only where an Instance's `sandbox.nodeSelector` selects.** Rejected: a cluster has
  many Instances, and the command runs before the first. `-l` says it.
- **The user applies the objects that the Instance needs**, by hand or in a justfile. Rejected: the first converge is
  then a runbook (make the namespace, apply, wait, `jr2 up`), and each `jr2 down` starts it again.
- **The paths of a secret store in `jr2.config.ts`**, from which `up` makes the `ExternalSecret`. Rejected: it ties jr2
  to one tool, and it does nothing for an object that makes no Secret.
- **A list of the permitted kinds of an Instance manifest.** Rejected: jr2 would have to know each tool that makes a
  Secret. The refusals name what would do harm.
- **Helm or kustomize for the Instance manifests.** Rejected: they serve many releases in one namespace, packages for
  other people, and differences between environments. An Instance has a namespace of its own, its objects are for its
  user alone, and the config field chooses a folder for each cluster. A user who needs such a tool renders its output
  into the folder.
- **Instance manifests with `--force-conflicts`**, as jr2 applies its own objects. Rejected: jr2 is the only writer of
  its own objects, and not of these. The force would take a field from Argo CD with no word, and Argo CD would take it
  back.
- **`jr2` creating clusters** (`jr2 cluster up`, or an interactive offer). Rejected: with no baked mounts, a cluster
  needs nothing of jr2 at its creation, only the means to meet the Requirements (ADR-0089); creating a cluster is
  infrastructure provisioning, like installing docker.

## Consequences

- The everyday story is two commands ever: `jr2 init`, `jr2 up`. The rest of the CLI is in ADR-0009's table, and the
  workspace verbs `workspace ls|shell|forward|rm` are among them.
- **The workspace verbs are not run-verbs.** They address the Workspace objects of the current context, and the pods of
  each, with its kube credentials alone: no port-forward to the Orchestrator, no Instance token and no Caller scope. So
  they work when the Orchestrator is down, and kube RBAC on those objects and their pods is the whole gate.
- **An Instance of a Kit before 1.0 is not changed in place.** Such a Kit installed parts on the nodes and cluster-wide
  objects that this Kit does not know. Remove such an Instance with `jr2 down --all` of its own Kit, then converge with
  this one.
- **Simplification must not surprise**: `up` prompts exactly when meeting a cluster that isn't yet home, and run-verbs
  print the context they're talking to — the ambient-context magic stays visible.
- The snapshot store (sqlite) moves onto a PVC in the instance's namespace; `.jr2/` shrinks to scratch.
- `jr2 build` (build + push + render manifests, no apply — the pure-GitOps CI verb) is planned but deferred; `up` in CI
  covers the interim.
- The e2e tier (ADR-0010) loses `jr2 dev` as its per-scenario fixture; the fixture boots the Orchestrator's server
  entrypoint as a host process instead — the same real server the cluster runs, no cluster, no user-facing verb.
- The justfile returns to kit-repo development only; no instance operation appears in it.
