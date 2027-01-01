---
title: Use a local model
description: Connect your Agents to a model on an OpenAI-compatible endpoint, with or without TLS and a key.
---

Connect your [Instance](../reference/glossary.md#instance) to a model that you serve yourself, on an OpenAI-compatible
endpoint such as vLLM or llama.cpp.

The example on this page serves Qwen3.6-35B-A3B as `qwen3.6-35b-a3b`, on port 8000, with a context window of 65536
tokens. The first part uses plain `http://` and no key. [Serve over TLS with a key](#serve-over-tls-with-a-key) adds TLS
and a key.

## Start the server

The server must obey three conditions:

- It serves the model under one name. An [Agent](../reference/glossary.md#agent) uses this name.
- It listens on an address that a pod can reach, such as the LAN address of your computer. `localhost` does not work
  from a pod. Thus the server listens on `0.0.0.0`. llama.cpp listens on its loopback address by default.
- It completes a tool call. `jr2 up` sends one tool call to the endpoint before it converges, and stops when it fails.

To install the server, see the install page of [llama.cpp](https://github.com/ggml-org/llama.cpp) or of
[vLLM](https://docs.vllm.ai). Then start one of them.

### llama.cpp

<<< @/examples/shared/local/llama-server.sh

`--jinja` lets the model call tools. `--temp 0.6` and `--presence-penalty 1.0` are the sampling settings for Qwen.
`-ctk q8_0 -ctv q8_0 -fa on` make the KV cache smaller, so that 65536 tokens fit in memory.

### vLLM

<<< @/examples/shared/local/vllm.sh

`--enable-auto-tool-choice` and `--tool-call-parser` let the model call tools.

## Add the provider

Add a `harness` entry to `jr2.config.ts`. It declares a custom provider with the id `local`:

<<< @/examples/shared/local/jr2.config.ts

Add the address of the endpoint to `.env`. Write the LAN address or the host name of the computer that runs the server
in place of `<address>`:

```sh
LOCAL_MODEL_URL=http://<address>:8000/v1
```

The fields of [`harness.provider`](../reference/config.md#harness-provider) do these things:

- `id` is the first part of each model name. An Agent names this model as `local/qwen3.6-35b-a3b`.
- `api` is the wire protocol. `"openai-completions"` is the only value.
- `baseUrl` is the endpoint. It changes from one computer to the next, so `jr2.config.ts` reads it from `.env`.
- `models` holds the token limits of each model, and its rates when you give them (below). Its key is the name that the
  endpoint gives for `GET /v1/models`.

Set `contextWindow` to the context of the server: `-c` for llama.cpp, `--max-model-len` for vLLM. A limit that nothing
sets is 0. Then [Compaction](../reference/glossary.md#compaction) has no context budget.

The endpoint needs no entry on the [Egress list](../reference/glossary.md#egress-list). The
[Harness](../reference/glossary.md#harness) is in a [Custodian](../reference/glossary.md#custodian), outside each
[Sandbox](../reference/glossary.md#sandbox), and the Custodian calls the model for it. The Egress list governs only
[Workspace code](../reference/glossary.md#workspace-code). The Custodian refuses a private address, such as a LAN
address, unless the config names that target exactly. `baseUrl` names it exactly, so the Custodian calls it. No code in
a Sandbox can reach the endpoint. An address is never an entry of an Egress list
([Workspaces](../concepts/workspaces.md#the-network-of-a-sandbox)).

## Give the model its rates

jr2 counts the tokens of each model call in the [Usage](../reference/glossary.md#usage) of the run, and the cost of the
tokens at the rates of the model. A model of the custom provider has no rates, so its cost is 0. To give it a cost, add
`rates` to the model in `models`, beside its token limits: `rates: { input: 0.2, output: 0.8 }`. Each rate is in US
dollars for each million tokens:

- `input` and `output`: the input tokens and the output tokens. They are necessary.
- `cacheRead` and `cacheWrite`: the tokens that the endpoint read from its cache and wrote to it. Each is 0 when you do
  not give it.

A rate is a number of 0 or more. `jr2 up` refuses another value, and names the key, such as
`harness.provider.models.qwen3.6-35b-a3b.rates.output`. `rates` is only for a model of `harness.provider`. A model of a
hosted provider costs what the model catalog of jr2 says, and `rates` does not change it. `jr2 status` prints the Usage
of a run: [Read what a run cost](watch-a-run.md#read-what-a-run-cost).

## Name the model in an Agent

An Agent names the model in the `model` field of its definition, as `<provider>/<modelId>`: `"local/qwen3.6-35b-a3b"`.
See [`agent()`](../reference/authoring-surface/agent.md) for the other fields of the definition.

## Run jr2 up

```sh
jr2 up
```

`jr2 up` starts a check pod in the cluster. The pod is made as a Custodian is made, and it calls out as a Custodian
does. It asks the endpoint for one tool call for each model, as a Turn asks:

<!-- output: not run -->

```text
…
provider: checking local/qwen4-35b-a3b, with no held key (harness.provider has no secret), through the check pod's proxy, as a Turn calls it
provider: the check pod has up to 5 min to start, then up to 6 min for its model
provider: the check pod is not running yet — proxy: PodInitializing
provider: the check pod is not running yet — check: PodInitializing
provider: local/qwen4-35b-a3b reachable, and it completed a tool call
…
```

This output is from an endpoint that serves Qwen4-35B-A3B, so it shows `local/qwen4-35b-a3b`. Your output shows
`local/qwen3.6-35b-a3b`.

While the check pod starts, `jr2 up` prints a `the check pod is not running yet` line for each change of its state. Your
output can have fewer of these lines, or more.

`jr2 up` checks each model of the provider that an Agent names. When no Agent names a model of the provider, it checks
nothing and prints this line:

```text
provider: http://<address>:8000/v1 configured, but no carried Agent names a "local/…" model — skipped
```

## Serve over TLS with a key

The server listens on `0.0.0.0`, so each device on your network can use it. A key stops this. The key is a Held secret.
The `harness` container of the Custodian holds only its [Stand-in](../reference/glossary.md#stand-in). The `proxy`
container of the Custodian holds the key, and puts it into the requests. The Custodian sends a key over TLS only, and
only to a DNS name: it checks the certificate of the endpoint against that name. Thus a key needs an `https://` endpoint
at a DNS name, and the cluster must trust its certificate. An endpoint with no key can be an address, with `http://` or
with `https://`.

### Make a key

Make a random key:

```sh
openssl rand -hex 32
```

Put the key in `.env`. Change the URL to `https://`, and write the DNS name of the computer that runs the server in
place of `<name>`. A pod must resolve the name, so use a name from the DNS server of your network, not a line in
`/etc/hosts`:

```sh
LOCAL_MODEL_URL=https://<name>:8000/v1
LOCAL_MODEL_API_KEY=<key>
```

### Make a CA and a certificate

`jr2 up` puts each file of the Instance folder into the [Assembly](../reference/glossary.md#assembly), which it
publishes to the [Orchestrator](../reference/glossary.md#orchestrator). It leaves out only `node_modules`, `.git`,
`.jr2`, `.npmrc`, `.env` and `.env.*`. Thus, do not put a private key in the Instance folder. These commands put the
keys in `~/local-model-certs`, and copy only the CA certificate into the Instance folder.

Run these commands in the Instance folder. Write the DNS name of `LOCAL_MODEL_URL` in place of each `<name>`:

<<< @/examples/guides/use-a-local-model/certs.sh

The commands make a CA (`ca.crt`) and a certificate for the server (`server.crt`), which the CA signs. The certificate
names the DNS name (`DNS:<name>`). A certificate for an address (`IP:<address>`) is correct only for an endpoint with no
key.

Commit `certs/ca.crt`, because a CA certificate is public. Keep `ca.key` and `server.key` in `~/local-model-certs`. If
the server runs on a different computer, copy `server.key` and `server.crt` to `~/local-model-certs` on that computer.
On that computer, set `LOCAL_MODEL_API_KEY` to the same key before you start the server.

### Start the server with TLS and the key

Stop the server that you started without TLS. The new server uses the same port.

Load `.env` into your shell, so that the server gets the key:

```sh
set -a && . ./.env && set +a
```

Then start the server with its certificate. The server reads the key from an environment variable, not from its command
line, so the process list does not show the key. For llama.cpp:

<<< @/examples/guides/use-a-local-model/llama-server.sh

For vLLM:

<<< @/examples/guides/use-a-local-model/vllm.sh

### Change the provider

Add the key to `secrets`. Name it in `harness.provider.secret`. Add `caBundle` to `harness`:

<<< @/examples/guides/use-a-local-model/jr2.config.ts

[`harness.provider.secret`](../reference/config.md#harness-provider-secret) makes the entry a
[Held secret](../reference/glossary.md#held-secret). With no `hosts` in the entry, `jr2 up` binds it to the host and
port of `baseUrl`, and the Custodian sends it to no other host. An entry with `valueFrom` in place of `value` reads the
key from a Secret of the cluster. The host is a DNS name: `jr2 up` refuses an address (see [Rules](#rules)).

[`harness.caBundle`](../reference/config.md#harness-cabundle) is a path to a PEM file, relative to the Instance folder.
`jr2 up` puts the file in the `jr2-ca` ConfigMap. The check of the endpoint and each Custodian trust it. An `https://`
endpoint whose certificate comes from a private CA needs `caBundle` also when it needs no key.

### Run jr2 up again

```sh
jr2 up
```

<!-- output: not run -->

```text
…
held secret LOCAL_MODEL_API_KEY → <name>:8000 (literal)
…
provider: checking local/qwen4-35b-a3b, through the check pod's proxy, which holds LOCAL_MODEL_API_KEY for <name>:8000
provider: the check pod has up to 5 min to start, then up to 6 min for its model
provider: the check pod is not running yet — proxy: PodInitializing
provider: the check pod is not running yet — check: PodInitializing
provider: local/qwen4-35b-a3b reachable, and it completed a tool call
…
```

This output is from an endpoint that serves Qwen4-35B-A3B, so it shows `local/qwen4-35b-a3b`. Your output shows
`local/qwen3.6-35b-a3b`.

The Custodian holds the key, and the endpoint is now an [Intercepted host](../reference/glossary.md#intercepted-host).

To change the key, edit `.env`. Then start the server again. Then run `jr2 up` again.

## Rules

`jr2 up` prints each refusal after `error: `.

- `jr2 up` stops when the check of the endpoint fails. The check pod asks the endpoint for one tool call for each model,
  as a Turn asks. It calls out as a Custodian does, so the key is held as in a Turn. The first line gives the error. The
  other lines are the usual causes:

  ```text
  provider preflight failed for model "<model>" against <host> (from the check pod, as a Turn calls it): <error>
    - localhost never works from a pod; use a LAN address
    - the model id must be exactly what the endpoint serves (vLLM: GET /v1/models)
    - vLLM needs --enable-auto-tool-choice and a matching --tool-call-parser
    - stop reason "length" means the model ran out of tokens before the call (a thinking model reasons first)
  ```

- When an Agent names a model of the provider, `jr2 up` refuses a key with an endpoint that is not `https://`:
  `harness.provider.baseUrl must be an https:// URL — the provider has a secret, <NAME>, and the Custodian carries TLS only (ADR-0059). Serve the endpoint over TLS (and name its CA in harness.caBundle), or drop harness.provider.secret for an endpoint that needs no key.`
- When an Agent names a model of the provider, `jr2 up` refuses a key with an endpoint at an address, before it builds
  or applies anything. Write the DNS name that the certificate of the endpoint names, or remove `secret`:
  `refusing: harness.provider.baseUrl: the Held secret <NAME> would go to <host>, which is an address. The Custodian binds a Held secret to a DNS name only, and checks that name against the certificate of the host. Serve it at a DNS name that its certificate names, or remove harness.provider.secret: an endpoint with no key can be an address (ADR-0059)`
- `jr2 up` refuses a `caBundle` that it cannot read:
  `harness.caBundle names "<path>" but <file> is not readable — the path is relative to the instance folder; commit the PEM bundle there (CA certs are public)`.
- `jr2 up` refuses a trust variable in `harness.env`, such as `NODE_EXTRA_CA_CERTS`. Put the CA in `caBundle`:
  `harness.env[<i>] sets <NAME>, a trust variable, which is jr2's own: the Harness trusts no CA, because each of its calls goes to the Custodian's proxy on the pod's loopback. Put a private CA in harness.caBundle (ADR-0059). Drop the entry.`
- `jr2 up` refuses a proxy variable in `harness.env`, such as `HTTPS_PROXY`:
  `harness.env[<i>] sets <NAME>, a proxy variable, and the Harness has no proxy: each call goes to the Custodian's proxy, which sends nothing on to another proxy (ADR-0059, ADR-0084). Drop the entry.`
- `jr2 up` warns about a key that nothing uses, for example when no Agent names a model of the provider:
  `warning: secrets[<i>] (<NAME>) is named by nothing; goes nowhere — no workspace() lists it, no Agent's provider reads it, no Effect or Hook names it, and no git.credentials entry does (ADR-0059, ADR-0068)`.
- `jr2 up` and `jr2 check` refuse a `secret` that is not in the `secrets` list. The text gives the entry to add:
  `<file> at harness.provider.secret: "<NAME>" is not an entry of secrets — add it: secrets: [{ name: "<NAME>", value: process.env.<NAME> }], or with valueFrom: { secretKeyRef: { name, key } } in place of value (ADR-0059)`.
- `jr2 up` refuses an `api` other than `"openai-completions"` before it builds or applies anything:
  `refusing: harness.provider.api is "<api>" — the Harness speaks: openai-completions (ADR-0018)`.
- `harness.provider.id` must not also be a key of `harness.catalog`. `jr2 up` refuses it:
  `harness.catalog.<id>: "<id>" is also harness.provider.id — a custom provider owns its own baseUrl; rename the custom provider or drop the catalog entry (ADR-0059)`.

## Read next

- [Secrets and trust](../concepts/secrets-and-trust.md): Held secrets, Stand-ins and the Custodian.
- [Connect a model](../get-started/connect-a-model.md): the tutorial step that adds this provider.
- [Use a hosted provider or a gateway](use-a-hosted-provider.md): a model from the model catalog.
- [`harness.provider`](../reference/config.md#harness-provider) and
  [`harness.caBundle`](../reference/config.md#harness-cabundle) in the `jr2.config.ts` Reference.
- [ADR-0018](../reference/decisions/0018-instance-agents-are-definitions-jr2-assembles-the-harness.md): an Agent names
  its model, and the config declares what the Harness can reach.
- [ADR-0019](../reference/decisions/0019-one-converging-command-against-the-current-context.md): `jr2 up` checks the
  endpoint from inside the cluster.
- [ADR-0020](../reference/decisions/0020-private-ca-trust-is-a-named-concept.md): `caBundle`.
- [ADR-0059](../reference/decisions/0059-a-harness-holds-stand-ins-and-the-custodian-holds-the-keys.md): the Custodian
  holds the key.
- [ADR-0084](../reference/decisions/0084-a-sandboxs-only-network-leads-to-the-custodian.md): the Egress list governs
  Workspace code only, and the calls of the Custodian need no entry.
