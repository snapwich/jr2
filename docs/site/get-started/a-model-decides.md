---
title: A model decides
description: Write a Workflow in which a model chooses the next state, and answer its question at a Gate.
---

At the end of this page, you have a [Workflow](../reference/glossary.md#workflow), `triage`, in which a model makes a
decision. An [Agent](../reference/glossary.md#agent) reads a feature request and picks one of three events. When it asks
a question, the run waits at a [Gate](../reference/glossary.md#gate) until you answer. You answer one run from the CLI
and one run from the [Console](../reference/glossary.md#console).

## Before you start

Do [Connect a model](connect-a-model.md) first. The [Instance](../reference/glossary.md#instance) `my-instance` must
have the model of your tab.

You need the port forward of [Create an Instance](create-an-instance.md). Keep it open in its terminal. Then open a new
terminal in `my-instance` for `jr2 send`. This page calls it the send terminal. Give the other commands in your first
terminal, in `my-instance`.

## Write the Workflow

Make the file `workflows/triage.ts` in `my-instance`. The name of the file is the name of the Workflow, so the Workflow
is `triage`. Copy this code into the file:

::: tabs key:provider

== Anthropic

<<< @/examples/get-started/a-model-decides/anthropic/triage.ts

== Local

<<< @/examples/get-started/a-model-decides/local/triage.ts

:::

::: graph @/examples/get-started/a-model-decides/anthropic/triage.ts

:::

The two tabs are different only in the `model` line and its comment. The file has five parts:

- **The run input.** `door` is a zod schema. A run of `triage` starts with one `request`.
- **The Vocabulary.** Each [`defineEvent()`](../reference/authoring-surface/defineevent.md) makes one event of the
  [Vocabulary](../reference/glossary.md#vocabulary). Each transition belongs to the party that its state invokes.
  `triaging` invokes the Agent, so only the Agent can send `accept`, `needs_info` and `reject`. `clarify` invokes a
  Gate, so only the Gate can take `answer`.
- **The Agent.** [`agent()`](../reference/authoring-surface/agent.md) makes the Agent `triager`, with its model and its
  instructions. `workspace: "none"` gives it no [Sandbox](../reference/glossary.md#sandbox) and no
  [Working tools](../reference/glossary.md#working-tools). It can only read its prompt and pick an event.
  `thinkingLevel: "off"` makes the model pick with no thinking step. [Agents and Turns](../concepts/agents-and-turns.md)
  explains the other fields.
- **The Machine.** [`jr2Setup()`](../reference/authoring-surface/jr2setup.md) takes the Vocabulary and the Agent. Then
  `createMachine` gives the states of the [Machine](../reference/glossary.md#machine).
- **The prompt.** `prompt()` makes the text of each [Turn](../reference/glossary.md#turn) from the request and each
  question and answer.

The state `triaging` invokes `triager`. Its transitions take `accept`, `needs_info` and `reject`, so these three events
are the [Menu](../reference/glossary.md#menu) of the Agent. The model sees each event as a tool, with its `description`
and its input schema. The Agent ends its Turn when it calls one of them. The fourth transition,
[`agent.fault`](../reference/mechanism-events.md#agent-fault), is not on the Menu. jr2 sends it when a Turn fails with
no pick. Then the run waits at the Gate, and the Gate shows a `fault` in place of a question.

The state `clarify` invokes [`gate`](../reference/authoring-surface/jr2setup.md), which jr2 supplies. Its `meta` holds
the question of the Agent, and its one transition takes `answer`. The Gate has the name of its state: `clarify`. When
you send `answer`, the run goes back to `triaging`. The next Turn gets the request, the question, and your answer in its
prompt.

## Converge the Instance

[`jr2 up`](../reference/cli.md#up) publishes the Workflows to the [Orchestrator](../reference/glossary.md#orchestrator).
Thus you run it each time that you change a Workflow. In the first terminal, run:

```sh
jr2 up
```

`jr2 up` prints who can send each event, in each state of `triage`. Then it converges the cluster.

This `jr2 up` is the first that converges the [Instance Harness](../reference/glossary.md#instance-harness), which runs
the Turns of `triager`. The Instance Harness is behind a [Fence](../reference/glossary.md#fence), as a Sandbox is. The
Fence needs three parts on the cluster, which `kind create cluster` does not give: two admission policies of jr2,
Multus, and a DaemonSet of jr2 on each node. The policies keep a pod of another namespace off the network of your
Instance. The DaemonSet puts the CNI plugins `bridge`, `static` and `tuning` on the node, and loads a rule table into
it. It runs as root on the node's network, and loads the table with the capability `NET_ADMIN`. So this `jr2 up` writes
a list of each part, and asks before it installs them. Type `y`. The lines that start with `fence:` are the install and
then a check of the Fence on each node. Each next `jr2 up` finds the parts, asks nothing, and prints one
`fence: prerequisites in place` line.

::: tabs key:provider

== Anthropic

The output shows where the model key goes. Then `jr2 up` asks your model for one tool call, from inside the cluster:

<!-- output: not run -->

```text
→ .env: ANTHROPIC_API_KEY
jr2 up — instance "my-instance" → context kind-jr2 / namespace my-instance
typecheck: tsc --noEmit (the instance's own compiler)
seats: workflow "triage" — who may send what, per state (ADR-0015)
  triage.triaging agent:triager: [accept, needs_info, reject]
  triage.clarify gate: [answer]
agents: triager (carried by 2 workflow machine(s))
…
fence: this converge installs the Fence's prerequisites (ADR-0084):
  - the namespace jr2-system.
  - the DaemonSet jr2-system/jr2-fence-node, on each Linux node. Its pod runs as root on the node's network. At each start, it:
      - loads the rule table "inet jr2_fence" into the node's nftables, with the capability NET_ADMIN alone;
      - runs the node's /opt/cni/bin/bridge, if the node has one, to read its version;
      - writes the CNI plugins bridge, static, tuning v1.10.0 into /opt/cni/bin where the node has no file of that name (it never replaces a file).
  - the ValidatingAdmissionPolicies jr2-fence-guard-pods and jr2-fence-guard-attachments, each with a ValidatingAdmissionPolicyBinding of the same name: cluster-wide objects. They refuse a pod that names an attachment of the Fence (the prefix jr2-fence-) from outside its Instance's namespace, through v1.multus-cni.io/default-network or k8s.v1.cni.cncf.io/networks, and a NetworkAttachmentDefinition on the bridge jr2fence0 outside an Instance's namespace.
  - Multus v4.3.2 (thick), from the manifest that the CLI ships: a cluster-wide CustomResourceDefinition and ClusterRole, and a privileged DaemonSet kube-system/kube-multus-ds. Multus writes the first CNI configuration of each node, so the cluster makes each new pod through Multus. On each node it also writes the files multus-shim and passthru in /opt/cni/bin, the folders /etc/cni/multus and /var/lib/cni/multus, and in /run the folder multus with its socket and the folder k8s.cni.cncf.io.
  A later jr2 up of a newer Kit changes the DaemonSet jr2-fence-node and the policies to its version, and does not ask. It asks before it changes the Multus that jr2 installs.
  jr2 down --all removes the rule table, the bridge jr2fence0 that the bridge plugin makes, the DaemonSet, the policies with their bindings, and the Multus that jr2 installs. It keeps that Multus while the cluster has a NetworkAttachmentDefinition of another owner. The plugin files, the files of Multus on each node (those in /run until the node restarts) and the kernel module 8021q stay on the nodes.
first setup of the Fence on context kind-jr2: install the Fence's prerequisites in the list above? [y/N] y
fence: applying the admission policies jr2-fence-guard-pods and jr2-fence-guard-attachments, each with its binding
…
fence: applying the DaemonSet jr2-system/jr2-fence-node (ghcr.io/snapwich/jr2-operator:<version>)
fence: jr2-control-plane: rules=loaded wrote=bridge static tuning kept= bridge=v1.10.0 cni=10-kindnet.conflist type=ptp
fence: applying Multus v4.3.2 (thick) to kube-system
fence: Multus is ready on each node
…
secret ANTHROPIC_API_KEY: Held in the Instance Harness
the Instance Harness: Custodian holds ANTHROPIC_API_KEY (provider)
the Instance Harness: Egress list Intercepted api.anthropic.com:443
held secret ANTHROPIC_API_KEY → api.anthropic.com (literal)
held secrets: minted the Instance's CA into jr2-held-ca
…
custodian: converging on each Sandbox node (VLAN range 0)
custodian: verified — 1 pod(s) running ghcr.io/snapwich/jr2-orchestrator:<version>
fence: probing the bridge on 1 Sandbox node(s): jr2-control-plane
fence: verified on each Sandbox node — a pod on the Fence has its slot's address, the Custodian answers its DNS query, and only the Custodian answers its dials to the API Service's address and to the node's kubelet port
provider: checking anthropic/claude-haiku-5-5 on the Instance Harness, through the Custodian, which holds ANTHROPIC_API_KEY for api.anthropic.com
provider: the check pod has up to 5 min to start, then up to 6 min for its model
provider: the check pod is not running yet — check: ContainerCreating
provider: anthropic/claude-haiku-5-5 reachable, and it completed a tool call
…
instance harness: converging (triager declares workspace: "none")
instance harness: Fence slot 0 live at version 9811e83677fe38d7
instance harness: verified — 1 pod(s) running ghcr.io/snapwich/jr2-harness:<version>
…
converged — `jr2 run <workflow>` when ready
```

The range of VLANs, the number of Custodian pods, the names of the nodes and the version of the slot depend on your
cluster. Your values can be different.

The warning of Connect a model, `secrets[0] (ANTHROPIC_API_KEY) is named by nothing; goes nowhere`, is gone. `triager`
names an Anthropic model, so `jr2 up` gives the key to the [Custodian](../reference/glossary.md#custodian), for the
Harness that runs its Turns. Then it checks the model through the Custodian. If the check fails, `jr2 up` stops and
prints what to examine.

== Local

`jr2 up` asks your model for one tool call, from inside the cluster:

<!-- output: not run -->

```text
→ .env: LOCAL_MODEL_URL
jr2 up — instance "my-instance" → context kind-jr2 / namespace my-instance
typecheck: tsc --noEmit (the instance's own compiler)
seats: workflow "triage" — who may send what, per state (ADR-0015)
  triage.triaging agent:triager: [accept, needs_info, reject]
  triage.clarify gate: [answer]
agents: triager (carried by 2 workflow machine(s))
…
fence: this converge installs the Fence's prerequisites (ADR-0084):
  - the namespace jr2-system.
  - the DaemonSet jr2-system/jr2-fence-node, on each Linux node. Its pod runs as root on the node's network. At each start, it:
      - loads the rule table "inet jr2_fence" into the node's nftables, with the capability NET_ADMIN alone;
      - runs the node's /opt/cni/bin/bridge, if the node has one, to read its version;
      - writes the CNI plugins bridge, static, tuning v1.10.0 into /opt/cni/bin where the node has no file of that name (it never replaces a file).
  - the ValidatingAdmissionPolicies jr2-fence-guard-pods and jr2-fence-guard-attachments, each with a ValidatingAdmissionPolicyBinding of the same name: cluster-wide objects. They refuse a pod that names an attachment of the Fence (the prefix jr2-fence-) from outside its Instance's namespace, through v1.multus-cni.io/default-network or k8s.v1.cni.cncf.io/networks, and a NetworkAttachmentDefinition on the bridge jr2fence0 outside an Instance's namespace.
  - Multus v4.3.2 (thick), from the manifest that the CLI ships: a cluster-wide CustomResourceDefinition and ClusterRole, and a privileged DaemonSet kube-system/kube-multus-ds. Multus writes the first CNI configuration of each node, so the cluster makes each new pod through Multus. On each node it also writes the files multus-shim and passthru in /opt/cni/bin, the folders /etc/cni/multus and /var/lib/cni/multus, and in /run the folder multus with its socket and the folder k8s.cni.cncf.io.
  A later jr2 up of a newer Kit changes the DaemonSet jr2-fence-node and the policies to its version, and does not ask. It asks before it changes the Multus that jr2 installs.
  jr2 down --all removes the rule table, the bridge jr2fence0 that the bridge plugin makes, the DaemonSet, the policies with their bindings, and the Multus that jr2 installs. It keeps that Multus while the cluster has a NetworkAttachmentDefinition of another owner. The plugin files, the files of Multus on each node (those in /run until the node restarts) and the kernel module 8021q stay on the nodes.
first setup of the Fence on context kind-jr2: install the Fence's prerequisites in the list above? [y/N] y
fence: applying the admission policies jr2-fence-guard-pods and jr2-fence-guard-attachments, each with its binding
…
fence: applying the DaemonSet jr2-system/jr2-fence-node (ghcr.io/snapwich/jr2-operator:<version>)
fence: jr2-control-plane: rules=loaded wrote=bridge static tuning kept= bridge=v1.10.0 cni=10-kindnet.conflist type=ptp
fence: applying Multus v4.3.2 (thick) to kube-system
fence: Multus is ready on each node
…
the Instance Harness: Custodian holds nothing
the Instance Harness: Egress list Tunneled <address>:8000
held secrets: minted the Instance's CA into jr2-held-ca
…
custodian: converging on each Sandbox node (VLAN range 0)
custodian: verified — 1 pod(s) running ghcr.io/snapwich/jr2-orchestrator:<version>
fence: probing the bridge on 1 Sandbox node(s): jr2-control-plane
fence: verified on each Sandbox node — a pod on the Fence has its slot's address, the Custodian answers its DNS query, and only the Custodian answers its dials to the API Service's address and to the node's kubelet port
provider: checking local/qwen3.6-35b-a3b on the Instance Harness, with no held key (harness.provider has no apiKey), through the Custodian, as a Turn calls it
provider: the check pod has up to 5 min to start, then up to 6 min for its model
provider: the check pod is not running yet — check: ContainerCreating
provider: local/qwen3.6-35b-a3b reachable, and it completed a tool call
…
instance harness: converging (triager declares workspace: "none")
instance harness: Fence slot 0 live at version 165a46e89c2d426e
instance harness: verified — 1 pod(s) running ghcr.io/snapwich/jr2-harness:<version>
…
converged — `jr2 run <workflow>` when ready
```

The range of VLANs, the number of Custodian pods, the names of the nodes and the version of the slot depend on your
cluster. Your values can be different.

The line of Connect a model, `provider: <url> configured, but no carried Agent names a "local/…" model — skipped`, is
gone. `triager` names a `local/…` model, so `jr2 up` checks that the endpoint completes a tool call. If the check fails,
`jr2 up` stops and prints what to examine.

:::

The Orchestrator loads the new Workflows with no restart, so the port forward stays open.

## Start the first run

In the first terminal, run:

```sh
jr2 run triage --input '{"request":"People keep asking what version they are running."}'
```

[`jr2 run`](../reference/cli.md#run) starts the run and stays attached to it. The Agent reads the request. The request
does not say where to show the version, so the Agent normally asks a question. The run goes to `clarify` and waits
there:

```text
…
→ context kind-jr2 / namespace my-instance
run f40a189e-b554-4310-b6e5-3b92c74e414e (triage) — attached
  → active "triaging"
  → active "clarify"
```

The output of each `jr2` command starts with the line `→ .env:`, with the keys that the CLI took from `.env`. From this
step on, the output on this page shows `…` in place of that line. Your run id is different. The line
`→ active "triaging"` can show more than one time. `jr2 run` prints a line for each status that the run sends. Two lines
can show the same state. `jr2 run` does not return while the run waits. Keep it open.

::: info

The model decides, so your run can be different. If the Agent picks `accept` or `reject`, the run ends with no Gate. A
request that says what to change and how to tell that it is done is clear, and the Agent accepts it immediately. For
example, this run started with the request
`Add a --version flag to the CLI. It prints the installed version and exits.`:

```text
…
→ context kind-jr2 / namespace my-instance
run 4eafe1a5-b45d-4613-8ae3-4c85b26eeb0c (triage) — attached
  → active "triaging"
  → done "accepted"
{"runId":"4eafe1a5-b45d-4613-8ae3-4c85b26eeb0c","workflow":"triage","instanceId":"d4daa575-f8ac-4ba9-af2e-406084adbd89","startedAt":"2026-11-06T19:24:22.161Z","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"status":"done","value":"accepted","context":{"request":"Add a --version flag to the CLI. It prints the installed version and exits.","exchange":[],"summary":"Add a --version flag to the CLI that prints the installed version and exits."},"children":[],"waiting":[],"held":[],"assembly":"9ff0a4d3c5da","output":{"outcome":"accepted","summary":"Add a --version flag to the CLI that prints the installed version and exits."}}
```

Your run id and your [Instance ID](../reference/glossary.md#instance-id) are different, and so is the `summary`, the
text of the model. If your run with the first request ends with no Gate, start it again until it waits at `clarify`.

:::

## Read the question

The Gate holds the question of the Agent in its `meta`. In the send terminal, run:

```sh
jr2 status <run id>
```

`<run id>` is the run id that `jr2 run` printed. You can give its first 4 characters or more, such as `f40a189e`.
[`jr2 status`](../reference/cli.md#status) prints the status of the run as one line of JSON. The Gate is in `gates`, at
the end:

```text
…
→ context kind-jr2 / namespace my-instance
{"runId":"f40a189e-b554-4310-b6e5-3b92c74e414e","workflow":"triage","instanceId":"6a6fb1c4-d6d8-4867-a51b-693c0772cc7b","startedAt":"2026-11-06T19:23:30.814Z","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"status":"active","value":"clarify","context":{"request":"People keep asking what version they are running.","exchange":[{"question":"Where should the version number be displayed to users (e.g., a specific command like `--version`, an 'About' screen, or a startup log message)?"}]},"children":[],"waiting":[],"held":[],"assembly":"9ff0a4d3c5da","gates":[{"gate":"clarify","path":["clarify"],"accepts":[{"name":"answer","description":"Answer the triager's question. It triages the request again with the answer in hand.","input":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"info":{"type":"string","description":"The answer, in prose."}},"required":["info"],"additionalProperties":false}}],"acceptsNow":["answer"],"meta":{"question":"Where should the version number be displayed to users (e.g., a specific command like `--version`, an 'About' screen, or a startup log message)?"}}]}
started by: token/instance on behalf of kubernetes-admin
```

The `question` is in the words of the model, so your question is different. Your instance id is different too. The Gate
`clarify` takes `answer`, with an `info` string.

## Answer from the CLI

In the send terminal, run:

```sh
jr2 send <run id> --gate clarify --event answer --input '{"info":"Add a --version flag to the CLI. It prints the installed version and exits."}'
```

[`jr2 send`](../reference/cli.md#send) gives the event to the Gate:

```text
…
→ context kind-jr2 / namespace my-instance
delivered answer to gate "clarify" on f40a189e-b554-4310-b6e5-3b92c74e414e
```

The run goes back to `triaging`, and the Agent reads your answer. Look at the first terminal. When the Agent picks
`accept`, the run ends, and `jr2 run` prints the last status:

```text
…
  → active "triaging"
  → active "triaging"
  → done "accepted"
{"runId":"f40a189e-b554-4310-b6e5-3b92c74e414e","workflow":"triage","instanceId":"6a6fb1c4-d6d8-4867-a51b-693c0772cc7b","startedAt":"2026-11-06T19:23:30.814Z","startedBy":{"kind":"caller","via":"token","name":"instance","onBehalfOf":"kubernetes-admin"},"status":"done","value":"accepted","context":{"request":"People keep asking what version they are running.","exchange":[{"question":"Where should the version number be displayed to users (e.g., a specific command like `--version`, an 'About' screen, or a startup log message)?","info":"Add a --version flag to the CLI. It prints the installed version and exits."}],"summary":"Add a --version flag to the CLI that prints the installed version and exits."},"children":[],"waiting":[],"held":[],"answers":[{"gate":"clarify","type":"answer","at":"2026-11-06T19:24:02.957Z","answeredBy":{"via":"token","name":"instance","onBehalfOf":"kubernetes-admin"}}],"assembly":"9ff0a4d3c5da","output":{"outcome":"accepted","summary":"Add a --version flag to the CLI that prints the installed version and exits."}}
```

`summary` is the request as the model wrote it again, in one sentence. Your summary is different. The `output` of the
run holds the decision. The job of a triage is the decision, so a `reject` is a correct answer too: the run ends `done`,
with `"outcome":"rejected"` and the reason in its output. If the Agent asks a second question, the run goes to `clarify`
again. Read the question, and answer it in the same way.

## Start the second run

In the first terminal, run:

```sh
jr2 run triage --input '{"request":"The greeting looks wrong sometimes."}'
```

This request does not say what is wrong. The run goes to `clarify` and waits, as the first run did:

```text
…
→ context kind-jr2 / namespace my-instance
run 7e6c9deb-ca65-4103-b517-abf6b0028aff (triage) — attached
  → active "triaging"
  → active "clarify"
```

`7e6c9deb-ca65-4103-b517-abf6b0028aff` is the id of the second run. Your run id is different. If the Agent picks
`accept` or `reject`, start the run again.

## Answer from the Console

Open `http://localhost:4000` in your browser. If the nav shows `as token/instance` and the badge `live`, go to the next
step. If the nav shows the `Caller token` box, get the token. In the send terminal, run:

```sh
kubectl -n my-instance get secret jr2-instance -o jsonpath='{.data.JR2_INSTANCE_TOKEN}' | base64 -d
```

Type the token in the `Caller token` box. Push Enter. The badge after the box shows `live`, and the nav shows
`as token/instance`.

Click `triage` in the Fleet rail on the left. The center shows the Machine of `triage`, with its states and transitions.
Click the run in the rail. The Console lights the state of the run, `clarify`.

Click the `Attention` tab in the drawer on the right. It has one card for the Gate:

- The card starts with `⚑ clarify`, then `triage` and the first 8 characters of the run id.
- Under `question`, it shows the question of the Agent.
- Under `answer`, it has a form with the field `info *`. The `*` shows that the field is necessary.

Type this text in the `info` field:

```text
Spaces around the name show in the greeting. Trim the name.
```

Click `send`. The card disappears, and the run goes back to `triaging`. If the Agent asks one more question, a new card
shows it. Answer it in your own words, in the same way. When the Agent picks `accept`, the run ends. The `jr2 run` in
the first terminal prints the last status.

## What happened

You wrote a Machine with two waiting states. In `triaging`, a model chose the next state. In `clarify`, a person sent
the event that moved it. The Machine gave all of the transitions. The model chose only among the events of its state.
[Agents and Turns](../concepts/agents-and-turns.md) explains the Agent and its Turn.

The Menu of `triager` came from the transitions of `triaging`. You did not give the Agent a list of picks. A pick that
the state does not take moves nothing. [The Menu](../concepts/the-menu.md) explains what the Agent can pick, and
[ADR-0015](../reference/decisions/0015-authoring-surface-absorbs-the-mechanism.md) gives the reasons.

The Gate `clarify` was open only while the run was in its state. It took only `answer`. `jr2 send` and the Console sent
the same event to a Gate with the same name, through the same route. [Gates](../concepts/gates.md) explains who can
answer a Gate. [Answer a Gate](../guides/answer-a-gate.md) gives the other ways to answer one.

`triager` has `workspace: "none"`, so its Turns ran on the
[Instance Harness](../reference/glossary.md#instance-harness). No Sandbox started for the run.
[Architecture](../concepts/architecture.md) shows what runs where.

## Next

[An Agent in a Sandbox](an-agent-in-a-sandbox.md).
