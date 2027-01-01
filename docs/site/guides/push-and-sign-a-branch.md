---
title: Push and sign a branch
description: Push the branch of a Worktree, and sign its commits with a key that the Agent does not read.
---

Push the branch of a [Worktree](../reference/glossary.md#worktree) with a `push`
[Effect](../reference/glossary.md#effect), signed with a key that the [Agent](../reference/glossary.md#agent) does not
read.

[`push(options)`](../reference/authoring-surface/push.md) pushes the branch to the [Repo](../reference/glossary.md#repo)
that the [Binding](../reference/glossary.md#binding) of its [Repo Slot](../reference/glossary.md#repo-slot) names. Its
input names the Worktree, `{ worktree }`, and has no branch. jr2 reads the branch from the cut of that path, so an Agent
that moves `HEAD` does not change what jr2 pushes. With `sign: true`, it pushes signed copies of the Agent's commits. In
this [Workflow](../reference/glossary.md#workflow), a coder fixes the tests and commits. A person reads the branch at
the [Gate](../reference/glossary.md#gate) of the state `review`, then sends `approve`. Then the
[Machine](../reference/glossary.md#machine) pushes the branch, signed. Save the file as `workflows/publish.ts` in your
[Instance](../reference/glossary.md#instance):

::: tabs key:provider

== Anthropic

<<< @/examples/guides/push-and-sign-a-branch/anthropic/publish.ts

== Local

<<< @/examples/guides/push-and-sign-a-branch/local/publish.ts

:::

Write your GitHub user name in place of `<you>`. The Agent uses the model of the tab.

The sections below give the push a credential and a signing key. In the commands, write the namespace of your Instance
in place of `<namespace>`. It is the [`name`](../reference/config.md#name) in `jr2.config.ts`, or the name of the
Instance folder when `jr2.config.ts` sets no `name`.

## Give the push a credential

A `push` uses the entry of [`git.credentials`](../reference/config.md#git-credentials) that the URL of the Repo Slot
matches. By default, the clone credential of the entry also pushes. To push with a different credential, give the entry
a [`push`](../reference/config.md#git-credentials-push) field.

The example pushes over `https://` with the token `GITHUB_TOKEN` of the [`secrets`](../reference/config.md#secrets)
list. On GitHub, make a token with "Contents: Read and write" on the repository. Put it in `.env`, with the token in
place of `<token>`:

```sh
GITHUB_TOKEN=<token>
```

[Give the cluster git credentials](give-the-cluster-git-credentials.md) tells how to use a token from Vault, how to use
an ssh key, and how an entry matches a URL.

A `push` runs in the [Effector](../reference/glossary.md#effector) of the
[Custodian](../reference/glossary.md#custodian) of the Workspace, not in the
[Sandbox](../reference/glossary.md#sandbox). The Effector reads the commits from the Sandbox through the
[guest agent](../reference/glossary.md#guest-agent), and pushes them itself. It holds the token or the ssh key of the
entry, and the signing key. No [Workspace code](../reference/glossary.md#workspace-code) runs in the Effector, so the
Agent cannot read them. The Effector is outside the Sandbox, so the host of the Repo needs no entry on the
[Egress list](../reference/glossary.md#egress-list) for the push.

## Make a signing key

jr2 never signs with the clone key or the push key. Make a key for signing only. Run this command outside the Instance
folder, so that the private key does not go into a commit. It writes the private key to `jr2-sign` and the public key to
`jr2-sign.pub`, with no passphrase. `-C` gives the key a label. With `-q`, it prints nothing:

```sh
ssh-keygen -q -t ed25519 -N "" -C "<your email>" -f jr2-sign
```

Add the public key in `jr2-sign.pub` to your account on the forge, as a signing key. On GitHub, add it in Settings,
under "SSH and GPG keys", with the key type "Signing Key".

Put the private key in a Secret, under the key `identity`. The namespace exists after the first `jr2 up`:

```sh
kubectl -n <namespace> create secret generic jr2-git-sign --from-file=identity=jr2-sign
```

```text
secret/jr2-git-sign created
```

Then delete `jr2-sign`. jr2 does not copy the key: the Effector mounts it from your Secret. When you put a new key in
the Secret, the next push signs with it, after the kubelet updates the mount in about one minute.

## Add the key to git.credentials

Give the entry that matches your Repos a [`sign`](../reference/config.md#git-credentials-sign) field. `sshKey` refers to
the Secret. `name` and `email` are the committer of each signed commit:

<<< @/examples/guides/push-and-sign-a-branch/jr2.config.ts

The file shows only the `git` and `secrets` fields. Keep the other fields and secrets of your `jr2.config.ts`. Write
your name and the email of your forge account in place of `<your name>` and `<your email>`. The forge checks the `email`
of `sign`: it must be an email of the account that holds the signing key. Otherwise the forge shows the signature as not
verified. The longest `match` wins, so the first entry is the entry for each Repo under `github.com/<you>/`.

To sign with GPG, write `sign: { gpgKey: { secretRef: { name: "<secret>" } }, name, email }`. The Secret holds the
private key under the key `private.asc`, with no passphrase. `<file>` is the private key, in ASCII armor:

```sh
kubectl -n <namespace> create secret generic <secret> --from-file=private.asc=<file>
```

## The programs of the push

The Effector runs in jr2's own image, `jr2-effector`. That image holds `git`, `ssh`, `ssh-keygen`, `gpg` and
`gpg-agent`, and the Effector uploads the Git LFS objects with its own client. Thus a push needs no program of the
[Sandbox Image](../reference/glossary.md#sandbox-image).

## Run jr2 up

Run [`jr2 up`](../reference/cli.md#up). It shows the push, and what each entry pushes and signs with:

```sh
jr2 up
```

<!-- output: not run -->

```text
…
effects: workflow "publish" — what it runs outside itself (ADR-0067)
  cut: worktree — 600s, in the Sandbox
  publish: push (sign) — 300s, in the Workspace's Effector
…
Workspace of workflow "publish": the Workspace's Effector holds no Effect secret; pushes Repo Slot "app" with git.credentials "github.com/<you>/"
…
git.credentials "github.com/<you>/": pushes over https; signs with ssh
git.credentials "*": pushes over ssh
warning: git.credentials "*": the Secret "jr2-git-ssh" does not exist in namespace <namespace> — a push that needs it is refused until it exists (ADR-0051)
…
```

In these lines, `the Workspace's Effector` is the [Effector](../reference/glossary.md#effector) of the Custodian of the
Workspace. The push runs there, in the `jr2-effector` image. The entry `*` names the Secret `jr2-git-ssh` for a push
over ssh. When that Secret does not exist, `jr2 up` gives the warning, and jr2 refuses a push over ssh under `*`. A push
to your Repos uses the entry `github.com/<you>/`, so the warning does not stop it.

## Run the Workflow

Start the run. Write the task in place of `<task>`. Write the name of the coder's branch in place of `<branch>`:

```sh
jr2 run publish --input '{"prompt":"<task>","branch":"<branch>"}' --detach
```

```text
…
→ context <context> / namespace <namespace>
{"runId":"f000bc5a-4c4f-4cdc-be52-55bc43a5fba0"}
```

The first line (`…`) is the `.env` line. It gives the variables that `.env` sets and your shell does not set, such as
`GITHUB_TOKEN`. `<context>` is your kubectl context, and `<namespace>` is the namespace of the Instance. The `runId` is
the id of the new run, and your run id is different. Give your run id to the next commands, in place of `<run id>`.

The Machine is the body of a `workspace()`, so the id of the Gate of the state `review` is `body.review`.
[`jr2 status <run id>`](../reference/cli.md#status) shows it under `gates`. When the run waits at this Gate, read the
branch in the Sandbox. The branch is not on the remote yet. [Look inside a Sandbox](look-inside-a-sandbox.md) tells how.
Then send `approve`:

```sh
jr2 send <run id> --gate body.review --event approve
```

```text
…
→ context <context> / namespace <namespace>
delivered approve to gate "body.review" on f000bc5a-4c4f-4cdc-be52-55bc43a5fba0
```

[Answer a Gate](answer-a-gate.md) tells how to find the open Gate, and how to answer from the
[Console](../reference/glossary.md#console).

## Read the output of the push

Each outcome is output for `onDone`. Route on `outcome`
([`PushOutput`](../reference/authoring-surface/type-pushoutput.md)):

- `pushed`: the remote has the commit. `published` is the commit on the remote, and `source` is the Agent's commit.
- `rejected`: git, the remote or the Effector refused the push. `stage` tells where, and `reason` tells why. A
  `worktree` that jr2 cannot use is `rejected` at the `stage` `start`, and jr2 pushes nothing. See [Rules](#rules).
- `diverged`: in a signed push, the commit on the remote is not in the history of the Agent's branch, and jr2 cannot
  pair it with an Agent commit. jr2 pushed nothing. An unsigned push to a remote branch that moved is `rejected`.
- `unknown`: jr2 cannot tell what the push did.

After a signed push, the commits on the remote are signed copies, with new ids. jr2 then moves the Agent's branch to
them, and `sync` tells the result. The files, the index and the stash of the Agent do not change. jr2 tells the Agent
what moved.

After a signed push, when the Agent amends, rebases or resets a commit that it pushed, the next push is `diverged`. Then
jr2 pushes nothing, also with `force`.

When the push did not succeed, the example waits at the Gate of the state `notPushed`. Its id is `body.notPushed`. A
final state ends the Workspace, and jr2 then deletes the Sandbox with the commits in it. At the Gate, the Sandbox stays.
To push again, send `approve`:

```sh
jr2 send <run id> --gate body.notPushed --event approve
```

## Push large files

A Repo that keeps its large files with Git LFS needs no option. When the commits of a push have LFS pointers, the
Effector uploads their objects to the LFS server before it updates the branch:

1. It asks the batch API of the LFS server which objects the server holds. It asks as for a download. The server holds
   an object when the answer gives the object a download action and no error. An object that the server holds needs no
   upload and no local copy.
2. It reads each object that the server does not hold from the Agent's clone, else from the Repo cache. It checks each
   object against its oid.
3. It uploads those objects with its own client of the batch API. No git-lfs program runs in a push.
4. It asks the batch API again, in the same way. The server must hold each object that it uploaded. Only then does it
   push the branch.

A signed or a squashed push keeps the pointers, so it uploads the same objects.

The LFS server is the first of `lfs.pushurl`, `lfs.url`, `remote.origin.lfspushurl` and `remote.origin.lfsurl` in the
`.lfsconfig` at the base of the Binding. Without them, it is the server that git-lfs gets from the push URL. The
[Orchestrator](../reference/glossary.md#orchestrator) gives the Effector that base, so the Agent cannot choose the
server. The server is an `https://` or `http://` server, or an ssh server on the host of an ssh push URL.

An ssh LFS server can speak the pure SSH protocol of Git LFS (`git-lfs-transfer`), or give an https server through
`git-lfs-authenticate`. The Effector tries `git-lfs-transfer` first, as git-lfs does by default. When the server does
not speak it, the Effector uses `git-lfs-authenticate`. Thus a server that speaks only one of the two takes the push.

The upload uses the push credential. The batch request gets the token only when the LFS server is under the path of the
push URL: its scheme, its host, its port, and its path with or without `.git`. Thus an LFS server at the path of a
different repository on the same host gets no token, and so does a URL whose path has a `.` or `..` segment, an escaped
`/` or a `\`. When the LFS server is under the path of the push URL, an upload URL of its batch answer gets the token
only on the origin of the push URL: its scheme, its host and its port. The upload URLs of a different LFS server get no
token. A URL on a different origin in the batch answer, such as the object store of GitHub, gets only the batch answer's
headers. The [Custodian](../reference/glossary.md#custodian) holds the token of a push over https. An LFS server on the
push URL's host that puts the push's own credential into its upload actions, as Gitea does, takes the upload: the
Custodian sends that credential back to the same host only. An LFS server that makes a different credential for its
upload actions does not take the upload over https. The push is `rejected` with `stage` `upload`. Push to such a server
over ssh. [Architecture](../concepts/architecture.md#large-files-in-the-repo-cache) gives the same rule for the clone.

When an upload fails, the push is `rejected` with `stage` `upload`, and jr2 pushes nothing. The branch does not move,
but an object that went up stays on the server. See [Rules](#rules).

## Other options

- `pin: true`: push the commit that the input of the Effect names, `{ worktree, sha: "<full commit id>" }`. Use it for a
  commit that a Gate approved. Without `pin`, jr2 pushes the tip of the branch when the Effect starts.
- `squash: true`: push one commit that holds all of the changes. The input gives its message,
  `{ worktree, message: "<text>" }`. Without `sign`, the [`committer`](../reference/config.md#git-credentials-committer)
  of the entry commits it.
- `force: true`: replace what the remote branch holds.
- `slot`: the Repo Slot to push. Write it only when the Workspace has more than one Repo Slot. It is static, because
  `jr2 up` places the credential for each slot.
- `timeout`: how long jr2 waits for the push. The default is `"5m"`. After it, the outcome is `unknown`.

## Rules

`jr2 up` refuses:

- a push in a Workspace with no Repo Slot:
  `workflow "<workflow>": push "<slot>" runs in Workspace of workflow "<workflow>", which has no Repo Slot: a push publishes a Repo Slot's branch, and there is none — declare one: repos: { app: "<url>" } (ADR-0051)`
- a signed push whose entry has no `sign` field. `<push>` is
  `workflow "<workflow>": push "<slot>" pushes Repo Slot "<name>" (<url>)`:
  `<push> signed, and git.credentials entry "<match>" holds no sign field — add sign: { sshKey: { secretRef: { name: "<a Secret with identity>" } }, name: "<committer name>", email: "<committer email>" } to it; the email must belong to the forge account that holds the key (ADR-0051, ADR-0067)`
- a squashed push without `sign`, whose entry has no `sign` and no `committer`:
  `<push> squashed without sign, and git.credentials entry "<match>" holds neither sign nor committer — the squashed commit is new and needs a committer; add committer: { name: "<committer name>", email: "<committer email>" } to it, or sign the push — push({ squash: true, sign: true }) — and add sign: { sshKey: { secretRef: { name: "<a Secret with identity>" } }, name: "<committer name>", email: "<committer email>" } to it (ADR-0051, ADR-0067)`
- a push to a local path:
  `<push>, a local path — jr2 never pushes to one: git's local transport runs that repository's config and hooks (ADR-0067)`
- a push over `git://`: `<push> over git://, which carries no credential — bind the slot over https or ssh (ADR-0051)`
- a push over `http://`. The text continues with the fix for the entry that the URL matches, such as
  `bind the slot to the https url`:
  `<push> over http://, and jr2 sends a push credential over https or ssh only — a token over http is the token in the clear, and no ssh key is spent over http; <fix> (ADR-0051)`
- a push to a URL that no entry matches. `<field>` is a `token` or an `sshKey` field:
  `<push>, and no git.credentials entry matches "<identity>" — a push spends the entry its url matches; add one: git: { credentials: [{ match: "<match>", <field> }] } (ADR-0051)`
- a push over a scheme for which the entry holds no credential. For example, the slot binds an ssh URL, and the entry
  holds only a `token`. `<scheme>` is `ssh` or `https`. `<field>` is
  `sshKey: { secretRef: { name: "<a Secret with identity and known_hosts>" } }` or
  `token: "<the name of its entry of secrets>"`, in a `push: { … }` field when the entry has one:
  `<push>, and git.credentials entry "<match>" holds no credential a push over <scheme> can spend; add <field> to it (ADR-0051)`
- a token with no value, such as a variable that `.env` does not set:
  `secrets[<i>] needs exactly one of value or valueFrom — <NAME> has neither, which is what an unset .env variable reads as: set <NAME> in .env, or reference a Secret with valueFrom: { secretKeyRef: { name, key } } (ADR-0059)`

`jr2 up` checks only a Repo Slot that the Machine binds. It does not check a URL that the run input or `customize()`
gives.

When the Secret of the signing key does not exist, `jr2 up` does not stop. It shows this warning:
`warning: git.credentials "<match>": the Secret "<secret>" does not exist in namespace <namespace> — a push that needs it is refused until it exists (ADR-0051)`.
Until the Secret exists, a signed push settles `rejected`, with `stage` `sign` and this `reason`:
`the signing key is not in this Effector's mount: its Secret, or the key in it, does not exist (ADR-0051)`. For a GPG
key, the text starts `the GPG signing key`. Create the Secret. A push signs with the key after the kubelet updates the
mount, in about one minute, and needs no `jr2 up`. A missing push token or push key gives the same text, at the `stage`
`push`.

When a `push` starts, it refuses:

- a state outside a `workspace()`:
  `push "<slot>" runs in the Effector of a Workspace's Custodian, and its state is not inside a workspace() — invoke it from a Workspace's body (ADR-0067)`
- no `slot` under a Workspace with more than one Repo Slot:
  `push "<slot>" runs under a Workspace carrying more than one Repo Slot (<slots>) — say which: { slot: "<slot>" } (ADR-0051)`
- a `slot` that the Workspace does not have:
  `push "<slot>" names Repo Slot "<name>", which its Workspace does not carry (<slots>)`
- a Workspace with no Repo Slot:
  `push "<slot>" runs under a Workspace with no Repo Slot: a push publishes a Repo Slot's branch, and there is none — declare one: repos: { app: "<url>" } (ADR-0051)`
- with `pin: true`, a `sha` that is not a full commit id:
  `push({ pin: true }): its input's sha is not a full commit id (got <sha>)`
- with `squash: true`, an input with no message: `push({ squash: true }): its input carries no message`

A push settles `rejected`, with `stage` `start`, for each of these. Its `reason` ends `; nothing was pushed`:

- a `worktree` that is not a Worktree path, or a slot that the Workspace does not have:
  `"<path>" is not a Worktree path: /work/<slot>/<name>, with one segment in <name>`, or
  `"<path>" names Repo Slot "<slot>", which its Workspace does not carry (<slots>)`
- a `worktree` that no cut made in this Sandbox: `no cut made <path> in this Sandbox: cut it with worktree()`
- a Worktree of a different Repo Slot: `<path> is a Worktree of Repo Slot "<slot>", not of "<slot>"`
- a detached Worktree: `<path> is detached: a push publishes the branch of a Worktree, and it holds none`

A push settles `rejected`, with `stage` `upload`, for each of these. Its `reason` ends `; nothing was pushed`. `<file>`
is the path of the file and the start of its oid, as `<path> (oid <oid>)`. `<files>` names the first three files and
ends `and <n> more` when there are more:

- the commits hold more LFS objects than one push uploads:
  `the commits to publish hold <n> LFS objects, more than the 10000 that one push uploads; push the commits in smaller parts`
- the objects that the server does not hold are larger than one push reads from the Sandbox. `<max>` is 1073741824:
  `the LFS object of <file> is <n> bytes, more than the <max> bytes that a push reads from the Sandbox (ADR-0080)`, or
  `the LFS objects that the server lacks are more than the <max> bytes that a push reads from the Sandbox (ADR-0080), at <file>`
- the server does not hold an object, and neither the Agent's clone nor the Repo cache holds it:
  `the LFS object of <file> is not in the Agent's repository or the Instance's Repo cache, and the server lacks it, so it cannot be uploaded`
- the bytes of an object do not agree with its pointer:
  `the LFS object of <file> does not match its oid: <why>, and the server lacks it`, or, for the copy in the Repo cache,
  `the LFS object of <file> in the Instance's Repo cache does not match its oid: <why>, and the server lacks it`
- an object file that jr2 cannot read:
  `the LFS object of <file> could not be read (the Agent's file: <cause>), and the server lacks it, so it cannot be uploaded`
- jr2 cannot copy an object into its scratch repository: `the LFS object of <file> could not be staged: <error>`
- the batch answer leaves out an object:
  `the LFS object of <file> could not be uploaded: the server's batch answer left it out`
- jr2 cannot ask the batch API which objects the server holds:
  `the LFS objects of <files> could not be uploaded: <why>`. `<why>` is one of the texts below.
- the check after the upload cannot ask the batch API:
  `the upload of the LFS objects of <files> could not be confirmed: <why>`. `<why>` is one of the texts below.
- the server does not hold each object after the upload:
  `the LFS server does not hold the objects of <files> after the upload[ (<error>)]`. `<error>` is
  `the server answered <code>[ (<message>)]`, the server's error for the first of those objects.
- the base of the Binding is not in the Repo cache:
  `the LFS server could not be read: the push could not fetch the Binding's base "<base>" from the Instance's Repo cache or from the remote`
- jr2 cannot list the LFS pointers of the commits:
  `the LFS pointers of the commits to publish could not be listed: <why>`
- `.lfsconfig` names a server that jr2 does not upload to:
  `.lfsconfig at the Binding's base names <key> "<url>": jr2 uploads LFS objects only to an https or http server, or to an ssh server on the host of an ssh push url`
- an upload request fails: `the LFS objects of <files> could not be uploaded: <why>`. `<why>` is one of the texts below,
  or one of these:
  - `the <method> to <url> did not finish: the timeout passed`
  - `the <method> to <url> answered <status>[: <rule>][ (<message>)]`. `<rule>` is `the server refused the credential`,
    `a url on another origin asked for a credential, and jr2 sends the push token only to the push url's origin (scheme, host, port)`,
    or
    `a url of an LFS server outside the push url's path asked for a credential, and jr2 sends the push token to an LFS server only under the push url's own path (scheme, host, port, and the path with or without .git)`.

When jr2 cannot ask the batch API, `<why>` tells the cause:

- The server refuses the batch request: `the LFS server answered the batch request <status>[: <rule>][ (<message>)]`.
  For example, the push credential cannot read LFS objects. A credential that can read and cannot write passes this
  request, because the request asks only which objects the server holds. Then the upload fails. `<rule>` is
  `the server refused the credential` or, for an https push,
  `jr2 sends the push token to an LFS server only under the push url's own path (scheme, host, port, and the path with or without .git), and the LFS server is not under it`.
- The batch request gets no answer: `the LFS server's batch request failed: <error>` or
  `the LFS server's batch answer did not come: the timeout passed`.
- The batch answer is not one that jr2 can use: `the LFS server's batch answer could not be read: <error>`,
  `the LFS server's batch answer is not the batch API's JSON` or `the LFS server's batch url could not be read`.
- jr2 cannot find the LFS server from the push URL or from `.lfsconfig`:
  `the LFS server could not be found from the push url` or
  `the LFS server's scheme "<scheme>" is not one jr2 uploads over`.
- The server is ssh, and jr2 cannot reach it: `the LFS server is ssh, and the push has no ssh credential`,
  `the LFS server's ssh url could not be read` or `the LFS server's ssh url is not one jr2 runs ssh to`.
- The server speaks `git-lfs-transfer`, and the session fails: `git-lfs-transfer on the LFS server: <error>` or
  `git-lfs-transfer on the LFS server did not answer: the timeout passed`. An answer that does not end is refused:
  `<error>` is `the LFS server sent a message of more than 4096 packets` or
  `the LFS server sent a message of more than 16777216 bytes`.
- The server does not speak `git-lfs-transfer`, and `git-lfs-authenticate` fails too:
  `<authenticate>; before it, git-lfs-transfer failed: <error>`. `<authenticate>` is
  `git-lfs-authenticate on the LFS server failed: <error>`, `git-lfs-authenticate on the LFS server gave no href` or
  `git-lfs-authenticate on the LFS server gave an href that is not http(s)`.
- The timeout passed before the ssh server answered: `the LFS server did not answer: the timeout passed`.

`push()` refuses a timeout that is not a positive duration:
`timeout "<timeout>" is not a positive duration (like "30s", "5m")`

A GPG key with a passphrase cannot sign. The push is `rejected`, with `stage` `sign` and this `reason`:
`the GPG signing key of git.credentials entry "<match>" has a passphrase, or does not sign; jr2 signs only with a key that has none`.

## Read next

- [Effects](../concepts/effects.md): the `push` Effect, where it runs, and at most once.
- [Secrets and trust](../concepts/secrets-and-trust.md): who holds the push credential and the signing key.
- [Give the cluster git credentials](give-the-cluster-git-credentials.md): the entries of `git.credentials`.
- [Add tools to the Sandbox](add-tools-to-the-sandbox.md): the Sandbox Image.
- [Cut a Worktree](cut-a-worktree.md): the Worktree that a `push` publishes.
- [Review in a nested Workspace](review-in-a-nested-workspace.md): publish the commit that a final reviewer approved.
- Reference: [`push`](../reference/authoring-surface/push.md),
  [`PushOptions`](../reference/authoring-surface/type-pushoptions.md),
  [`PushOutput`](../reference/authoring-surface/type-pushoutput.md) and
  [`git.credentials[].sign`](../reference/config.md#git-credentials-sign).
- [ADR-0067](../reference/decisions/0067-an-effect-is-an-actor-slot-and-runs-at-most-once-unless-marked-idempotent.md):
  the `push` Effect, signed copies, the sync of the branch and the upload of large files.
- [ADR-0068](../reference/decisions/0068-an-effector-holds-an-effects-secrets-and-proves-its-key-on-its-wire.md): the
  Effector and its image.
- [ADR-0051](../reference/decisions/0051-a-repo-is-a-slot-on-the-workspace-and-a-cache-in-the-instance.md): the
  credential entries.
