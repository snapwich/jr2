# A Harness answers the Orchestrator alone

A red-team review (2026-09-22) found that the Harness wire had no authentication. `POST /agents/:name/:id`, the stream
and history views, and `.../abort` checked no credential, and the server bound `0.0.0.0:8080`. Iids are derivable
(`<runId>/<machine>/<agent>` for a continued conversation,
[ADR-0057](0057-a-turn-is-its-frame-its-dials-and-whether-it-continues.md)), so any pod that could reach a Harness could
admit a Turn into another conversation, read its history, or abort it. The review also found that the echo
([ADR-0023](0023-the-harness-prints-the-conversation.md)) sent the raw Instance token to every Harness on each push.

A Harness is a container of a Custodian, outside every Sandbox
([ADR-0076](0076-an-agents-control-credential-lives-only-where-no-workspace-code-runs.md)), and the Orchestrator can
write no Secret
([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)). So the
Orchestrator can give a Custodian no shared key, and each side proves itself with a key pair, in the TLS handshake of
each connection: the other side can verify the proof and cannot make it.

## Decision

- **One key pair per placement, on the Orchestrator's side.** `placementKey(key, placement)` is the Ed25519 key pair
  whose seed is `HMAC(signing key, "placement:" + placement)`. `placement` is the name of the Sandbox's Workspace
  object, or `instance` for the Instance Custodian; no Workspace object has the name `instance`. The Orchestrator proves
  it on each connection to that placement's Harness and Effector, and on each connection that the placement's Harness
  opens to it. It writes the public key into the Workspace object, and the operator gives it to the two containers in
  their env (ADR-0001); `jr2 up` gives it to the Instance Custodian. A public key is no secret, so it is in no Secret.
- **The key is derived, not stored.** The Orchestrator holds no state for a pod. A restarted Orchestrator derives the
  same key pair that a live Custodian already verifies against, so re-attach
  ([ADR-0012](0012-workspace-wrapper-machine.md)) survives with no change. The signing key never leaves the
  Orchestrator's Secret, and a connection that proves the key of one placement is refused by every other.
- **One key pair per container that the Orchestrator calls, on the Custodian's side.** The Harness and the Effector of a
  Custodian each make an Ed25519 key pair at their first start, and each keeps it in a memory volume that only that
  container mounts. A restart of the container keeps the key, and a new pod has a new one. `proxy` has no such key: the
  Orchestrator does not call it, and it is the container that reads a Sandbox's traffic.
- **The operator carries the Custodian's public keys.** It reads them from the Custodian pod that it made, at the
  address in that pod's status, and writes them into the status of the Workspace object (ADR-0001). For a placement, the
  Orchestrator trusts the keys that it reads there and no other. A Workspace whose Custodian pod is gone has no
  Continuity ([ADR-0021](0021-workspace-continuity-is-a-lease-that-answers-back.md)), so a key never changes under a
  live Workspace. For the Instance Custodian, `jr2 up` makes each key pair, writes each private key into a Secret that
  only its container mounts, and gives the Orchestrator the public keys in its config.
- **Each wire between the Orchestrator and a Custodian is mutual TLS, and no bearer.** Each connection is TLS 1.3 in
  which both sides prove an Ed25519 key, with no early data and no resumed session, so no bytes of one connection are
  good on another: a listener keeps no session and refuses a resumed one, and a dialer keeps no session and sends none.
  The Effector sends no ticket message. A Node listener sends one, because Node has no option for the number of tickets,
  and it opens nothing.
  - The Orchestrator dials the Harness and the Effector of a placement. It proves the placement's key, and it accepts
    only the key of that container, as the status of the Workspace object gives it. The Harness's wire carries admit,
    each long-poll, abort, echo, attach and each leg of a Handoff
    ([ADR-0080](0080-a-nested-workspace-takes-a-handoff-at-its-cut.md)). The Effector's wire carries each Effect
    ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)).
  - The Harness dials the Orchestrator for an Agent, on a listener that serves Harnesses alone: it reads the Menu,
    delivers a pick, marks a notice heard and sends the entries of a conversation
    ([ADR-0013](0013-the-agent-reaches-its-machine-through-a-container-it-cannot-read.md)). It names its placement as
    the server name of the connection. The Orchestrator proves that placement's key, and it accepts only the key of that
    placement's Harness. So only the Harness of a placement can speak for the picks of the Turns that are placed there.
  - **A certificate only carries a key.** Each side makes a self-signed certificate for its key. A peer compares the key
    with the one that it was given, and it reads no name, no date and no issuer from the certificate. So the wire needs
    no CA and no clock.
  - Reason: TLS proves each byte in both directions. So a body can be a stream with no end that is known at the start,
    an answer is as sure as its request, and a prompt, a conversation and an Effect's request are hidden on the
    cluster's network.
- **The guest agent answers its own Custodian alone, over the same TLS.** The operator writes the public keys of the
  Custodian's Harness and Effector into the Sandbox's template (ADR-0001). The guest agent opens each connection, the
  Custodian's side proves one of those two keys, and the guest agent refuses each other peer. This wire carries streams
  too: the output of a program, a file, a git bundle. The guest agent serves the Effector's key only the calls that a
  push, a file body and a Command pod need, and the Harness's key each call. The guest agent proves no key: it gives a
  value that says which pod the connection is from. A Sandbox's guest agent gives each listener a value of its own,
  which the operator derives from the random value of its Workspace object; a Command pod's guest agent gives the random
  value of its Command object (ADR-0084). A Sandbox has no key that jr2 trusts: all that it answers is data.
- **The pod of a function answers the Orchestrator alone, over the same TLS.** A script pod and a query pod
  ([ADR-0090](0090-a-workflows-logic-runs-as-a-script-or-a-query-and-a-write-is-a-state.md)) have no Custodian, and the
  Orchestrator dials each one itself.
  - **The Orchestrator's key is of that one pod.** Its seed is `HMAC(signing key, "function:" + name)`, where `name` is
    the name of the object that asks for the pod, and the Orchestrator never uses a name two times: the name has a
    random part of at least 128 bits, and it is unique for script pods and query pods together, also after a lost store.
    Each message that the signing key signs starts with the name of its domain, and the Orchestrator gives out no HMAC
    of the signing key over a text that another party chooses. A restarted Orchestrator reads the value that it expects
    from the object. So it is the key of no placement and of no other pod, and a restarted Orchestrator derives it
    again. The Orchestrator writes the public key and a random value into that object, and the operator gives both to
    the pod in its env (ADR-0001).
  - **The pod listens on one port, 8445, and the gate runs first there too.** It ends a handshake that does not prove
    that key, and it sends and reads nothing before the key is proven.
  - **The pod proves no key that the Orchestrator trusts.** Its certificate is for a key that it makes at its start.
    When the Orchestrator's key is proven, the pod gives the random value first, and the Orchestrator sends nothing
    before it has that value. So the code of the Assembly and an input go to that pod, and not to another one that
    answers at its address. A peer between the two cannot get the value, because it cannot prove the Orchestrator's key
    to the pod. The Orchestrator takes a pod that gives no value or a wrong one as lost, and deletes its object, so each
    other Script that ran in that pod is lost too. The value names the pod and gives no right. It is not a secret from
    the function, which runs as the one user of the pod, so each answer is the word of that pod, and the Orchestrator
    reads it as hostile (ADR-0090).
  - **The Orchestrator dials until the pod answers.** The pod has no probe, so its Ready does not say that it listens.
    The Orchestrator dials when the status has the address, and a script pod only when the operator accepted its take
    (ADR-0001). A dial with no connection, and a connection that ends, are no loss: it dials again after 100 ms, and
    each next wait is two times as long, up to 2 seconds. Before the function started, three bounds make the pod lost:
    no connection for 30 seconds, 10 connections that ended, or 120 seconds from the value to the start of the function,
    in which the pod gets the tree and loads the workflow file. After the start, the Orchestrator dials for as long as
    the pod lives, because the function goes on there, and the timeout of the function is the bound.
  - **One connection is for one function.** Its first message starts the function, or attaches to one that started. So
    two Scripts of one script pod have two connections, and one that does not read does not stop the other. When jr2
    heard that a function started, it only attaches: a pod that does not hold the function says so, and the run is lost,
    and no function starts two times.
  - **Nothing else dials the pod.** The operator copies the pod's address from the pod's status into the status of the
    object ([ADR-0063](0063-the-orchestrator-watches-the-cluster.md)). The Orchestrator takes an IP address from that
    status, and never a port or a name. The kind has a status subresource, and the Orchestrator's Role has no right on
    it. So the pod's NetworkPolicy admits this Instance's Orchestrator pods to that port and no other peer (ADR-0084),
    and the key check is the second control.
- **Every route is gated, and the gate runs first.** The Harness's listener for the Orchestrator ends a handshake that
  does not prove the Orchestrator's key, before it reads a request. So a refused caller gets no answer, and it does not
  learn which conversations exist. A refused caller creates no conversation. The Harness requires the Orchestrator's
  public key at boot and fails loudly without it.
- **The echo uses the same wire.** The Instance token enters no pod, which is what
  [ADR-0032](0032-the-console-unlocks-with-a-callers-credential.md) and
  [Secrets and trust](../site/concepts/secrets-and-trust.md) say.
- **A refused key is a fault, not a reconnect.** The Orchestrator's key is derived, and a Harness keeps its key while
  its pod lives. So a Harness that refuses the Orchestrator's key, or that proves a key that the status does not hold,
  does so on every retry. `wait` settles that as a `SettlementFault` and does not park the Turn forever.
- **A dial toward a Custodian's Harness or Effector comes from the Orchestrator alone.** The NetworkPolicy of each
  Custodian admits this Instance's Orchestrator pods to those two ports, the operator to the port where it reads the
  public keys, the Custodian's own Sandbox to the ports of `proxy` and to the two ports where its guest agent connects,
  and the Command pods of its Workspace to the ports of `proxy` and to the Effector's port of the two
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). The key check is the second control.
- **Starting a run needs a Caller with `start`.** `POST /workflows/:name/runs` is in the guarded band, where a Caller's
  `start` scope opens it ([ADR-0078](0078-a-caller-comes-from-one-authenticator-seam-and-acts-within-its-scopes.md)). A
  Harness's key is no Caller: its scope is its own agent surface.

## Considered options

- **A bearer that the Orchestrator derives, with its digest in the Harness's env.** Rejected. It authenticates one
  direction. The Harness's calls to the Orchestrator and the Effector's answers need a proof from the Custodian's side,
  and only the Orchestrator can derive one for a placement, so it would write that secret into a Secret. A Role that
  writes Secrets is what ADR-0001 removes from the Orchestrator. A bearer is also the same bytes on each call, so the
  wire would need TLS in any case to hide it.
- **Ed25519, one short-lived token per admission, scoped to one iid.** Rejected. `wait` reconnects indefinitely by
  design, and re-attach after a restart follows a ledgered admission of any age, so a short expiry breaks both unless
  each poll gets a new token. A key pair per placement has no expiry and needs no clock.
- **The Instance token's digest, as the echo used.** Rejected. It is one secret for every pod, and it sends the Instance
  token, the full-trust credential, into each Harness process.
- **A signature on each request and each answer**: the time, a nonce and the digest of the body, signed with the same
  keys, on a wire in clear. Rejected. The signer must hold the whole body before it sends the first byte, and a Handoff
  is a stream of up to 1 GiB through the Orchestrator
  ([ADR-0080](0080-a-nested-workspace-takes-a-handoff-at-its-cut.md)). It also left a prompt and a conversation in clear
  on the cluster's network and a Harness's stream with no proof, and its guard against a request sent again compared the
  clocks of two pods.
- **One key pair for the whole Instance.** Rejected. A connection that proves it to one Custodian would be good at each
  other one. A key per placement opens only that placement.
- **The operator reads a public key of a function's pod**, as it reads the keys of a Custodian. Rejected: the pod's
  policy would then admit the operator too, and a pod that lives for seconds would wait for one more dial and one more
  write of a status. The read is not authenticated (below), so it would also prove less than the value does.
- **The pod of a function dials the Orchestrator**, as a guest agent dials its Custodian. Rejected: the pod would need
  egress, and it would reach a port of the Orchestrator.
- **NetworkPolicy alone.** Rejected, for the reason ADR-0013 gives: a policy bounds where a pod may talk, and only a key
  bounds what it may do. A cluster whose CNI does not enforce policy gets nothing from it.

## Consequences

- **The stub Harness checks nothing.** It is a host-side test fixture that is reached by an explicit `endpoint`, and a
  run on the stub path names no placement, so its wire is plain HTTP with no key. This is the second documented
  divergence from the normative model ([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)).
  Conformance tests inject the check, and `auth.test.ts` in `@jr2/harness` pins the routing of the gate. A host with
  Harness keys, which each deployed Instance is, never takes the plain path. Its seam throws for a recorded name that is
  not a placement, so the Turn, the Effect or the attach that asks for that Harness fails. It also refuses a Turn that
  states its Turn Placement (`endpoint` or `sandbox`), because the host did not resolve that placement.
- **The `@kind` tier proves both controls.** A Harness ends the connection of a pod that its NetworkPolicy admits and
  that proves no key of the Orchestrator's. A Sandbox gets no answer from the port of its own Custodian's Harness that
  the Orchestrator calls, from another Custodian or from the Instance Custodian: the Fence drops each of those
  connections (ADR-0084). The second test asserts that no connection is made, because a refused handshake would mean
  that the key check stopped it and the network did not.
- **Exec is not affected.** `kubectl exec` enters a pod's containers through the kubelet, and no NetworkPolicy filters
  it. So `jr2 workspace forward`, a relay through `kubectl exec`, and `jr2 workspace shell`
  ([ADR-0005](0005-sandbox-pod-composition.md), [ADR-0009](0009-cli-and-instance-interface.md)) reach the Sandbox by
  exec through the kube API, and no Service routes to the User Container. The CLI and the Console reach the Orchestrator
  by a port-forward to its Service. If routable access to the User Container is added later (ADR-0005 leaves it open),
  it must add its own ingress rule.
- **The `@kind` history reads prove the key.** The steps derive the key pair from the instance Secret's signing key, as
  the CLI reads the Instance token: over the kube API, with RBAC as the gate. A human reads a conversation from the
  Orchestrator's record with `jr2 logs`, behind `read` (ADR-0023), and needs no key of a Harness.
- **Model keys are not in the Harness container.** `JR2_PROVIDER_API_KEY` and every other Held secret are in the
  Custodian's `proxy` container, and the Harness holds their Stand-ins
  ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). `jr2 up` refuses a known model key
  in `harness.env` or `sandbox.env`, or in an `envFrom` source of either.
- **Open gaps, recorded here and not fixed:**
  - **A held key can be spent.** Workspace code can use a key through the Custodian while its Sandbox lives, when its
    Workspace grants that key, and a SigV4 or ADC credential cannot be held at all (ADR-0059).
  - **The operator's read of a Custodian's public keys is not authenticated.** It dials the address in the status of the
    pod that it made. Who can answer at that address on the cluster's network can give keys of its own, and the
    Orchestrator then trusts them for that one placement.
  - **The value of a function's pod is in its object and in the pod's env.** Who can read one of the two, in the
    Instance's namespace or with a right on the whole cluster, and can also answer at the pod's address, can answer as
    that pod. Such a peer gets the tree of the Assembly and each input, forges the value of the function, and holds the
    place of the function: its program requests in that Sandbox, or the calls of that Query. The value has 256 random
    bits, and the Orchestrator reads a fixed length within a time bound and compares in constant time. The value of a
    ready pod exists for as long as the pod is ready. `kubectl describe pod`, the audit log of the API server and a
    backup of the cluster hold it too. For a Query, a false pod makes each request that the definitions of its `uses`
    accept, with their secrets.
- **The gate of a function's pod and the order of its first frames are written by hand,** because the TLS stack reports
  a connection also for another key and for no certificate, and a client can send at the end of the handshake. So the
  conformance suite and the `@kind` tier prove both rules for a pod of a function: a dialer with another key gets no
  value, a dialer with a resumed session and no key gets none, and a pod that gives no value gets no byte.
