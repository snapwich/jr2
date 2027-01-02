---
title: Give the cluster git credentials
description: Give the cluster a token or an ssh key to clone and push your Repos, and choose which Repos a run can name.
---

Give the cluster the credentials that it uses to clone and push your [Repos](../reference/glossary.md#repo).

The same list also sets which Repos a run can name. The credentials are the entries of
[`git.credentials`](../reference/config.md#git-credentials) in `jr2.config.ts`. It is not a list of Repos: a
[Machine](../reference/glossary.md#machine) names its Repos in the [Repo Slots](../reference/glossary.md#repo-slot) of
its [`workspace()`](../reference/authoring-surface/workspace.md). This example has three entries:

<<< @/examples/guides/give-the-cluster-git-credentials/jr2.config.ts

Write your GitHub user name in place of `<you>`.

## How an entry matches a Repo

`jr2 up` and the [Orchestrator](../reference/glossary.md#orchestrator) find the entry for a Repo from its identity. The
identity is the host and the path of the url, with no scheme, no user and no `.git`. For example,
`https://github.com/<you>/app.git` and `git@github.com:<you>/app.git` have the same identity, `github.com/<you>/app`.

- `match` is a prefix of the identity, such as `github.com/<you>/`, or `*` for each Repo.
- When two or more entries match, the longest `match` wins. When two have the same length, the first entry wins.
- The scheme of the url selects the credential. An `https://` url uses `token`. An ssh url uses `sshKey`.
- `token` is the name of an entry of [`secrets`](../reference/config.md#secrets). That entry gives the value.
- `sshKey` is a Kubernetes Secret, written as `{ secretRef: { name: "<secret>" } }`.
- An entry with no `token` and no `sshKey` lets its Repos through the match. The cluster clones them with no credential.
  If the entry also has no `push` field, the cluster never pushes to them.

`jr2 init` writes one entry, `{ match: "*", sshKey: { secretRef: { name: "jr2-git-ssh" } } }`. It matches each Repo. It
has no `token`, so the cluster clones an `https://` url with no credential until you add one.

## Use a token over https

Make a token at your git host. On GitHub, make a fine-grained personal access token for the repositories that the
cluster uses. Give it "Contents: Read-only" to clone, or "Contents: Read and write" to clone and push.

The `secrets` entry tells jr2 where the value of the token is. Use `value` for a token in `.env`, and `valueFrom` for a
token in a Secret of the cluster.

### A token in .env

The example at the top of this page reads the token from `.env`. Put the token there, under the name that `value` reads:

```sh
GITHUB_TOKEN=<token>
```

Run `jr2 up`:

```sh
jr2 up
```

When a registered Machine has a [Workspace](../reference/glossary.md#workspace), `jr2 up` writes the token into a Secret
of jr2's own, and tells where the token goes:

```text
…
secret GITHUB_TOKEN: a git token of git.credentials "github.com/<you>/"
…
```

The Repo cache reads the token to clone. The [Effector](../reference/glossary.md#effector) of a Workspace that pushes
reads it to push. The [Agent](../reference/glossary.md#agent) never sees the token. The token goes to the git host with
the user name `x-access-token`.

When you change the token in `.env`, run `jr2 up` again. When the variable is not set, `jr2 up` stops and names it. See
[Rules](#rules).

### A token in Vault, or in a Secret of the cluster

A Secret in the namespace of the [Instance](../reference/glossary.md#instance) can hold the token. Then you need no
token in `.env`. Any tool can write the Secret: External Secrets from Vault or a different store, Sealed Secrets, or
`kubectl`. Name the Secret and its key in `valueFrom`:

<<< @/examples/guides/give-the-cluster-git-credentials/secret-of-the-cluster/jr2.config.ts

For a token in Vault, this `ExternalSecret` makes the Secret `github`. It needs
[External Secrets](https://external-secrets.io/latest/) in the cluster, and a `ClusterSecretStore`, here with the name
`vault`:

<<< @/examples/guides/give-the-cluster-git-credentials/external-secret.yaml

Write the path of the secret in Vault in place of `<path>`. Save the file as `manifests/github.yaml` in the Instance
folder. `jr2 up` applies it, and waits up to 60 seconds for the Secret. See
[Your own objects](../concepts/converge.md#your-own-objects). When the store reads Vault with a ServiceAccount of the
Instance's namespace, put that ServiceAccount in `manifests/` too.

jr2 does not copy this Secret. The Repo cache and the Effector mount its one key. Thus a new token in Vault needs no
`jr2 up`: External Secrets writes it into the Secret, and the kubelet then updates the mount in about one minute. The
next clone, fetch or push uses the new token. A Workspace that runs uses it too.

## Use an ssh deploy key

An ssh url uses the key in the Kubernetes Secret that `sshKey` names. The Secret holds the key under the key names that
Flux uses: `identity` (the private key), and, optionally, `identity.pub` and `known_hosts`. jr2 mounts `identity` and
`known_hosts` from your Secret and copies neither. External Secrets or a different tool can write this Secret too, and a
new key needs no `jr2 up`.

### Let jr2 up make the key

A Machine can bind a Repo Slot to an ssh url. When the Secret of its entry does not exist, `jr2 up` asks where the key
comes from:

```text
git@github.com:<you>/app.git bind over ssh and the "github-deploy-key" Secret their git.credentials entry names does not exist.
  whichever key you pick lands in a Secret in namespace "my-instance" — readable by anyone with
  Secret read there, and at rest in etcd. A deploy key leaks read access to the repos you
  register it on; a personal key leaks everything it can reach.
where should the git ssh key come from?
❯ generate a fresh in-cluster deploy keypair (recommended — one registration per repo)
  use /home/<user>/.ssh/id_rsa
  use another local key (type a path)
  paste a private key (input hidden)
  (↑/↓ move · enter selects · esc cancels)
```

The list shows each private key in `~/.ssh`, so your list can be different. Select one of these choices:

- **Generate.** `jr2 up` makes a new ed25519 key pair in the Secret. This is the recommended choice. `jr2 up --yes`
  always selects it.
- **Use a local key.** `jr2 up` copies a key from your computer into the Secret.
- **Paste a private key.** `jr2 up` reads the key from the terminal and does not show it.

A deploy key that leaks gives read access only to the repositories that you register it on. A personal key that leaks
gives access to all that it can reach. Thus use a deploy key.

When you select "generate", `jr2 up` shows the public key and waits:

```text
generated deploy key SHA256:XAnv3ZzGp0QQdNIjU1ApGHz+CJlQFS2YjrJLva/UCIc — register this PUBLIC key (read access):
  ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ7uIWWyIzZEAn5Als+iS3LcgsiJjuauc/5vcn2+uGX2 jr2-git-ssh
register this public key with your git host, then press enter to continue:
```

Each run of "generate" makes a new key, so your key and its fingerprint are different.

Add the public key to the repository as a deploy key. Then push Enter. At the end, `jr2 up` shows the key again:

```text
…
converged — `jr2 run <workflow>` when ready
git ssh: a deploy key was generated into "github-deploy-key" this converge and nothing has registered it yet:
  ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ7uIWWyIzZEAn5Als+iS3LcgsiJjuauc/5vcn2+uGX2 jr2-git-ssh
  until it is registered, git@github.com:<you>/app.git will not sync (the Orchestrator serves anyway)
  the Repo cache tries again at its next fetch — `jr2 status` prints each Repo's last fetch or git's error
```

`jr2 up` asks once for each Secret that does not exist. When the Secret exists, it does not ask again.

### Make the Secret yourself

Make the Secret yourself in these cases:

- A run gives the ssh url in its input. `jr2 up` does not see that url, so it does not ask.
- A script runs `jr2 up`, and you want a key other than a new one.
- A tool such as External Secrets writes the key. Then put the object of that tool in the folder `manifests/` of the
  Instance, and skip the commands below.

First, get the host keys of your git host into a `known_hosts` file. Write the host, such as `github.com`, in place of
`<host>`:

```sh
ssh-keyscan <host> > known_hosts
ssh-keygen -lf known_hosts
```

`ssh-keygen -lf` shows the fingerprints. Compare them with the fingerprints that your git host publishes. Do not use the
file if they are different.

Then make the Secret. Write the namespace of the [Instance](../reference/glossary.md#instance), the name that `sshKey`
gives, and the path to the private key:

```sh
kubectl -n <namespace> create secret generic <name> --from-file=identity=<private key> --from-file=known_hosts=known_hosts
```

With `known_hosts`, the Repo cache accepts only the host keys in that file. With no `known_hosts`, it accepts the host
key on the first connection, and keeps it on its volume, also after a restart.

## Narrow the match

The list is also a match. A url that a Machine binds is code that your Instance typechecked. It needs no entry, and with
no entry it clones with no credential. A url that comes from the run input is different: a run could name any host. So
the url of a per-run Repo Slot must match an entry, or the [Sandbox](../reference/glossary.md#sandbox) refuses it.

The `*` entry of `jr2 init` lets each url through. Narrow it to your hosts before a person or a system that you do not
trust can start a run. The example on this page lets a run name only the repositories under `github.com/<you>/`,
`gitlab.example.com/team/` and `github.com/snapwich/`.

## Push with the same credentials

A [`push`](../reference/authoring-surface/push.md) [Effect](../reference/glossary.md#effect) uses the entry that its url
matches. By default, the clone credential of the entry pushes too. To push with a different credential, give the entry a
`push` field. The guide [Push and sign a branch](push-and-sign-a-branch.md) gives the push, the signing key and their
rules.

`jr2 up` tells you to give the key that it makes read access, and its Secret has no `known_hosts`. A push over ssh needs
write access and `known_hosts`. Thus, to push over ssh, make the Secret yourself.

## Large files

A Repo that keeps its large files with Git LFS needs no other entry. The Repo cache gets the large files with the clone
credential, and a `push` uploads them with the push credential. The `.lfsconfig` at the base of the
[Binding](../reference/glossary.md#binding) names the LFS server.

The token goes only to the URLs under the path of the Repo url: its scheme, its host, its port, and its path with or
without `.git`. An LFS server on a different origin, or at the path of a different repository on the same host, gets no
token. A public server works, and a private server fails. An ssh key goes only to the host of the Repo url.
[Architecture](../concepts/architecture.md#large-files-in-the-repo-cache) gives the full rule.

An ssh LFS server can speak the pure SSH protocol of Git LFS (`git-lfs-transfer`), or give the url of an http(s) LFS
server through `git-lfs-authenticate`. The Repo cache and a `push` try `git-lfs-transfer` first, as git-lfs does by
default. When the server does not speak it, they use `git-lfs-authenticate`.

## Rules

`jr2 up` prints each refusal after `error: `.

- The Sandbox refuses a per-run url that matches no entry, when it attaches the Repo. The run then faults:
  `Sandbox "<name>" refuses the per-run repo <url> for slot "<slot>": no git.credentials entry matches "<identity>" (entries: <entries>). A per-run url can spend the cluster's credential against any host, so jr2.config.ts must admit it by prefix (ADR-0051).`
- The host of a Repo is a DNS name, never an address. A Sandbox reaches a Repo by its name only. `jr2 up` and
  `jr2 check` refuse a url that a Machine binds when its host is an address, before `jr2 up` builds or applies anything.
  `<host>` is the host of `<url>`, with no port:
  `refusing: workflow "<workflow>": Repo Slot "<slot>" binds "<url>", and its host <host> is an address. A Sandbox reaches a Repo by a DNS name only: the Custodian's resolver answers that name, and the Custodian serves it with a certificate for that name. Bind a url whose host is a DNS name (ADR-0053, ADR-0084)`.
  For a host that is not labels of letters, digits and `-`, such as a name with `_`, the text says
  `is not a DNS name that the Custodian can serve: labels of letters, digits and -, at most 253 characters in all` in
  place of `is an address` and the sentence after it.
- The Repo cache fetches over https, http and ssh only. `jr2 up` and `jr2 check` refuse a url that a Machine binds when
  it is a local path or a `git://` url:
  `refusing: workflow "<workflow>": Repo Slot "<slot>" binds "<url>", which is a path on a disk. A Sandbox fetches a Repo from the Repo cache of the Instance, and the cache fetches over https, http and ssh only. Bind an https, http or ssh url (ADR-0051, ADR-0053)`.
  For a `git://` url, the text says `which is a git:// url`.
- The Sandbox refuses a per-run url whose host is an address, or is not a DNS name, when it attaches the Repo. The run
  then faults:
  `Sandbox "<name>": the attach failed (500): the attach of slot "<slot>" failed: the Repo's url "<url>" has no https form that the cache takes: the url's host "<host>" is not a DNS name`.
- When `jr2 up` or the Orchestrator loads the config, it refuses an entry with a wrong shape:
  `<file> at git.credentials[<i>]<path>: <problem> — an entry is { match, token?, sshKey?, push?: { sshKey } | { token }, sign?: { sshKey | gpgKey, name, email }, committer?: { name, email } }; a token names an entry of secrets, and a key is { secretRef: { name } } (ADR-0051)`.
- They also refuse a `token` that is not in the `secrets` list. The text gives the entry to add:
  `<file> at git.credentials[<i>].token: "<NAME>" is not an entry of secrets — add it: secrets: [{ name: "<NAME>", value: process.env.<NAME> }], or with valueFrom: { secretKeyRef: { name, key } } in place of value (ADR-0051)`.
- `jr2 up` refuses a token with no value, such as a variable that `.env` does not set:
  `secrets[<i>] needs exactly one of value or valueFrom — <NAME> has neither, which is what an unset .env variable reads as: set <NAME> in .env, or reference a Secret with valueFrom: { secretKeyRef: { name, key } } (ADR-0059)`.
- `jr2 up` refuses a `valueFrom` whose Secret does not exist. Make the Secret first. When an object in `manifests/`
  makes it, `jr2 up` waits up to 60 seconds, then prints why that object is not ready, and then this refusal:
  `secrets[<i>].valueFrom names Secret "<secret>", which does not exist in the instance's namespace — create it first: kubectl create secret generic <secret> --from-literal=<key>=... (ADR-0019, ADR-0059)`.
- `jr2 up` stops when you select no key source:
  `<urls> bind over ssh and need the "<secret>" Secret — re-run and pick a key source, create the Secret yourself (kubectl -n <namespace> create secret generic <secret> --from-file=identity=<path>), or bind the urls over https (+ a token in git.credentials)`.
- With no terminal and no `--yes`, `jr2 up` cannot ask. It prints this line, then stops with the refusal above:
  `where should the git ssh key come from? — not a tty; pass --yes to take the recommended option non-interactively`.
- `jr2 up` refuses a key that has a passphrase:
  `refusing the key from <where>: it is passphrase-protected. The in-cluster clone runs unattended and cannot answer a passphrase, and jr2 will not store a decrypted copy — use an unencrypted key, or let jr2 generate a deploy key`.
- When a [Workflow](../reference/glossary.md#workflow) pushes, `jr2 up` checks each push and signing Secret. It warns
  when a Secret does not exist, or when it does not hold a key that it needs, such as `known_hosts`. The Effector of the
  Workspace's Custodian then refuses a push under that entry until the Secret holds the key. It needs no `jr2 up`:
  `warning: git.credentials "<match>": <why> — a push that needs it is refused until it exists (ADR-0051)`. `<why>` is
  `the Secret "<name>" does not exist in namespace <namespace>` or `the Secret "<name>" holds no key <key>`.
- `jr2 up` warns about an ssh url whose entry names no `sshKey`:
  `<url> is an ssh url and no git.credentials entry names a key for it — its cache clone will fail unless the host allows anonymous ssh`.
- A token has 8 characters or more, because jr2 removes its value from each output. `jr2 up` refuses a shorter one. When
  a Secret gets a shorter one later, the Effector refuses each push that uses it.
- An attach whose base has a large file that the Repo cache cannot get fails. The run faults, and the Sandbox stays, so
  that you can look inside it. `<commit>` is the commit of `<base>`. `<why>`, `<files>` and `<list>` have the forms that
  [Cut a Worktree](cut-a-worktree.md#rules) gives:
  `Sandbox "<name>": the attach failed (500): the attach of slot "<slot>" failed at get the base's large files of <base>: the cache cannot get (<why>) <files> of <commit>: <list>`.

## Read next

- [Secrets and trust](../concepts/secrets-and-trust.md): who holds each credential.
- [Workspaces](../concepts/workspaces.md): Repos and Repo Slots.
- [Architecture](../concepts/architecture.md): the Repo cache.
- [Push and sign a branch](push-and-sign-a-branch.md): the `push` Effect.
- [`git.credentials`](../reference/config.md#git-credentials) in the `jr2.config.ts` Reference, and
  [`jr2 up`](../reference/cli.md#up) in the CLI Reference.
- [ADR-0051](../reference/decisions/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md): the entries,
  and the match.
- [ADR-0047](../reference/decisions/0047-the-git-ssh-key-source-is-the-users-choice.md): the choice of the ssh key.
