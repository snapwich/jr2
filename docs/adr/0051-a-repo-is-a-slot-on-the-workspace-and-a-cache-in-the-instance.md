# A Repo is a slot on the `workspace()` and a cache in the Instance

ADR-0049 moved Agents and the Sandbox Image into the Machine and left one dependency outside it: the Repo, catalogued in
`jr2.config.ts` and named by string from a `workspace()`, with the name typed back through a `Register` interface
(ADR-0050). The grill of 2026-09-13 found two faults. A packaged Machine still could not say which repository it works
on, nor could a consumer bind one, except by the consumer's config holding the right NAME and the door threading it —
the same encapsulation gap ADR-0049 closed for Agents. And the catalog's shape was dictated by storage: one read-only
volume of `default/` checkouts, which on a multi-node cluster pins every Sandbox to the node holding it. The two are one
decision: **what a Machine says about a repository, and what the cluster does with that.**

## Decision

- **A Repo is a slot on the `workspace()`**, beside `image` and `user`, keyed by the Machine's own word for it:

  ```ts
  export const codeReview = workspace(body, {
    input,
    image: import.meta.resolve("./image"),
    repos: {
      target: open, // the consumer's — must be bound
      docs: { url: "https://github.com/acme/handbook.git", ref: "v3" }, // the package's own
    },
  });
  ```

  A slot is in one of three states, and the walk tells them apart without evaluating anything: **bound** (a url, or
  `{ url, ref? }`), **open** (the `open` sentinel — someone downstream binds it), or **per-run** (a mapper over the
  wrapper's door: `feature: ({ input }) => ({ url: input.feature.repo, ref: input.feature.baseRef })`). `ref` is the
  Binding's base: `default/` stays on it, and a new branch starts from it. A branch is attached, and a tag or a commit
  is detached. Absent, the base is the repository's own default branch. The body's handles are keyed by slot
  (`workspace.repos.target` is `/work/target`), and so are the in-pod paths (`/work/<slot>/<name>`): a slot key is
  collision-free by construction and the same in every Instance that consumes the package, so a prompt can name a path
  and be right everywhere.

- **The handles are the slot map — no slot is the `workdir`.** `workspace.repos` keeps the slots in declaration order,
  and jr2 reads nothing into that order. A handle is the slot's folder and not a Worktree: the Workspace only clones,
  and a Machine cuts each Worktree at `/work/<slot>/<name>`
  ([ADR-0075](0075-a-machine-cuts-a-worktree-and-the-workspace-only-clones.md)). Which checkout an Agent works in is a
  fact about that Agent's Turn, not about the Workspace: a body with a `backend` and a `frontend` slot frames one Agent
  with a Worktree of the first and another with a Worktree of the second, and either may read the other's tree. An
  Effect names its Worktree as a Turn does, in its input: a `command` and an `http` take no `slot`, and a `push` keeps
  its static `slot`, which says the Repo Slot whose credential it spends. A slot that is only read needs no Worktree: an
  Agent reads `/work/<slot>/default`. A body that names no slot may give the order a meaning of its own and document it
  (`task`: the first slot is the one the coder edits). The order is the kit's promise — a slot key starts with a letter,
  because JS reads an integer-like key first wherever it was written — and the meaning is the Machine's. Rejected: a
  `workdir` handle, the first declared slot's worktree — it made a singular "primary repo" a property of every
  Workspace, which is wrong for a body whose Agents work in different slots or in more than one, and it hid a rule in
  key order that the body never chose.

- **A Machine whose body names no slot declares the whole map Open: `repos: open`.** A body that enumerates whatever is
  attached — `@jr2/machines`'s `task` — knows nothing a slot name could say, and a `target: open` on it would claim "one
  repository" where the body claims nothing. So the map is the Open part, one level up from a slot: the composer names
  every slot with `customize`, in the order the Machine documents. The body's handles are typed `Workspaced<…, string>`,
  which is its statement that it names no slot; `workspace()` refuses a body that names one under an Open map, since the
  composer may never write that word. The walk reports an Open map as one Open part with no slot, and `jr2 up` refuses
  it by the same route, with `<slot>` left in the line for the composer to fill. Rejected: `customize` adding keys to a
  declared map — a slot a Machine never declared is a compile error on purpose (a typo cannot mint a clone), and a body
  that named `target` could say nothing about a `reference` it never knew of; the map-level Open says what the body
  actually knows. Rejected: a second Machine of the consumer's own, wrapping the exported body with more slots —
  composition is the right act for a different BODY, but the same body with more checkouts beside it is a binding, and
  `customize` is where bindings go.

- **A Workspace with no Repo Slot leaves `repos` out.** A Workspace is a Sandbox bound to one unit of work, and a
  repository is something it may attach, not what makes it one. Some work has no repository: fetch data, write a report,
  have a second Agent edit it, upload it. Its steps share `/work`, as the steps of one GitHub Actions job share that
  job's folder; two Workspaces are two jobs and share nothing. So `workspace(body, { input })` with no `repos` is a
  Workspace with no Repo Slot: the attach is skipped (there is nothing to clone, and the pod's `fsGroup` already makes
  `/work` the work group's), the body's handles are `{ repos: {} }`, typed `Workspaced<…, never>`, and a Turn that
  frames no `cwd` and a `command` both work in `/work`. `repos: {}` is refused with the pointer to leaving it out, so
  "none" has one spelling and an empty map never reads as one somebody forgot to fill. An Open map still asks
  `customize` for at least one slot: Open says the composer names the slots, and a body that enumerates its checkouts
  (`task`) has nothing to do with none. Three Effects need a slot and are refused there, by `jr2 up` and at invoke, for
  one reason: a `worktree()` cuts in a slot's clone, a `push` publishes a slot's branch, and a `command` with a `pin`,
  or with an Effect secret and a clone, runs against one commit of it (ADR-0067). A file-body `http` reads `/work` and
  stays, and so do a `command` with `files` and no `pin`, and one with secrets and `worktree: false`. `/work` is an
  `emptyDir`, so a Lost Sandbox takes everything with it — with a repository, pushed commits outlive the pod; here only
  what an Effect sent out does, and the body hears `workspace.lost` as any body does. Storage that outlives the pod, the
  job's "artifacts", is a decision of its own. Rejected: a placeholder repository bound to satisfy the rule — a clone
  nobody uses, a Worktree that means nothing, a `cwd` that each Turn must then state, and a cache entry to warm.
  Rejected: a new term for the repository-less Sandbox — the Glossary's Workspace never named a repository, so none was
  needed.

- **The consumer binds with `customize`**, in the same call as Agents and the image, nested through `actors` like every
  other part: `customize(codeReview, { repos: { target: "git@github.com:ourorg/app.git" } })`. Any of the three forms is
  accepted, so a consumer can also bind a mapper over the child's door. A slot the Machine does not declare is a compile
  error (a phantom on the wrapper type, read through `pool()`'s `worker` and `workspace()`'s `body` as the image is). A
  registered Machine with an open slot nobody bound is refused by `jr2 up`'s walk, before it builds anything, naming the
  Machine, the slot, and the `customize` line that fixes it. That is the one check that is converge-time and not
  compile-time: a `workflows/` export has no type to hang it on (ADR-0050).
- **The url is the identity.** There is no repo name. `jr2.config.ts` loses `repos`; `Register`, `RepoName`,
  `repoNames()`, and the `const` on `defineConfig` retire. ADR-0050's rule holds vacuously: the string a Machine writes
  is the thing, not a reference into someone else's file. Two spellings of one repository (`https://`, `git@…:`,
  `ssh://`, with or without `.git`) resolve to one identity — host plus path, scheme and user dropped — and therefore
  one cache. A door that offers a menu of repositories is the Instance's own `z.enum` of urls.
- **The cache key names one identity.** The key is the name of a Repo's folder in the cache: a slug of the identity's
  last segment, at most 16 characters, a dash, and the first 32 hex digits (128 bits) of the identity's sha256, at most
  49 characters in all. No one can find two identities with one key, and a per-run url is the Agent's text, so a shorter
  hash is a way into another Repo's cache: with 32 bits, a search found a url of an attacker's repository with the key
  of a private one in seconds. A Custodian states the Repo's url, the cache derives the identity and the key from it,
  and it takes no key from a caller.
- **The Instance keeps one bare cache of each Repo, in a pod of its own.** The cache is `jr2-repo-cache`: one pod with a
  volume, which `jr2 up` deploys only when a registered Machine composes a Sandbox. It runs jr2's code and git, with no
  privilege, and no Sandbox mounts it. Its NetworkPolicy admits the Custodians of its Instance and nothing else
  ([ADR-0084](0084-a-sandboxs-only-network-leads-to-the-custodian.md)), and each request carries the capability of its
  Custodian, which names the Repos that the Custodian may ask for (below). Its egress is open on the network, as a
  Custodian's is and for the same reason: a policy cannot decide by name, so the cache's own dial guard decides each
  address that its git reaches, and a remote whose DNS name has a private address stays reachable on each CNI. The
  cache's NetworkPolicy admits ingress alone, so that guard is the only control of its egress. It has the rules of the
  Custodian's guard, the refusal of the pod's own addresses included
  ([ADR-0059](0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md)), in a copy of its own, because the
  operator's Go module cannot import the Effector's package, and one table of cases tests the two. It refuses each pod
  and Service range of the cluster, which `jr2 up` writes into the cache's config (`clusterCidrs`), unless the config
  names the host exactly, and it refuses a config that names no such range. It clones a Repo the first time that a
  Sandbox needs it, fetches it on demand
  ([ADR-0053](0053-a-fetch-inside-the-sandbox-asks-the-cache-and-the-cache-asks-the-remote.md)), and consolidates its
  packs without deleting an object ([ADR-0004](0004-worktree-provisioning-model.md)): a clone can ask for an object of
  an old commit later (below). It works per Repo, four at once (a kit value), so one Repo's cold clone never holds
  another's fetch, and every cache speaks git protocol v2, so a fetch advertises only the refs it asks for.
- **A Custodian gives the cache a capability that the operator signed, and the cache serves only the Repos that it
  names.** The NetworkPolicy admits each Custodian of the Instance, so the policy alone would let a Custodian ask for
  the Repo of another Workspace. The capability holds each Custodian to the Repos of its own Workspace, also when its
  `proxy` or its Effector is not what jr2 wrote.
  - **The key.** One Ed25519 key for the cluster's operator, in the Secret `jr2-capability-key` of the operator's
    namespace: `private.pem` (PKCS #8) and `public` (the base64 of its 32 bytes). `jr2 up` makes it when it is absent
    and never replaces it, because a new key would refuse each capability of the live pairs. The operator's Deployment
    mounts `private.pem` read-only, with mode 0440 for the group of the image's user: the kubelet reads the Secret, and
    the operator keeps no right on Secrets (ADR-0001). `jr2 up` writes the public half and the Instance's namespace into
    the cache's config (`capabilityKey`, `namespace`), and at each converge it writes the public half into the ConfigMap
    `jr2-capability-key` of the operator's namespace (`public`). With `operator.manage: false`, `jr2 up` reads the
    public half from that ConfigMap alone, and it refuses, naming the ConfigMap, when the ConfigMap is absent or its
    `public` is not the base64 of 32 bytes: `jr2 up` then makes no request for a Secret of the operator's namespace,
    where the private key is. A read of the ConfigMap that the cluster refuses (Forbidden) is a refusal that says so and
    names the right that the cluster's admin grants (`list` on ConfigMaps of the operator's namespace), never an absent
    ConfigMap. Where `jr2 up` manages the key, the public half comes from `private.pem` alone, the key that the operator
    signs with: its first PEM block must be the PKCS #8 PEM of an Ed25519 private key, as the operator reads it.
    `jr2 up` never reads the Secret's `public`, and a Secret with no valid `private.pem` is a refusal that names the
    Secret.
  - **The capability.** When the operator composes a pair's config, it signs
    `{"v":1,"namespace":"<Instance namespace>","pair":"<pair name>","repos":[…]}`: the identities of the Workspace's
    bound and per-run Repos, sorted, each one time. The signature is Ed25519 over `jr2-cache-capability-v1\n` and the
    exact bytes of the payload, and the text is `base64url(payload).base64url(signature)`, with no padding. A Workspace
    with no Repo gets none. A capability has no expiry: the pair's ConfigMap is written one time, and the operator has
    no right to change a ConfigMap. The cache and the Custodian read at most 12 KiB of its text and 256 Repos, so the
    operator refuses a Workspace whose capability is larger, at compose. A Workspace with a Repo waits, with the
    Secret's name in its status, while the operator holds no key, so a pair is never written with no capability. It
    waits only until the pair's ConfigMap is written: after that, the operator reads neither the cache's Service nor the
    key again for the pair, so a short failure of either does not set a live pair to `Pending` or stop the copy of its
    `shutdownTime` to the Sandbox CR (ADR-0001).
  - **Who holds it.** The pair's ConfigMap, in `proxy`'s file and in the Effector's file (`cacheCapability`). The
    `harness` container mounts neither. `proxy` sets it in `Jr2-Capability` on each request that it sends to the cache,
    and a Sandbox's own `Jr2-…` headers never reach the cache (ADR-0053). The Effector sends it on its fetch from the
    cache and on its read of one LFS object there, to git through git's config env and never on a command line, and no
    request to the remote carries it
    ([ADR-0067](0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md)). The Effector's
    scrubber holds it, so a log line or an error text shows `[secret:cache-capability]` in its place
    ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)).
  - **The cache's checks, in this order, before any work.** It refuses a caller on its own pod's addresses and applies
    its rate limit for each caller. Then: the cache holds a key, the header is there and reads as a capability, the
    signature verifies with the config's key, `v` is 1, the namespace is the cache's own, and the request's Repo is one
    of `repos`. A failure is 403 with a reason that names the step, never the text. A cache whose config has no
    `capabilityKey` serves no request: it fails closed. The cache's own CLI (`probe`, `gc`, `status`), which `jr2 up`
    and a person run through `kubectl exec`, is no network caller and needs none.
- **A Sandbox clones over the network, and takes no blob above 1 MiB that it does not check out.** The attach is the
  Harness's step, through the guest agent: `git clone` of the Repo's own https url into `/work/<slot>/default`, which
  the Sandbox's `proxy` sends to the cache (ADR-0053). The clone filters blobs (`--filter=blob:limit=1m`): it holds the
  whole history of commits, trees and each blob up to 1 MiB, and of a larger blob only the versions that a checkout
  needs. Git fetches another large blob from the cache when a command first reads it. So `git log -p` and `git blame` of
  source files need no fetch, and a Repo with large files in its history does not fill `/work`. A slot can state
  `clone: "full"`. A Command pod clones in the same way, through the `proxy` of its Sandbox's Custodian, and always with
  the filter, because it checks out one commit
  ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)). Measured on one host
  (2026-12-05), with a bare repository of 331.5 MiB that holds 160 versions of a 2 MiB file and 2,000 source files: the
  filtered clone took 1.66 s and its `.git` held 0.6 MiB, and a `git blame` of a file with 160 versions took 0.03 s; a
  clone with no blob (`--filter=blob:none`) took 1.97 s and that `git blame` 22 s, because it fetched 160 times; a full
  clone took 12.89 s and held 320.7 MiB; and a `git clone --shared` from a local cache took 1.15 s.
- **No object names a Repo, and `jr2 up` probes the bound ones.** The cache learns of a Repo from the first fetch that a
  Custodian sends for it. So that a statically known repository is KNOWN before a run can ask, `jr2 up` tells the cache
  each bound identity of the registered Machines, after it applies the cache, and the cache probes each one
  (`git ls-remote`). `jr2 up` prints a wrong url or a credential that does not reach as a warning, right after the
  converge, not at the first run. Known is not warm: the clone happens the first time a Sandbox needs the repository.
  `jr2 up`, `jr2 status` and `jr2 gc` reach the cache through `kubectl exec` of the cache's own program, with the rights
  of the person who runs them: the cache has no Role, and the Orchestrator has no way to it. `jr2 status` with no run id
  prints each Repo that the cache knows, with its last fetch or git's own error. A Repo that does not fetch degrades
  that Repo and nothing else: the Orchestrator boots and serves without it.
- **Credentials are matched by prefix, and only the cache holds a clone credential.** `jr2.config.ts` holds
  `git.credentials`, a list of `{ match, token?, sshKey? }`: `match` is a prefix on the identity (`github.com/ourorg/`,
  or `*`); `token` names an entry of the `secrets` list (ADR-0068), whose `value` or `valueFrom` says where the token
  is; `sshKey` is `{ secretRef: { name } }`, a Secret of the user's that holds a deploy key; the url's scheme picks
  which field applies, and the longest match wins. An entry with no `token` clones an https url anonymously. For each
  entry the cache has a folder, `jr2-git-<hash of match>`, with the token alone, and for each ssh Secret a folder with
  `identity` and `known_hosts` alone. `jr2 up` gives the cache the list, names only, and for each Repo the cache
  resolves the entry itself and reads only that entry's folders. The Orchestrator, the operator and a Custodian hold no
  clone credential (ADR-0068). An ssh Secret uses Flux's key names (`identity`, `identity.pub`, `known_hosts`), so a
  Flux or Argo user reuses the Secret they have. With a token, the cache's helper answers for the urls under the Repo's
  own path alone (scheme, host and port, and the Repo's path with and without `.git`), and its clone, probe and fetch
  follow no redirect, so the token never reaches an origin outside the entry, nor another repository of the same origin.
  A repository that moved, and that its old url redirects to, is cloned by its new url. **The list is also the match.**
  A per-run url, a run input or a ticket field, is otherwise a way to spend the cluster's credential against any host:
  one that matches no entry is refused at attach, naming the list, and the operator and the cache each refuse it again
  ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md)). A
  static binding is code the Instance typechecked and deployed, so it is admitted without a match and cloned
  anonymously; a private one then fails at the cache with git's error. `jr2 init` scaffolds one wildcard entry,
  `{ match: "*", sshKey: { secretRef: { name: "jr2-git-ssh" } } }`, with a comment saying to narrow it before anything
  untrusted can start a run, how to add a token, and that it also pushes: a `push()` whose Repo Slot url it matches, a
  per-run url included, spends the same token or key. So the open match is in the user's file and commit, never implied.
- **A plain string names an entry of `secrets`, a Kubernetes Secret is always a reference, and jr2 copies neither.**
  This is one rule for all of `jr2.config.ts`. A token is one value, and the `secrets` list already says where a value
  comes from: `.env`, or a key of a Secret that the user, External Secrets or Sealed Secrets writes. A key is a set of
  files under fixed names, so it is a whole Secret, `{ secretRef: { name } }`, in the form that `harness.envFrom` has.
  When the config loads, a token that the list does not hold, a reference in a token's place and a plain string in a
  key's place are each refused with the line to write. jr2 writes a Secret of its own only for a token whose entry has a
  literal `value`, which has no other Secret (`jr2-git-<hash>` for a clone, in `jr2-git-push-<hash>` for a push;
  labelled, and deleted when no entry needs it). Each other credential is mounted from the user's Secret, and only the
  keys that jr2 reads: an unrelated key of that Secret is in no pod. So the credential is at rest in one object, and a
  rotation needs no `jr2 up`: the kubelet writes the new value into the running pod in about a minute, and the cache and
  the Effector read the file for each clone, fetch and push. The mounts of the user's Secrets are optional, so a Secret
  that is absent holds back no pod: the clone or the push that needs it fails with the reason, and works when the Secret
  exists.
- **A Repo's LFS objects live in its cache, and its token stays on its own path.** A Repo that stores files with Git LFS
  needs no declaration: the commit's `.gitattributes` says so. The cache keeps the LFS objects beside the bare
  repository, in its `lfs/objects`, and gets only the objects that a Sandbox asks for and that a commit of the cache
  names (ADR-0053), never the whole history. The LFS server is the one that `.lfsconfig` names at the Binding's base, or
  else the one that git-lfs derives from the url. The base comes from the Workspace's facts, through its Custodian, for
  the cache's LFS ask and for a push's upload (ADR-0067), and a base that a Sandbox sends is ignored: so an Agent cannot
  point the cache or the Effector at an LFS server of its choice. When two Repo Slots bind one Repo on two bases, the
  first slot's base names the server for the cache's ask, and a push reads `.lfsconfig` at the Binding's base of its own
  slot. Who can push to that base writes its `.lfsconfig`, so the cache accepts only an http(s) server, or an ssh server
  on the host of an ssh Repo's url: never a path of its own disk, and the Repo's ssh key never goes to another host. The
  cache gives the token only to an LFS server under the Repo's own path, such as the one that git-lfs derives
  (`<path>.git/info/lfs`). git-lfs asks for the credential of the Repo's git url for each LFS server on the same origin,
  whatever its path, so the helper's key alone cannot hold the token there: the cache runs git-lfs with no token for a
  server outside the Repo's path. A path with a `.` or `..` segment, an escaped `/` or a `\` is outside it: a server
  resolves such a path before it routes it. So an LFS server on another origin, or at another path of the same origin
  (`/<other>.git/info/lfs`), gets no token, also after a redirect: a public one works, and a private one fails, at the
  cache with git-lfs's error and at a push with the Effector's reason, which names this rule (ADR-0067). An href in the
  batch answer of the Repo's own LFS server, on the Repo's own origin, can get the token, as git-lfs gives it after a
  401: that server is the Repo's own forge. An href in the answer of any other LFS server gets no token, also on the
  Repo's own origin: that server chooses the path of each href. An href on any other origin, as GitHub's object store
  is, gets only the headers of the batch answer. The server cannot change what a file holds, because the cache checks
  each object against its oid. An evicted cache takes its LFS objects with it.
- **An entry may carry a push credential and a signing key** (ADR-0067), checked by shape when the config loads. Each
  `token` and each key here has the forms of the clone fields. `push?: { sshKey } | { token }`, the credential a
  `push()` to a Binding under the entry spends — absent, the clone credential pushes, and an entry with no credential
  admits a clone, never a push; a token goes Basic over https through a credential helper only, which answers for the
  Binding's own host alone (ADR-0068); the push follows no redirect, so the token never reaches an origin outside the
  entry. `sign?: { sshKey, name, email } | { gpgKey, name, email }`, the key a `push({ sign: true })` signs with and the
  committer it signs as — explicit, so an auth key is never reused as a signing key; an ssh key is the default format, a
  GPG key is a Secret with `private.asc` and no passphrase. `name` and `email` are required: the Effector re-creates the
  commits, and a forge verifies a signature only when the committer email belongs to the account that holds the key. The
  author line stays the Agent's. `committer?: { name, email }`, who an unsigned `push({ squash: true })` is committed
  by, at the Effector's clock (ADR-0067): a squash is a new commit, and without `sign` no signer names its committer;
  `jr2 up` refuses an unsigned squash whose entry has neither `sign` nor `committer`.
- **The operator places the push credential, by reference, when the url is known.** When a registered Machine pushes,
  each entry has one push folder, `jr2-git-push-<hash of match>`, never one per Workspace: `password` for a token;
  `identity` and `known_hosts` for an ssh key; the signing key as `sign.identity` or `sign.private.asc`; and
  `entry.json`, what the entry is (its match, what it pushes with, the committer it signs as). `jr2 up` writes
  `entry.json` and a literal token into the Secret of that name, and the converged facts name the Secret and the key of
  each other file, never a value. An entry with no `push` field pushes with its clone credentials, each over its own
  scheme. `jr2 up` prints what each entry pushes and signs with, and warns about a key that no Secret holds yet. When
  the operator composes a Workspace's Custodian, it matches each pushed slot's url, static, per-run or
  `customize()`-bound, one path, against the list (longest prefix, the attach match), and mounts the matched entry's
  folder into the Effector of that Custodian alone. It names each Secret and reads no value (ADR-0001). For each push,
  the Effector copies the credentials of the entry into the scratch folder of that push, and the scrubber of that push
  holds the values of those copies: so a push spends one value from its start to its end, and no output of it holds a
  value that the scrubber does not know. The Effector holds only the entries mounted there, matches a push's url as the
  operator does, longest match first, and refuses a url outside the entry. No Sandbox and no Command pod holds a push
  credential ([ADR-0068](0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md)).
- **A push is refused with a fix that works, at `jr2 up` for a static Binding and at provision for any url.** One rule
  (`pushRefusal`), and the fix each refusal names is one the same rule then accepts: a url no entry matches (the entry
  to add, its `match` the url's host and directories, so always a prefix of the url); a local path (git's local
  transport runs that repository's config and hooks) or `git://`; an `http://` url — a push credential goes over https
  or ssh only: a token over http is the token in the clear, and no ssh key is spent over http — told the url its entry
  can push to (https for a token, ssh for an ssh key) or, when no entry or no credential is there, the https url and the
  token to add; an entry that holds no credential the url's scheme can spend (a token over https, an ssh key over ssh):
  the clone field to add when it holds a clone credential and no `push` field, since a `push` field would replace that
  credential, the `push` field when it holds none, and the other scheme's url when its `push` field already names the
  other credential, since a `push` field names one; and `sign: true` on an entry with no `sign` field (the field to
  add). `jr2 up` reads a static Binding's entry as written, then refuses an https Binding whose entry's token variable
  is unset. A key's Secret, or a signing key's, that is absent at `jr2 up` is a warning, not a refusal: it may be
  written after (ADR-0047's prompt, a human); the entry's Secret is written without that key, and the Effector of the
  Workspace's Custodian refuses the push that needs it at the start of the push, until `jr2 up` runs again. The
  provision refuses a per-run url that matches no entry, before anything is written. The Effector reads the same entry
  as `jr2 up` placed it, so at the start of a push it refuses a per-run url that the entry cannot serve: an entry with
  no push credential, a url that is not under the entry, a signed push on an entry with no `sign` field. Accepted costs:
  `jr2 up`'s report is exact for a static Binding and says "the entry its url matches" for a per-run slot; a wildcard
  entry gives a per-run push the catch-all credential, the list's existing choice.
- **Freshness degrades, absence does not.** A fetch that fails on a warm cache lets the attach proceed on the objects it
  has, announced as stale with git's own error. A stale attach is stale until the next fetch anyone inside the Sandbox
  runs: the clone's `origin` asks the cache, and the cache asks the remote (ADR-0053). No container that an Agent
  executes in holds a credential (ADR-0005), and the same failure lets that fetch fall through to the cache's objects
  with a warning. A clone that fails on a cold cache fails that provision pointedly, naming the repository and git's
  error.
- **Eviction is reachability plus age.** The cache records when a Sandbox last asked it for each Repo. An attach and a
  later fetch are the same request to the cache, so each of them counts. `jr2 gc` tells the cache to remove a Repo that
  no Machine of a held Assembly binds (the current one's, and every one a live run holds,
  [ADR-0069](0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md)) and that no Sandbox has
  asked for within its TTL.

## Considered options

- **`token` as the name of an env var.** Rejected: the value then comes only from the env of the computer that runs
  `jr2 up`, so a token that Vault or another store holds must also be on that computer.
- **A `secretKeyRef` in the credentials entry itself.** Rejected: an entry of `secrets` already holds the two sources of
  a value, and one token is often a git token and an Effect secret or a Held secret too. Two places to state one value
  can disagree.
- **A plain string for the Secret of an ssh key**, beside a plain string for a token. Rejected: the same form then names
  two different things, and a wrong one is a Secret that never exists, not a refusal.
- **Copy each key of the user's Secret into the entry's push Secret at `jr2 up`.** Rejected: the key is then at rest two
  times, and a rotated one reaches no push until the next `jr2 up`.

- **The NetworkPolicy alone as the gate, with no token.** Rejected: the policy admits each Custodian of the Instance, so
  each Custodian could fetch each Repo of the Instance, the per-run Repo of another run included.
- **One token for the Instance, which each Custodian sends to the cache.** Rejected: it is one secret in every
  Custodian, the same bytes for each, so it holds no Custodian to its own Repos, and a `proxy` holds only the Held
  secrets of its own Workspace (ADR-0005). The capability is a value of one pair, which the operator makes with no
  Secret of its own for each pair.
- **A bundle that the cache keeps ready, for a clone to start from** (git's `bundle-uri`). Rejected: measured on a
  repository of 331.5 MiB, a clone with `--filter=blob:limit=1m` and no bundle took 1.66 s, and a clone with no blobs
  that started from a bundle took 1.97 s. The bundle's url would also need a path of jr2's own on the Repo's host, for
  `proxy` to send to the cache. The cache's repack writes a bitmap ([ADR-0004](0004-worktree-provisioning-model.md)),
  which is what makes its pack cheap to serve.

- **Image volumes** (each repository generation packed as an OCI artifact, mounted by kubelet): gives per-node cache,
  scheduling, and GC for free, and immutability makes the gc invariant structural. Rejected: a refresh is a new layer
  per fetch, so packs accumulate until a repack, and a repack is a full re-upload and a full re-pull on every node — the
  re-clone cost a mutable bare repo never pays. Immutability bought only what gc pinning already buys.
- **A per-repo PersistentVolume.** Rejected: an RWO volume still binds to one node at a time; it changes nothing about
  pinning, only the number of volumes.
- **Keep the shared PVC, require RWX storage for multi-node.** Rejected: scales the storage, not the fetch, and makes
  the kit's first cluster requirement a storage class most small clusters lack.
- **A Flux-style `GitRepository` serving an artifact over HTTP.** Rejected: an artifact is the tree of one revision. It
  has no history, and a fetch inside the Sandbox has nothing to ask.
- **A bare cache on each Sandbox node, mounted read-only into each Sandbox**, from which the attach ran
  `git clone --shared`. A clone copied no object. Rejected: it needs a DaemonSet of jr2's with a folder of each node, a
  `Repo` kind and a readiness gate that the cache agent sets on each pod, with an admission policy to limit that right.
  A Sandbox then mounts a folder of its node: a privileged container in a Kata guest can remount a read-only hostPath
  read-write, so the source needed a read-only bind that a privileged init container made, and a guest read the cache
  over virtio-fs, where a rename on the node made a fetch fail. A container that Docker starts needed the cache at the
  same path. One cache that Sandboxes reach through their Custodians needs none of this; a clone then copies its
  objects, which the filter keeps small.
- **Urls from a per-run function of the `workspace()`, not the slot** (the shape before this decision, with a url in
  place of a name). Rejected: the walk cannot see inside a function, so a bound repository would be invisible to
  `jr2 up` and to prewarm, and `customize` would have nothing to bind.

## Consequences

- **A capability stays good for its Repos after its Workspace ends.** It has no expiry, and the key is not replaced. A
  Custodian that the cache's policy admits can spend a capability that it holds, also one of an ended pair, for the
  Repos that it names, and for no other.
- **A capability is a bearer value in clear text on the pod network.** It rides beside the git data that it guards, on
  the same plain HTTP, so who reads that wire reads the data too. It is the kind of bearer that
  [ADR-0058](0058-a-harness-answers-the-orchestrator-alone.md) rejects for the wires of the Orchestrator, where a proof
  is needed in both directions and the Orchestrator would write a Secret: here the cache needs no proof of its answer,
  the operator signs the value with no Secret for each pair, and the value only narrows what the policy admits.
- **`operator.manage: false` needs the Secret, the ConfigMap and jr2's record of the nodes.** Who runs the operator
  makes both in the operator's namespace, each named `jr2-capability-key`: the Secret with `private.pem` for the
  operator, and the ConfigMap with `public` for `jr2 up`, before `jr2 up` converges an Instance whose Machines compose a
  Sandbox. Nothing checks that the two agree: with a ConfigMap of another key, the cache refuses each capability. The
  cluster's admin also runs `jr2 cluster init` first, which applies the admission policy that holds the operator's
  writes ([ADR-0001](0001-agent-sandbox-runs-a-sandboxs-pod-the-operator-composes-it-and-the-orchestrator-only-asks.md))
  and the one of Docker access
  ([ADR-0085](0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md)), and runs each Trial
  and writes the Proofs on the nodes
  ([ADR-0089](0089-jr2-states-what-a-sandbox-requires-of-its-cluster-and-proves-it.md)). The admin runs
  `jr2 cluster prove` again after a change of the nodes. Then `jr2 up` makes no pod and writes no object in the
  operator's namespace: there it reads only the ConfigMaps `jr2-capability-key`, `jr2-kata-nodes` and the cluster's
  record, so its user needs `list` on ConfigMaps there, and no right to make a pod there, which could mount its Secrets.
  It writes no Proof and runs no Trial for one: it reads the Proofs of the nodes, and when no node has the Proofs that a
  Workspace needs, it refuses and names `jr2 cluster prove`. In the Instance's namespace it runs what gates its own
  converge there, the Fence's Trial and the server-side dry runs (ADR-0089). The image sweep after each converge lists
  the pods of all namespaces, the operator's among them ([ADR-0039](0039-image-garbage-collects-by-reachability.md));
  when the cluster refuses that read, the sweep is skipped with a warning, and the converge stands.
- The operator has no git: there is no `Repo` kind and no cache agent. A Sandbox pod carries no git semantics and mounts
  no Repo; the clone is the attach's step after the Sandbox is Ready, and a Worktree is a Machine's cut (ADR-0004).
- `workspace()`'s `repos` names at least one slot, or is `open` whole — in which case the `customize` that names the map
  is held to the same rule — or is left out, for a Workspace with no Repo Slot; a Machine that composes no Sandbox has
  no repos to customize, and the data-plane switch ("does this Instance need Sandboxes") is "a registered Machine
  composes a Sandbox", read off the walk, not "config has repos". That switch decides what `jr2 up` DEPLOYS for
  Sandboxes, the cache and the Sandbox Images; a deployed Orchestrator wires its kube client whatever its current
  Assembly composes, because a publish can bring the first `workspace()` without a roll
  ([ADR-0069](0069-the-orchestrator-is-a-kit-image-and-an-instance-publishes-its-assembly.md)).
- A slot has no read-only mode, and needs none: a slot in which a Machine cuts nothing holds only `default/`, on the
  Binding's base.
- The Console's start form loses the catalog dropdown: a per-run repository is a url field unless the Machine's door
  enumerates its own.
- The pod-local layout is `/work/<slot>/{default,<name>}`, and a Sandbox has no mount of a Repo.
- ADR-0047's deploy-key prompt reads ssh urls off the walk. A per-run ssh url first seen at attach was never prompted
  for; its first attach fails with the key hint, as any unregistered key does.
- A `customize` of a per-run slot with a static url is legal and makes it bound; a Machine that wants a slot to stay the
  run's declares it per-run and the consumer leaves it alone. Which slots a consumer may fix is the package author's
  call, expressed by the slot's state.
