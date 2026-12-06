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
Orchestrator can give a Custodian no shared key, and each side proves itself with a key pair: a call carries a signature
that the other side can verify and cannot make.

## Decision

- **One key pair per placement, on the Orchestrator's side.** `placementKey(key, placement)` is the Ed25519 key pair
  whose seed is `HMAC(signing key, "placement:" + placement)`. `placement` is the name of the Sandbox's Workspace
  object, or `instance` for the Instance Custodian; no Workspace object has the name `instance`. The Orchestrator signs
  with it each request that it sends to that placement's Harness and Effector. It writes the public key into the
  Workspace object, and the operator gives it to the two containers in their env (ADR-0001); `jr2 up` gives it to the
  Instance Custodian. A public key is no secret, so it is in no Secret.
- **The key is derived, not stored.** The Orchestrator holds no state for a pod. A restarted Orchestrator derives the
  same key pair that a live Custodian already verifies against, so re-attach
  ([ADR-0012](0012-workspace-wrapper-machine.md)) survives with no change. The signing key never leaves the
  Orchestrator's Secret, and a request that is signed for one placement is refused by every other.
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
- **Signed requests and signed answers between the Orchestrator and a Custodian, and no bearer.** Each wire uses the
  envelope of [ADR-0068](0068-an-effector-holds-an-effects-secrets-and-signs-its-wire.md): the time, a nonce and the
  digest of the body are signed with the method and the path, and the signature is the caller's Ed25519 signature.
  - The Orchestrator signs each call on the Harness wire: admit, each long-poll, abort, echo and attach.
  - The Orchestrator signs each request to an Effector, and the Effector signs each answer (ADR-0068).
  - The Harness signs each call that it makes to the Orchestrator for an Agent: it reads the Menu, delivers a pick,
    marks a notice heard and sends the entries of a conversation
    ([ADR-0013](0013-the-agent-reaches-its-machine-through-a-container-it-cannot-read.md)). Only the Harness of a
    placement can speak for the picks of the Turns that are placed there.
- **The guest agent answers its own Custodian alone, over TLS.** The operator writes the public keys of the Custodian's
  Harness and Effector into the Sandbox's template (ADR-0001). Each connection between a Custodian and its guest agent
  is TLS in which the Custodian's side proves one of those two keys, and the guest agent refuses each other peer. The
  envelope is not used here: it signs one body, and this wire carries streams with no end that is known at the start
  (the output of a program, a file, a git bundle). TLS authenticates each byte of them and hides them on the cluster's
  network. The guest agent serves the Effector's key only the calls that a push and a file body need, and the Harness's
  key each call. A Sandbox has no key that jr2 trusts: all that it answers is data.
- **Every route is gated, and the gate runs first.** Admit, stream, history, abort, echo and attach answer 401 without a
  good signature. A 401 comes before a 404, so a refused caller does not learn which conversations exist. A refused
  admission creates no conversation. The Harness requires the Orchestrator's public key at boot and fails loudly without
  it.
- **The echo uses the same signature.** The Instance token enters no pod, which is what
  [ADR-0032](0032-the-console-unlocks-with-a-callers-credential.md) and
  [Secrets and trust](../site/concepts/secrets-and-trust.md) say.
- **A refused stream is a fault, not a reconnect.** The key is derived, so a Harness that refuses it once refuses it on
  every retry. `wait` settles a 401 or 403 as a `SettlementFault` and does not park the Turn forever.
- **A dial toward a Custodian's Harness or Effector comes from the Orchestrator alone.** The NetworkPolicy of each
  Custodian admits this Instance's Orchestrator pods to those two ports, the operator to the port where it reads the
  public keys, and the Custodian's own Sandbox to the ports of `proxy` and to the two ports where its guest agent
  connects ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). The signature check is the second
  control.
- **Starting a run needs a Caller with `start`.** `POST /workflows/:name/runs` is in the guarded band, where a Caller's
  `start` scope opens it ([ADR-0078](0078-a-caller-comes-from-one-authenticator-seam-and-acts-within-its-scopes.md)). A
  Harness's key is no Caller: its scope is its own agent surface.

## Considered options

- **A bearer that the Orchestrator derives, with its digest in the Harness's env.** Rejected. It authenticates one
  direction. The Harness's calls to the Orchestrator and the Effector's signed answers need a secret on the Custodian's
  side, and only the Orchestrator can derive one for a placement, so it would write that secret into a Secret. A Role
  that writes Secrets is what ADR-0001 removes from the Orchestrator. A bearer is also the same bytes on each call on
  the cluster's network, where a signature over a nonce is good once.
- **Ed25519, one short-lived token per admission, scoped to one iid.** Rejected. `wait` reconnects indefinitely by
  design, and re-attach after a restart follows a ledgered admission of any age, so a short expiry breaks both unless
  each poll gets a new token. A key pair per placement has no expiry and needs no clock but the envelope's.
- **The Instance token's digest, as the echo used.** Rejected. It is one secret for every pod, and it sends the Instance
  token, the full-trust credential, into each Harness process.
- **One key pair for the whole Instance.** Rejected. A request that is signed for one Custodian would be good at each
  other one. A key per placement opens only that placement.
- **NetworkPolicy alone.** Rejected, for the reason ADR-0013 gives: a policy bounds where a pod may talk, and only a key
  bounds what it may do. A cluster whose CNI does not enforce policy gets nothing from it.

## Consequences

- **The stub Harness checks nothing.** It is a host-side test fixture that is reached by an explicit `endpoint`, and a
  run on the stub path names no placement, so it sends no signature. This is the second documented divergence from the
  normative model ([ADR-0027](0027-the-harness-is-jr2s-own-server-flue-retires-the-wire-stays.md)). Conformance tests
  inject the check, and `auth.test.ts` in `@jr2/harness` pins the routing of the gate.
- **The `@kind` tier proves both controls.** A Harness refuses an unsigned admission from a pod that its NetworkPolicy
  admits. A Sandbox gets no answer from the port of its own Custodian's Harness that the Orchestrator calls, from
  another Custodian or from the Instance Custodian: the Fence drops each of those connections (ADR-0084). The second
  test asserts that no answer comes, because a 401 would mean that the signature stopped it and the network did not.
- **Exec is not affected.** `kubectl exec` enters a pod's containers through the kubelet, and no NetworkPolicy filters
  it. So `jr2 workspace forward`, a relay through `kubectl exec`, and `jr2 workspace shell`
  ([ADR-0005](0005-sandbox-pod-composition.md), [ADR-0009](0009-cli-and-instance-interface.md)) reach the Sandbox by
  exec through the kube API, and no Service routes to the User Container. The CLI and the Console reach the Orchestrator
  by a port-forward to its Service. If routable access to the User Container is added later (ADR-0005 leaves it open),
  it must add its own ingress rule.
- **The `@kind` history reads present the signature.** The steps derive the key pair from the instance Secret's signing
  key, as the CLI reads the Instance token: over the kube API, with RBAC as the gate. A human reads a conversation from
  the Orchestrator's record with `jr2 logs`, behind `read` (ADR-0023), and needs no key of a Harness.
- **Model keys are not in the Harness container.** `JR2_PROVIDER_API_KEY` and every other Held secret are in the
  Custodian's `proxy` container, and the Harness holds their Stand-ins
  ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)). `jr2 up` refuses a known model key
  in `harness.env` or in an `envFrom` Secret.
- **Open gaps, recorded here and not fixed:**
  - **A held key can be spent.** Workspace code can use a key through the Custodian while its Sandbox lives, when its
    Workspace grants that key, and a SigV4 or ADC credential cannot be held at all (ADR-0059).
  - **The operator's read of a Custodian's public keys is not authenticated.** It dials the address in the status of the
    pod that it made. Who can answer at that address on the cluster's network can give keys of its own, and the
    Orchestrator then trusts them for that one placement.
  - **The wire between the Orchestrator and a Custodian is signed, not hidden.** A prompt, a conversation and an
    Effect's request cross the cluster's network in clear. No secret is in them: a Held secret and an Effect secret
    never leave their container.
  - **A Harness does not sign its answers.** The Orchestrator's request is signed, and the stream that answers it is
    not. Who can answer at a Custodian's address can end or fail a Turn's wait. It cannot deliver a pick, which only a
    signed call of the Harness does, and it cannot answer for an Effector, whose answers are signed.
