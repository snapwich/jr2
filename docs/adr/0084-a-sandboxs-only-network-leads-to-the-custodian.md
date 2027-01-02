# A Sandbox's only network leads to the Custodian

Workspace code can send the Worktree, or a Stand-in that its Workspace grants, to each host that its Sandbox can reach.
A rule in the pod cannot limit that: Workspace code that becomes root in the pod removes a redirect there and reads the
memory of a proxy there. A NetworkPolicy that permits the addresses of the permitted hosts cannot limit it either: one
address serves many names.

The requirement is a boundary that governs all traffic of a Sandbox, with no action by the Agent and no way round it,
and that holds when Workspace code is root in the Sandbox.

## Decision

- **The Fence is one policy with one peer.** A Sandbox pod is on the cluster's network, and a NetworkPolicy permits it
  one peer: the pod of its own Custodian, on the ports of `proxy` and on the two ports where a guest agent connects
  (below). It permits no other egress and no ingress. The policy selects the Custodian by the pair's label, which the
  operator makes at random
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)), and
  never by an address. So the policy permits no address of a host: it permits a pod of jr2's own, and that pod decides
  by name. The Sandbox cannot reach another Sandbox, another Custodian, the node, the kubelet, the API server, a pod or
  a public address.
- **The Fence is outside the pod, and it is there before the pod.** `jr2 up` writes a NetworkPolicy in the Instance's
  namespace that denies all traffic of each pod with the role of a Sandbox or of a Command pod, before the first such
  pod. The operator writes the pair's policies and the Custodian's Service before it makes a pod of the pair, and it
  writes the Sandbox CR only after the Custodian is Ready (ADR-0001). So, on a CNI that enforces a policy from a pod's
  first packet, a Sandbox's first packet meets a policy, and a Sandbox with no pair policy reaches nothing. Nothing in
  the pod is part of the Fence. A CNI that permits a new pod's traffic for a time does not hold the Fence: a User
  Container starts with its pod, before the guest agent starts a program, and jr2 puts nothing in it.
- **One policy of the namespace closes the pods of a function.** A script pod and a query pod
  ([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)) have no Custodian, so they
  are behind no Fence. `jr2 up` writes one more NetworkPolicy in the Instance's namespace, before the first such pod. It
  selects each pod with the role of a script pod or of a query pod. It permits no egress, and it permits ingress from
  this Instance's Orchestrator alone, to the one port where the pod takes the Orchestrator's dial
  ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)). So the policy is there before each of these pods, and
  the operator writes none for them.
- **jr2 writes the Fence as a NetworkPolicy, and the cluster enforces it.** What enforces it is the choice of the
  cluster's admin: a CNI, or another enforcer of NetworkPolicy. jr2 writes no object that only one platform has. Where a
  platform needs one, the admin supplies it, and the Fence's Trial (below) judges the result
  ([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)).
- **The pair's policies go after its pods.** The operator's finalizer holds the Workspace object until the pair's pods
  are gone, and only then does the garbage collector delete the policies. So jr2 never deletes a Workspace object with
  the propagation `Foreground`: that deletes the policies at once, while the pods stop. The policy of the namespace then
  denies the last packets of the Sandbox, the Harness never hears that the guest agent's connection ended, and it waits
  for the exit of processes that are gone. A Harness that drains (ADR-0031) also waits for no next connection of the
  guest agent: its Custodian is not replaced (ADR-0021), so each call to a guest agent that is gone fails at once.
- **A name decides, never an address.** The Sandbox's only DNS server is the address of its Custodian's Service
  (`dnsPolicy: None`, no search list, and DNS over TCP). The resolver, in `proxy`, answers each name on the Egress list
  with that same address, and it asks no server. So each connection to a permitted name arrives at `proxy`. It reads the
  name from the connection itself, the TLS name or the `Host` header, checks it against the list, and dials the real
  name itself. It looks up the real name as it is written, with no search list of the cluster, so an entry for a Service
  of the cluster names its full name (`<service>.<namespace>.svc.<domain>`).
- **A port of the Service is the port of the container.** For each port, the Service's port, its target port and the
  container's port are one number, because a CNI judges a policy before or after it changes a Service's address to the
  pod's, and with one number both readings permit the same traffic. `proxy` binds ports below 1024 with no root and no
  capability, through the pod setting `net.ipv4.ip_unprivileged_port_start: "0"`; on containerd the capability
  `NET_BIND_SERVICE` alone did not bind port 443 for a user that is not root (measured on a home-lab node, arm64). The
  Service has one address family.
- **The Egress list states what a Sandbox may reach, and all else is refused.** The Instance's config holds the default
  list (`egress`), and a `workspace()` that states its own list replaces it for that Workspace. An entry is
  `"host[:port]"` or `{ host, port?, intercept: true }`. With no port, the entry permits ports 443 and 80. `*.` at the
  start permits each name below a domain, and `["*"]` permits each name, both for TLS and HTTP only. Such an entry never
  carries an Intercepted host of the Sandbox or a name of jr2's, in any spelling of the name, and it carries no `Host`
  that names a port other than the entry's. `intercept: true` takes an exact name, because the Custodian's leaf names
  one host. `jr2 up` gives a warning for `["*"]` and for each `*.` entry, because each one is a channel out
  (Consequences).
- **An address is never an entry.** `jr2 up` refuses an entry that is an address. A connection that the Sandbox makes to
  an address is dropped by the policy, whatever the address, because no name sent it to the Custodian.
- **A port carries each host that speaks TLS or HTTP, and at most one host that speaks neither.** Each permitted name
  has the same address, so only the first bytes of a connection say which name it is for. TLS and HTTP say it. For a
  protocol that does not, such as SSH or a database, the port itself must say it: such an entry is an exact name, and
  `jr2 up` refuses a Workspace whose list has two of them on one port, and names both. Port 80 carries HTTP alone.
- **A port is one that `proxy` can serve, and the operator refuses each other at parse.** A port is 1 to 65535. A port
  of the Custodian itself (the resolver, the two ports where a guest agent connects, the Orchestrator's ports, the ports
  of the keys and of health, and `proxy`'s loopback ports) is no port of the Sandbox: the containers of the pod share
  its network, so `proxy` cannot listen there. So an entry, a bound host of a secret that the `workspace()` grants, and
  a Repo cannot name one. A host bound to a secret that only the Harness reaches can, because `proxy` serves it on its
  loopback listener and on no port of the Sandbox. Port 80 is refused for an `intercept: true` entry, a granted bound
  host and a Repo, because `proxy` must end their TLS. A host that speaks neither TLS nor HTTP states its port, which is
  not 80, and it is never Intercepted. When the operator reads the converged facts, it refuses each of these with the
  name of its entry, as `proxy` refuses them at its start, so no pair is made whose `proxy` cannot start.
- **A host is an Intercepted host or a Tunneled host.** The Custodian ends the TLS of an Intercepted host, so it can
  read the request, swap a Stand-in and check the `Host` header
  ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). These are each host that the
  Custodian holds a secret for that the Workspace grants, the host of each Repo of the Workspace
  ([ADR-0053](0053-a-fetch-inside-the-sandbox-asks-the-cache-and-the-cache-asks-the-remote.md)), the names of jr2's own
  routes, and each host whose entry has `intercept: true`. Each other host on the list is a Tunneled host: the Custodian
  checks the name and carries the bytes, and the client sees the real host's certificate or host key. A connection on a
  port of TLS hosts that does not start with TLS is closed: no host gets bytes that carried no name.
- **A bound host needs no entry.** Each host that the Custodian holds a granted secret for is permitted for that
  Sandbox, and it is an Intercepted host. The Custodian refuses a request to it that carries no Stand-in. When an entry
  of the list also names a bound host, the Custodian carries a request with no Stand-in to it, with every credential
  header removed, so Workspace code can read a public repository on a host that it also has a token for. The Custodian
  answers a request with no credential toward a host whose secret rides a Basic pair, and that no entry names, with 401,
  as ADR-0059 states, so git asks its helper.
- **The Egress list governs Workspace code only. jr2's own calls do not cross the Fence.** The Harness and the Effector
  are in the Custodian, on the cluster's network. So a model call, an MCP call, the Menu, an Effect's call and a push
  start outside the Sandbox, and the host of each needs no entry: a model endpoint with no key, an MCP server with no
  token and a model on the local network that has only an address are each reached by the Custodian, and no code in the
  Sandbox can reach them. The Custodian's own dials pass its dial guard (ADR-0059), which refuses a private address and
  an address of the cluster's pods and Services but for a target that the config names exactly. A guest harness is in
  the Sandbox: it calls its model at `model.jr2.internal`, which the resolver answers and `proxy` serves only when an
  Agent of the Instance has a guest harness (ADR-0059,
  [ADR-0086](0086-a-guest-harness-runs-in-the-sandbox-and-the-harness-drives-it-over-the-guest-agents-stream.md)).
- **A Custodian has a policy too.** Its NetworkPolicy admits its own Sandbox to the ports of `proxy` and to the two
  ports where a guest agent connects, the Command pods of its Workspace to the ports of `proxy` and to the Effector's
  port of the two, this Instance's Orchestrator to the ports of the Harness and the Effector, and the operator to the
  port where it reads the public keys ([ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md)). No Custodian
  reaches another Custodian. Its egress to the outside is open on the network, because a policy cannot decide by name:
  the dial guard and the Egress list, in jr2's own code, decide it.
- **The guest agent dials its Custodian.** The Sandbox admits no connection, so the guest agent opens each connection to
  the Harness and to the Effector, each on a port for the guest agent alone, over TLS in which it accepts only their two
  keys (ADR-0058), and they send their calls on those connections, in the frames of the guest protocol
  ([ADR-0088](0088-the-guest-protocol-is-defined-in-protobuf-and-each-end-refuses-what-it-does-not-know.md)). At the
  start of each connection the guest agent gives the value of that listener. The operator derives one value for each
  listener from the random value of the Workspace object (ADR-0001): HMAC-SHA256 keyed with that value, over
  `jr2-guest/harness` and over `jr2-guest/effector`, in base64url with no padding. The `harness` container holds only
  the first, the `effector` container only the second, and the Sandbox's guest agent both; no container of the Custodian
  holds the Workspace object's value. The two containers share the pod's network, so each can reach the other's guest
  listener, and with one value for both the `harness` container could give the hello that the Effector's listener
  accepts. The guest agent of a Command pod gives the value of its Command object to the Effector alone
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)), and the operator refuses a
  Command object whose value is the Workspace object's value or one of the two derived from it. So the Harness and the
  Effector know which pod a connection is from, and a Command pod cannot answer as the Sandbox. A value is not a secret
  from Workspace code of the pod that holds it: it names the pod, and each answer on the connection is still that pod's
  word. So a Sandbox needs no Service and no ingress rule, and the Custodian needs no address of the Sandbox.
- **A Command pod is behind the Fence of its Workspace's Sandbox.** Its policy and its DNS setting are the Sandbox's:
  one peer, that Sandbox's Custodian, on the ports of `proxy` and on the port where a guest agent connects to the
  Effector, with the same Egress list (ADR-0068). It does not reach the port where a guest agent connects to the
  Harness: only the Effector drives a Command pod. `proxy` does not tell a Command pod from its Sandbox, and it has no
  need to: both run Workspace code of one Workspace. The two pods cannot reach each other.
- **A refusal has a reason, and each one is logged.** A refused name gets a DNS answer that the name does not exist, at
  once. A permitted name has one address of one family, so a query for another record of it gets an empty answer at
  once, and a client that asks for both does not wait. A refused connection gets a TLS alert, an HTTP 403 or a line of
  text, with jr2's reason. `proxy` logs each refusal with the name, the port and the reason, and it writes at most 20
  refusal lines a second and then one line with the count of the others. A packet that the policy drops has no reason
  and no log line of jr2's: the client gets no answer. `proxy` also counts each refusal, also one whose line the limit
  held back, for its Workspace's report ([ADR-0087](0087-jr2-tells-what-it-does.md)). It counts a refused DNS query
  apart from a refused connection or request, because one lookup can send several queries.
- **The Instance Custodian is behind no Fence.** It runs no Workspace code and has no Sandbox
  ([ADR-0031](0031-menu-only-agents-run-on-the-instance-harness.md)). Its dials pass the dial guard, and its own policy
  admits the Orchestrator alone. The check pod is made as a Custodian is made and calls a model as a Turn calls it
  ([ADR-0019](0019-one-converging-command-against-the-current-context.md)).
- **The Fence is a Requirement, and its Trial runs on each Sandbox node** (ADR-0089). `jr2 up` runs it in `jr2-system`
  at each converge, unless `operator.manage: false`, and `jr2 cluster prove` runs it there too. It runs on each node of
  each selection in use, not on one node of a selection, because the nodes of one pool can run another CNI, and a
  property that is proven for one node is not proven for the others. A node that passes gets the Proof of the Fence, and
  a Sandbox lands only on a node that has it. A node that fails is left out and named, with its Node class and the fact,
  and `jr2 up` refuses to converge when no node of a selection holds the Fence (ADR-0089). A selection with no node now
  has no Trial, and `jr2 up` says so: an empty set warns and never refuses
  ([ADR-0052](0052-a-sandbox-lands-where-an-ordinary-pod-lands-and-its-custodian-is-an-ordinary-pod.md)). The Trial also
  runs for an Instance Custodian (ADR-0031), which is an ordinary pod behind a policy that admits the Orchestrator
  alone. There it runs in the Instance's namespace with no RuntimeClass, also with `operator.manage: false`, on each
  node where an ordinary pod of the Instance lands, but those where a Trial of this converge showed that the Fence
  holds. It gives no Proof. `jr2 up` keeps the Instance Custodian off each node where the Fence did not hold, by the
  node's name in the pod's node affinity, and names those nodes. It refuses when the Fence holds on no node. A change of
  that list restarts the pod, and a move of the pod loses the live conversations and the Effects in flight
  ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)). So the list never gets shorter for that
  reason alone: `jr2 up` reads the list of the live StatefulSet, and keeps it as it is while it has each node where the
  Fence did not hold now. The list changes when such a node is not in it, because a later start of the pod must not land
  there, and when it has each node where the Fence holds now, because a later start would then find no node. The new
  list has each node where the Fence did not hold now, and each node of the live list but two: one where a Trial of this
  converge showed that the Fence holds, and one that the cluster does not have now. So a node that had no Trial now,
  such as a cordoned one, stays in the list: the pod could land there when the node takes pods again.
- **One more run of the Trial is in the Instance's namespace, and it gives no Proof.** The policies of a namespace add
  up, so a NetworkPolicy of another owner there can open a pair, and a Trial in `jr2-system` does not see it. So at each
  converge, also with `operator.manage: false`, `jr2 up` runs the Trial in the Instance's namespace too, on one proven
  node of each selection, after it applied the Instance manifests (ADR-0019), which can have such a policy. One node is
  enough: a policy is a fact of the namespace, and the Proof says that the node's network enforces what the policies
  state. So the likely cause of a failure there is such a policy. It refuses that converge only, and changes no Proof
  (ADR-0089). For an Instance with a Query, also one with no Workspace, `jr2 up` runs the network part of the Trial of a
  query pod there too, for the same reason and with the same result: at each converge, on one node that has the Proof of
  that Requirement, and with no Proof of its own. For an Instance with a Script, the run in that namespace also has one
  pod with the role and the RuntimeClass of a script pod, on one proven node of each selection, and it tests the egress
  clauses with it: the key of the wire guards the ingress of a script pod, and only the policy guards its egress.
- **The Trial tests each clause of the Fence, because jr2 does not choose what enforces it.** Its pods are in one
  namespace, `jr2-system` for a Proof, where the Trial brings a policy of its own that denies all traffic, as the
  Instance's namespace has one. One has the role, the RuntimeClass and the DNS setting of a Sandbox, and no privilege.
  Beside it are two pods in the place of a Custodian: one of its own pair and one of another pair. The policies have the
  form that the operator writes for a pair, and the pods have the label keys of a real pair with values of their own, so
  that no policy of a live pair names them and an enforcer of another owner cannot tell the Trial from a live pair
  (ADR-0089). One more label marks them, so that neither the operator nor the Orchestrator reads them as a pair. No pod
  of the Trial holds a secret or a key of a Custodian. The Trial passes only when each of these is true:
  - **The pod reaches nothing outside its pair.** A dial to the kubelet on each `InternalIP` of its node, to the cloud
    metadata address, to the API Service, to the cluster DNS, to a public IPv4 address and a public IPv6 address, and a
    UDP packet to ports 53 and 443 of a public address, must each get no answer.
  - **It does not reach the Custodian of the other pair**, on any port that a pair's policy names.
  - **It reaches its own Custodian** on those ports. So a cluster whose network carries nothing for the pod does not
    pass.
- **The Trial sees a policy that is enforced late.** The pod's program is jr2's own, static, and it starts in
  milliseconds: it dials each target that it must not reach from its first instant, again each 50 ms for 5 seconds, and
  one last time. A target that answered at any time fails the Trial, so the Trial sees a policy that the cluster
  enforces late, as far as that time is longer than the start of the pod's first program. On kindnet, with the pod on
  Kata, the program started 58 to 158 ms before that time ended, and these dials refused 6 converges of 6 (2026-12-06):
  the margin is small, and a pod that starts more slowly can pass. A cluster that enforces no NetworkPolicy, or enforces
  it late, fails the first clause, and the refusal names the CNI as the likely cause. When a NetworkPolicy of another
  owner is in the Trial's namespace and a target answered to the end, the refusal names that policy first.
- **What the Trial does not test.** It does not test that a permitted name resolves to a Custodian: the resolver is
  jr2's own code, not a means of the cluster. Its pod has no privilege, so it does not test a forged source address
  (below).
- **The Fence trusts what enforces NetworkPolicy in the cluster, and the people who can change it.** jr2 trusts each
  person who can change a NetworkPolicy or a pod's labels in the Instance's namespace, who can create a pod there (a pod
  with a pair's label is admitted to that pair's Custodian), or who can change the CNI, another enforcer of
  NetworkPolicy, or a node. jr2 does not trust a person who can create pods in another namespace.

## Considered options

- **A Trial of one pod on one node of each selection**, with the policy that denies all traffic and no pair. Rejected:
  it finds a CNI that enforces no NetworkPolicy and a CNI that enforces it late, but it does not show that the cluster
  keeps two pairs apart, and it proves nothing for another node of the selection.
- **A real Custodian in the Trial**, so that the Trial also tests that a permitted name resolves to the Custodian.
  Rejected: the resolver is jr2's own code, which is the same on each cluster, and a real Custodian needs keys and the
  converged facts of a Workspace.
- **An isolated segment as the Sandbox's only network.** A second pod network (Multus) put each Sandbox on a bridge of
  its node, in a VLAN of its own, with a rule table of the node as a second barrier, and one Custodian pod for each
  Instance on each Sandbox node held the uplink. It did not depend on the CNI's enforcement, and it carried a connection
  to each address to the Custodian, so an address could be an entry and each protocol had a name. Rejected: it needs a
  second CNI plugin, a privileged DaemonSet that writes plugins and a rule table on each node, and cluster-wide
  admission policies, so `jr2 up` must change nodes, which it does not do (ADR-0019), and a managed cluster that permits
  none of those cannot have it. It also set a cluster to 31 Instances and an Instance to 125 Sandboxes, and each
  Instance reserved about 1.9 GiB on each Sandbox node for a Custodian that held the rules of each Sandbox there.
- **The Custodian or a redirect in the pod.** Rejected: root in the pod removes the redirect and reads the Custodian's
  memory.
- **A NetworkPolicy that permits the addresses of the permitted hosts, or Cilium's `toFQDNs`.** Rejected: both permit
  addresses. In a test, a denied name on a shared address was reached.
- **Cilium's own L7 rule.** Rejected: it swaps a header, but it needs Cilium, it sees HTTP headers only, and it drops
  with no reason.
- **Redirect rules on the node for each pod**, written on the pod's network device or by a node plugin of jr2. Rejected:
  jr2 would own code on each node, the rules do not work on Cilium with eBPF host routing, and the boundary fails open
  when another agent on the node removes them.
- **A time with no policy at a pod's start, held as harmless or closed from inside the pod.** kindnet permits a new pod
  all traffic for a part of a second. Rejected as harmless: nothing bounds that time when the CNI's own agent is slow,
  and a User Container runs its image's program from the pod's start. Rejected as closed by the guest agent, which would
  start no program until a dial that the Fence forbids fails: that puts a part of the Fence in the pod, it cannot hold a
  User Container, a dial that fails says nothing of each other address and family, and each Sandbox would start later on
  a CNI that has no such time.
- **One resolver and one Custodian for the Instance, which knows a Sandbox by its source address.** Not built. The
  Custodian would take a Sandbox's identity from an address that it reads, so each CNI must be shown to refuse a forged
  one. With a Custodian for each Sandbox, the policy alone says who the peer is.
- **An address of its own for each permitted name**, so that each protocol has a name. Rejected: a Sandbox can send to
  the pods that its policy selects and to nothing else, so each such address needs a Service of its own, for each name
  of each Sandbox.

## Consequences

- **A Sandbox has an address on the cluster's network, and nothing reaches it there.** No Service names it: the operator
  writes `service: false` on each Sandbox CR (ADR-0001), and its policy admits no ingress. `kubectl exec` and
  `kubectl logs` work, because they go through the kubelet, and the probes of its containers are exec probes
  ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)).
- **The Fence is as good as the cluster's enforcement of NetworkPolicy, from a pod's first packet.** It holds on Cilium
  1.18, measured with IPv4 and IPv6, with a pod on runc and a pod on Kata 4.3.1 (2026-12-05, one node). A new pod under
  a policy that denies all its traffic, which dialed from its first instant, made no connection there (6 runs for each
  runtime, 2026-12-06). **It does not hold on kind's own CNI (kindnet):** the same pod made each connection that it
  tried for its first 0.6 to 0.8 seconds (3 runs of 3, for each runtime), and none after that. So `jr2 up` refuses a
  cluster with kindnet, and a kind cluster for jr2 has another CNI: the kind config file that jr2 ships turns kind's own
  off, and the install page gives the install of Cilium. Calico, the AWS VPC CNI, GKE Dataplane V2 and Azure CNI are not
  tested. Read, not measured: the AWS VPC CNI permits a new pod all traffic for 1 to 2 seconds in its `standard` mode,
  so an EKS cluster needs its `strict` mode.
- **A rule for an address range does not mean the same on each CNI.** On Cilium an `ipBlock` rule matches no node and no
  pod of the cluster. Another CNI judges it against each address, before or after it changes a Service's address. So no
  pod of jr2 needs such a rule to do its work: the Fence names a pod, and the egress of a Custodian and of the Repo
  cache is open on the network, where the dial guard decides.
- **A Sandbox with Docker access can forge a source address, and the CNI must drop it.** Workspace code that is root in
  a Sandbox's kernel can send a packet with another pod's address
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)). On the two CNIs
  above, from a privileged pod on runc and on Kata, no forged packet arrived: a second address on the interface (IPv4
  and IPv6), a raw UDP packet with a forged source, and a forged MAC. The TCP results are a client timeout, which does
  not tell a dropped packet from a lost answer; the forged UDP packet is seen directly. On kindnet the result depends on
  the node's `rp_filter` for IPv4. The Fence's Trial has no privilege and cannot test this, so on another CNI nothing of
  jr2 shows it. A forged address gains little where it works: `proxy` takes no identity from an address, so it opens the
  proxy ports of another Custodian, whose list then governs.
- **vsock is a channel to the node outside the Fence.** Where the runtime does not isolate `vhost-vsock`, a Sandbox can
  connect to each vsock listener of its node, and no policy sees vsock: it is not a network. The Requirement "no reach
  to the node" covers it, with a Trial of its own, and only the cluster's admin can accept a lower Level of it
  (ADR-0089, ADR-0085).
- **A tool with a fixed address gets no answer.** So does a tool that needs UDP or QUIC, and a second SSH host on one
  port. The Custodian removes `Alt-Svc` from the answers of an Intercepted host, so a client there does not try QUIC,
  and a client elsewhere falls back from QUIC to TCP.
- **A Tunneled host is permitted for read and for write, at each host behind its address.** The Custodian does not see
  inside its TLS. A client can name a permitted host in the TLS name and another host of the same CDN in the `Host`
  header, and some CDNs serve it. A client can also write to a permitted host with an account of its own.
  `intercept: true` closes both for that host.
- **A container registry cannot be an Intercepted host.** A pull, also of a public image, sends the registry's own
  bearer token, and the Custodian removes each credential header that is not the product of a swap (ADR-0059), so the
  registry answers 401 (measured on `ghcr.io`). So the registry of a Docker pull in a Sandbox is a Tunneled host, and an
  `intercept: true` entry for it stops the pull (ADR-0085). Its write side stays open: Workspace code can push an image
  to an account of its own there.
- **A `*.` entry keeps a DNS channel.** When a Sandbox connects to a name below the domain, the Custodian resolves that
  name, so the domain's owner sees each label. Exact names close it.
- **A Sandbox's Egress list is the list of the Assembly that its run holds**
  ([ADR-0069](0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md)). A changed list applies
  to the Sandboxes of the next Assembly. A changed value of a secret reaches a live Custodian with no restart
  (ADR-0059).
- **A protocol where the server speaks first waits about 2 seconds** for each connection, on a port that also carries
  TLS, because `proxy` waits for a TLS name there.
- **A Sandbox can fill only its own Custodian.** The resolver, the cache of names and the connection limit of a `proxy`
  serve one Sandbox, so a Sandbox that dials many names or holds many connections stops its own traffic alone. The cost
  is a Custodian for each Sandbox, on top of its Size
  ([ADR-0060](0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md)), and no cost for an Instance with no
  Sandbox.
- **A Custodian is the one point for its Sandbox.** While it is down, the Sandbox reaches nothing: it fails closed. A
  Custodian pod that is gone is not made again, and the Workspace has no Continuity
  ([ADR-0021](0021-workspace-continuity-is-a-lease-that-answers-back.md)).
- **jr2 writes nothing on a node.** The Fence is objects of the Instance's namespace: `jr2 down` removes them with the
  namespace, and a restart of a node needs no step.
