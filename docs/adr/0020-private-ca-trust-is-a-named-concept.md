# Private-CA trust is a named concept, not volume plumbing

Running the jr-parity exercise against a real vLLM (2026-07-19) hit an endpoint that is HTTPS-only behind an ingress
whose cert chains to a private CA. The host trusts that CA; pods do not — so every jr2-owned egress point fails the same
way: the Harness's model calls, and `jr2 up`'s own provider preflight (which checks from a one-shot in-cluster pod, the
check pod, ADR-0019). The tempting fix was generic `volumes`/`volumeMounts` passthrough on `sandbox` — the CRD already
carries both, and `harness.env`/`envFrom` set the precedent of corev1 shapes in the config. But trusting a CA is not
pod-shaped config: it is an _intent_ ("this instance's egress must trust this CA") that jr2 alone can thread through
every place it owns an outbound TLS connection — including the check pod, which no instance-authored volume can ever
reach. A passthrough would also make the one-intent story a three-part incantation (hand-managed ConfigMap + mount +
`NODE_EXTRA_CA_CERTS` via `harness.env`), the runbook shape ADR-0019 exists to kill.

## Decision

- **`harness.caBundle` is the surface**: a path to a PEM bundle, **relative to the instance folder**, committed (CA
  certs are public data — never a Secret). One file may carry multiple certs; that is what a PEM bundle is.
- **Only `jr2 up` reads the file, host-side.** `jr2.config.ts` is evaluated in two worlds — by the CLI on the host and
  by the deployed orchestrator in-cluster — so the config carries a _path_, not file contents: the in-cluster evaluation
  checks presence and never touches the filesystem. `up` fails loudly on an unreadable path.
- **`up` materializes the `jr2-ca` ConfigMap.** It holds the roots and the `caBundle`: "roots" are the Mozilla roots of
  the Node that runs `jr2 up`. It is applied server-side, so client-side apply's annotation does not limit its size.
  Each container of a Custodian that opens TLS to the outside mounts it: `proxy` and the Effector verify their upstreams
  against it, and never against a CA of jr2's
  ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md),
  [ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)), so a corporate gateway whose
  certificate chains to the private CA is trusted. The Harness reaches its model through the `proxy` beside it, so the
  one check is `proxy`'s.
- **A Sandbox also trusts its own CA, in the system store of each container and in variables** (ADR-0059,
  [ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)). `proxy` ends the TLS of each Intercepted host
  with a leaf of the Sandbox's CA. The init container of a Sandbox writes two files beside the guest agent: `extra.crt`
  (`caBundle` + that CA), which `NODE_EXTRA_CA_CERTS` names; and `bundle.crt` (the roots + both). Each container mounts
  a bundle with `caBundle` and that CA on `/etc/ssl/certs`: the container of the Sandbox Image its image's own bundle
  with `extra.crt` after it, and each other container `bundle.crt`. `SSL_CERT_FILE` and the other variables of ADR-0059
  name that bundle. The User Container gets no variable of jr2's ([ADR-0005](0005-sandbox-pod-composition.md)). The
  Instance Custodian has no Sandbox and so no CA.
- **The provider preflight trusts the same bundle the same way** (the `proxy` of the check pod mounts `jr2-ca`, as each
  `proxy` does, ADR-0019). A preflight that fails where the Harness would succeed — or passes where it would fail — is a
  broken promise; sharing the mechanism keeps the two verdicts identical.

## Considered options

- **Generic `sandbox.volumes`/`volumeMounts` passthrough.** More powerful and precedent-consistent, but it cannot reach
  the check pod, splits one intent across three keys, and adds a forever-surface for a need that has appeared exactly
  once. Deferred until a second real need for arbitrary volumes shows up — the pod template takes them when it does.
- **`NODE_TLS_REJECT_UNAUTHORIZED=0` via `harness.env`.** Zero kit change, but it disables verification for _every_ TLS
  connection the Harness makes, and the preflight still fails — `up` would refuse to converge an instance whose pods
  would work. `harness.env` refuses the name, as it refuses each name of the role `trust` (ADR-0059).
- **Baking the CA into a Kit image.** Contradicts ADR-0018's stock published images — a per-instance CA means a
  per-instance image, the exact build ADR-0018 deleted.

## Consequences

- Rotating or adding a CA is a `ca.crt` edit + `jr2 up` + pod restart — the same ConfigMap-update path as Agent
  definition edits (ADR-0018).
- `NODE_EXTRA_CA_CERTS` _adds to_ Node's trust store, so public endpoints keep working. In the container of the Sandbox
  Image, `caBundle` reaches curl, git and Python too, through the system store, and a private CA that the Sandbox Image
  trusts on its own stays trusted. In the User Container, the Docker daemon's container and a Command pod, `bundle.crt`
  REPLACES the store, so a private CA that such an image trusts on its own, and `caBundle` does not name, stops being
  trusted there (ADR-0059).
- The Instance's cache mounts `jr2-ca` too, so a Repo behind a private CA clones
  ([ADR-0051](0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md)).
