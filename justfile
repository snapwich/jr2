# jr2 dev loop. Run `just --list` to see recipes.
set shell := ["bash", "-uc"]

cluster := "jr2"
# The @dist tier's own kind cluster: made from the install page's kind config file, as a user makes it (see `e2e-dist-up`).
dist_cluster := "jr2-dist"

# install JS deps
install:
    pnpm install

# build all TS packages
build:
    pnpm -r build

# typecheck all TS packages
typecheck:
    pnpm -r typecheck

# run unit tests (node --test; mocks only, no infra)
test:
    pnpm -r --if-present test

# format the repo
format:
    pnpm format

# check formatting without writing (the pre-commit hook formats staged files for you)
format-check:
    pnpm format:check

# --- local cluster (requires kind and the cilium CLI) ---

# The CNI of each kind cluster that a recipe here makes (ADR-0010, ADR-0084): Cilium at this one version. Its kind
# config turns kind's own CNI (kindnet) off, because kindnet lets a new pod out for its first 0.6 to 0.8 s, before it
# enforces the pod's NetworkPolicy, so it does not hold the Fence, and `jr2 up` refuses it. Cilium 1.18 held the Fence
# from a pod's first packet, on runc and on Kata (ADR-0084). The release job installs the cilium CLI at a pinned
# version (.github/actions/kind-cluster).
cilium_version := "1.18.0"

# create the local kind cluster, with Cilium
kind-up:
    kind create cluster --config features/clusters/kind.yaml
    just _cilium jr2

# Install Cilium at `cilium_version` on the kind cluster `name`, which a recipe here made with kind's own CNI off, and
# wait until it is ready and each node is Ready. A second run finds Cilium at that version and only waits. It stops,
# and changes nothing, when the cluster runs kindnet (it was made with kind's own CNI, and a CNI is not changed under
# a live cluster: the user makes it again) or Cilium at another version. It writes the cluster's kubeconfig file
# `features/.tmp/kubeconfig-<name>`, as the tiers read it.
_cilium name:
    #!/usr/bin/env bash
    set -euo pipefail
    if ! command -v cilium >/dev/null; then
      echo "the cilium CLI is not on PATH: install it (https://github.com/cilium/cilium-cli/releases), then run this recipe again" >&2
      exit 1
    fi
    mkdir -p features/.tmp
    kc={{ justfile_directory() }}/features/.tmp/kubeconfig-{{ name }}
    kind export kubeconfig --name {{ name }} --kubeconfig "$kc" 2>/dev/null || { echo "there is no kind cluster {{ name }}" >&2; exit 1; }
    if command kubectl --kubeconfig "$kc" -n kube-system get daemonset kindnet >/dev/null 2>&1; then
      echo "the kind cluster {{ name }} was made with kind's own CNI (kindnet), which does not hold the Fence (ADR-0084), and this recipe does not change it: delete it (kind delete cluster --name {{ name }}) and run this recipe again, which makes it with Cilium" >&2
      exit 1
    fi
    image=$(command kubectl --kubeconfig "$kc" -n kube-system get daemonset cilium -o jsonpath='{.spec.template.spec.containers[0].image}' 2>/dev/null || true)
    if [ -z "$image" ]; then
      echo "cilium: installing v{{ cilium_version }} on {{ name }}"
      KUBECONFIG="$kc" cilium install --version {{ cilium_version }}
    elif [[ "$image" != *":v{{ cilium_version }}"* ]]; then
      echo "the kind cluster {{ name }} runs Cilium $image, not v{{ cilium_version }}, and this recipe does not change it: delete it (kind delete cluster --name {{ name }}) and run this recipe again" >&2
      exit 1
    fi
    KUBECONFIG="$kc" cilium status --wait --wait-duration 5m >/dev/null
    command kubectl --kubeconfig "$kc" wait --for=condition=Ready node --all --timeout=5m
    echo "cilium: v{{ cilium_version }} is ready on {{ name }}"

# delete the local kind cluster
kind-down:
    kind delete cluster --name {{ cluster }}

# --- kit images (docker) — SHORTCUTS for building one image by hand (ADR-0038) ---
#
# None of these is a prerequisite of anything. `jr2 up` run from this checkout builds every image it
# deploys, at content-addressed tags, and delivers them itself; the `:local` tags below exist only
# for poking at an image by hand, and nothing resolves them.

# ADR-0018: definitions are injected at pod start, so no per-instance Harness image exists.
# build the STOCK Harness image (what a real instance runs) and load it into kind
harness-image:
    docker build -f images/harness/Dockerfile -t jr2-harness:local .
    kind load docker-image jr2-harness:local --name {{ cluster }}

# ADR-0069: the Orchestrator is a Kit image too. It holds no Instance: `jr2 up` publishes the Assembly.
# build the Orchestrator Kit image and load it into kind
orchestrator-image:
    docker build -f images/orchestrator/Dockerfile -t jr2-orchestrator:local .
    kind load docker-image jr2-orchestrator:local --name {{ cluster }}

# --- kind e2e tier (ADR-0010; requires docker + kind) ---

# A kind cluster with no image and no Instance in it (ADR-0038): `jr2 up` from this checkout builds
# and `kind load`s every Kit image it deploys (the Orchestrator, the operator, the harness, proxy and effector of a
# Custodian, the guest agent, the stock Sandbox Image, the Repo cache and the Docker daemon) and the Instance's
# Sandbox Images. Pre-loading a `:local` tag here would be exactly the invisible-stale-image bug that deletes.
# `jr2 up` writes nothing on a node: the Fence is the namespace's NetworkPolicies, which the cluster's CNI enforces
# (ADR-0084). The CNI is Cilium at `cilium_version`, which this recipe installs (`_cilium`) before anything else runs
# there: features/clusters/kind.yaml turns kindnet off, which does not hold the Fence. `jr2 up` installs no Kata
# (ADR-0085): this recipe runs `jr2 cluster init` of this checkout one time, which installs Kata with jr2's handler on
# each node with KVM, so the tier runs in the VM case (ADR-0010). Its node read and its trial pod run the operator
# image: from this checkout, `jr2 cluster init` builds that image and `kind load`s it as `jr2 up` does, and never pulls
# the published tag of the checkout's version, which is not the checkout's code (ADR-0038). A second run finds Cilium
# and the Kata and changes nothing.
# features/clusters/kind.yaml holds the two node settings that Kata needs on a kind node. `config` is the kind config
# file: the release job gives features/clusters/kind-runner.yaml, two nodes with those settings, because one node of a
# 4-vCPU runner cannot place the tier's largest scenario (that file has the arithmetic). An existing cluster of this
# name is kept as it is, whatever `config` says, and one that runs kindnet stops the recipe before it changes anything.
# Nothing is instance-bound to the cluster (ADR-0019): each worker of the @kind tier `jr2 up`s into a fresh namespace,
# operator included, and its scenarios share that Instance (ADR-0010).
e2e-kind-up config="features/clusters/kind.yaml":
    kind get clusters | grep -qxF {{ cluster }} || kind create cluster --config {{ config }} --name {{ cluster }}
    just _cilium {{ cluster }}
    node packages/cli/bin/jr2.js cluster init --yes --context kind-{{ cluster }}
    @echo "now: \`just e2e-kind\`"

# A kind cluster whose node has no KVM (features/clusters/kind-nokvm.yaml), for the node's-kernel case of ADR-0085: no
# `jr2 cluster init` runs there, and each Sandbox shares the node's kernel. Its CNI is Cilium, as on the tier's cluster
# (`_cilium`). Its own name and kubeconfig file, so it can stand beside the tier's cluster. The node's /dev/kvm is the empty regular file tmp/jr2-nokvm-kvm of this checkout,
# mounted read-only: never a device of the host (features/clusters/kind-nokvm.yaml says why).
e2e-kind-nokvm-up:
    mkdir -p features/.tmp tmp
    test -f tmp/jr2-nokvm-kvm || touch tmp/jr2-nokvm-kvm
    kind get clusters | grep -qxF jr2-nokvm || kind create cluster --config features/clusters/kind-nokvm.yaml --name jr2-nokvm --kubeconfig features/.tmp/kubeconfig-jr2-nokvm
    just _cilium jr2-nokvm

# run the kind e2e tier on the no-KVM cluster (needs `just e2e-kind-nokvm-up`): each Sandbox shares the node's kernel,
# and the last line names the case.
e2e-kind-nokvm parallel="":
    kind export kubeconfig --name jr2-nokvm --kubeconfig features/.tmp/kubeconfig-jr2-nokvm
    KUBECONFIG={{ justfile_directory() }}/features/.tmp/kubeconfig-jr2-nokvm pnpm --filter @jr2/e2e test:e2e:kind-nokvm {{ if parallel != "" { "--parallel " + parallel } else { "" } }}; rc=$?; just _isolation jr2-nokvm; exit $rc

# delete the no-KVM kind cluster
e2e-kind-nokvm-down:
    kind delete cluster --name jr2-nokvm --kubeconfig features/.tmp/kubeconfig-jr2-nokvm

# run the kind e2e tier (needs `just e2e-kind-up`). The tier addresses the kind cluster by its own
# exported kubeconfig, never the shell's current context: `jr2 up` converges whatever `kubectl`
# points at (ADR-0019), and a shell pointed at a real cluster would otherwise fail every scenario
# at "is serving" — or worse, converge into it. The file is one per cluster
# (`features/.tmp/kubeconfig-<cluster>`): `kind export kubeconfig` merges into its file and sets
# that file's current context, and each `jr2` call reads the current context again. With one
# shared file, a recipe started on jr2-b moves a run on jr2-c from the same checkout to jr2-b in
# the middle of its run.
#
# `parallel` is the worker count, and it is a property of the HOST, not the tier: the profile's
# default (4, features/cucumber.json) is measured on a dev box. The requests are the kit's, sized for a real cluster,
# and are not lowered for a runner (ADR-0060). A scenario's control pods ask 900m (Orchestrator 500m, the Instance
# Custodian 350m, the Repo cache 50m). Each Workspace asks its Custodian pod's 150m (`harness` 100m, `proxy` and
# `effector` 25m each), its Size (500m, features/kind-instance/jr2.config.ts) and, on Kata (ADR-0085), the
# RuntimeClass's 250m overhead: 900m. A 4-vCPU hosted runner's node allocates 4,000m, and its system pods with
# Cilium and jr2's operator ask 1,000m (measured on a kind node). So one scenario with one Workspace asks 1,800m, and
# two scenarios at once do not fit: the release job passes 1 (v0.4.0's run of four workers: every Sandbox Pending,
# `0/1 nodes are available: 1 Insufficient cpu`). One scenario does not fit one node either: the nested Workflows
# state a Size of 200m cpu (workflows/_nested.ts), so a Workspace of theirs asks 600m, and two Pool workers' nested
# Workspaces, four at once, ask 2,400m, the scenario 3,300m, more than the 3,000m that one node has left. So the
# release job's cluster has two nodes, and both take pods (features/clusters/kind-runner.yaml): each node is a container
# on the runner and reports its 4 cpu, so the two place 8,000m, about 6,900m beside the system pods.
#
# `shard` (`<i>/<n>`, from 1) runs every n-th scenario of the tier, starting at the i-th: cucumber's
# own `--shard`. The release job runs the tier as eight shards on eight runners, each with its own
# cluster and one worker, because two workers on one runner took 37 minutes (v0.5.0) and Kata leaves room for only
# one worker on a runner. The n shards together run every scenario once.
#
# The tier converges two Instances: the kind instance, and the `@docker` scenarios' Instance with Docker access
# (features/docker-instance). Each converge sweeps the node's images that no live root names, so two Instances that
# converge at once take each other's images between a `kind load` and the image map (ADR-0039). So the `@docker`
# scenarios run in a second run (the `kind-docker` profile) after the first ends, and the recipe fails when either run
# fails. A shard of that run with no scenario makes cucumber's parallel coordinator wait forever (see
# `e2e-kind-warm`), so the second run is not sharded: the first shard runs all of it, and the n shards together still
# run every scenario once.
e2e-kind parallel="" shard="":
    mkdir -p features/.tmp && kind export kubeconfig --name {{ cluster }} --kubeconfig features/.tmp/kubeconfig-{{ cluster }}
    rm -f features/.tmp/kind-run.ndjson features/.tmp/kind-docker-run.ndjson
    KUBECONFIG={{ justfile_directory() }}/features/.tmp/kubeconfig-{{ cluster }} pnpm --filter @jr2/e2e test:e2e:kind --format message:.tmp/kind-run.ndjson {{ if parallel != "" { "--parallel " + parallel } else { "" } }} {{ if shard != "" { "--shard " + shard } else { "" } }}; rc=$?; case "{{ shard }}" in ""|1/*) KUBECONFIG={{ justfile_directory() }}/features/.tmp/kubeconfig-{{ cluster }} pnpm --filter @jr2/e2e test:e2e:kind-docker --format message:.tmp/kind-docker-run.ndjson {{ if parallel != "" { "--parallel " + parallel } else { "" } }} || { [ $rc -ne 0 ] || rc=1; } ;; esac; just _isolation {{ cluster }}; [ -n "{{ shard }}" ] || node features/lib/kind-budget.ts features/.tmp/kind-run.ndjson features/.tmp/kind-docker-run.ndjson || true; exit $rc

# The cluster is addressed by its own exported kubeconfig, as `e2e-kind` does. Six scenarios, one at a time.
# run the prototype of the v1 data plane (features/proto.feature; needs `just e2e-kind-up`)
e2e-proto:
    mkdir -p features/.tmp && kind export kubeconfig --name {{ cluster }} --kubeconfig features/.tmp/kubeconfig-{{ cluster }}
    KUBECONFIG={{ justfile_directory() }}/features/.tmp/kubeconfig-{{ cluster }} pnpm --filter @jr2/e2e test:e2e:proto; rc=$?; just _isolation {{ cluster }}; exit $rc

# Print the Isolation case that the tier's converges found on the cluster (ADR-0085), so that a run on a host with no
# KVM never reads as a run on Kata: jr2's RuntimeClass and the nodes where kata-deploy installed Kata. With
# `require=kata` it also fails in the node's-kernel case.
_isolation name require="":
    #!/usr/bin/env bash
    kc={{ justfile_directory() }}/features/.tmp/kubeconfig-{{ name }}
    nodes=$(command kubectl --kubeconfig "$kc" get nodes -l katacontainers.io/kata-runtime=true -o name 2>/dev/null | sed 's|node/||' | tr '\n' ' ')
    if command kubectl --kubeconfig "$kc" get runtimeclass kata-jr2 >/dev/null 2>&1 && [ -n "$nodes" ]; then
      echo "isolation of this run: a kernel of its own where a Sandbox node has jr2's Kata ($nodes)"
    else
      echo "isolation of this run: the node's kernel (no Sandbox node has jr2's Kata)"
      if [ "{{ require }}" = kata ]; then
        echo "this run must run each Sandbox on Kata, and no Sandbox node of {{ name }} has jr2's Kata (ADR-0085): read the first converge's output" >&2
        exit 1
      fi
    fi

# fail unless the tier's cluster runs each Sandbox on jr2's Kata (the release job runs it after its warm converge)
e2e-kind-require-kata:
    just _isolation {{ cluster }} kata

# Run only the scenarios whose name matches a regular expression, for a change to one area (AGENTS.md, "Which tests to
# run, and when to ask"). `profile` is `kind-docker` for a `@docker` scenario. A name that matches nothing fails: a run
# of no scenario is not a pass. That check is serial, because cucumber's parallel mode never ends with no scenario to run.
e2e-kind-only name profile="kind":
    mkdir -p features/.tmp && kind export kubeconfig --name {{ cluster }} --kubeconfig features/.tmp/kubeconfig-{{ cluster }}
    cd features && npx cucumber-js --profile {{ profile }} --parallel 0 --dry-run --name {{ quote(name) }} | grep -qE '^[1-9][0-9]* scenario' || { echo "no scenario of the profile {{ profile }} matches" >&2; exit 1; }
    KUBECONFIG={{ justfile_directory() }}/features/.tmp/kubeconfig-{{ cluster }} pnpm --filter @jr2/e2e exec cucumber-js --profile {{ profile }} --name {{ quote(name) }}; rc=$?; just _isolation {{ cluster }}; exit $rc

# A COLD host builds every image the tier deploys four times over: the tier runs four workers, and
# the first scenario of each converges its own namespace from nothing — Harness, operator,
# Orchestrator, Sandbox Image — with no cross-process lock on a build, so four identical cold builds
# contend for the same cores and the first step of all four scenarios can pass its bound (measured
# on a 4-core hosted runner, at a bound of 10 minutes: every worker's first scenario timed out,
# everything after passed on the warm cache). A maintainer's box is warm from the last run; a runner never is. So
# ONE scenario first, serially: it spends every build once (ADR-0041 — a build the host holds is
# not spent again), and the parallel tier that follows finds them. Any scenario that converges
# and provisions a Sandbox would do; the first Rule's is the one that changes least.
#
# Not folded into `e2e-kind`: a warm box pays a scenario's run time for nothing, and this recipe
# names the cold case — the release job calls it, a cold box may.
#
# The scenario is picked by NAME, not `kind.feature:<line>`: an edit above it moves the line, and a
# line that names no scenario selects nothing. `--parallel 0` runs it in-process — cucumber's
# parallel coordinator given zero scenarios starts no worker and waits forever, which is how the
# v0.3.0 release job sat in this step until its timeout.
#
# `instance=docker` warms the Instance with Docker access (features/docker-instance) the same way, with
# a scenario of the `kind-docker` profile: its converge builds the daemon's Kit image `jr2-dockerd` and
# the tier's Sandbox Image with the docker CLI, which no converge of the kind instance builds. The
# release job runs it in the shard that runs the `@docker` scenarios (the first), before the tier, so
# that the first `@docker` scenario does not build both inside its bound. A converge of the kind
# instance later sweeps those images from the node AND from the host's docker, because no live
# Instance names them then (one keep set for both, ADR-0039), so the first `@docker` converge builds
# them again from BuildKit's cache, which no sweep touches, and loads them. The warm still saves the
# pulls of their base images and the cold build.
e2e-kind-warm instance="kind":
    mkdir -p features/.tmp && kind export kubeconfig --name {{ cluster }} --kubeconfig features/.tmp/kubeconfig-{{ cluster }}
    KUBECONFIG={{ justfile_directory() }}/features/.tmp/kubeconfig-{{ cluster }} pnpm --filter @jr2/e2e exec cucumber-js {{ if instance == "docker" { "--profile kind-docker --parallel 0 --name '^a container writes into the Worktree as root of the guest, the Agent changes the file, and a published port answers$'" } else { "--profile kind --parallel 0 --name '^the body works in a real worktree, and its Sandbox is reaped when it finishes$'" } }}

# render the operator install manifest shipped inside the npm package (ADR-0019; check in the result)
operator-manifest:
    kubectl kustomize packages/operator/config/default > packages/cli/manifests/operator.yaml

# render the kata-deploy manifest shipped inside the npm package (ADR-0085; needs helm, docker buildx, and python3
# with PyYAML; check in the result). The chart is the public kata-deploy 4.3.1 release;
# packages/cli/manifests-src/kata/render.py splits the render by Helm hook, pins each image to its digest and adds jr2's
# annotation. An image that the shipped manifest pins keeps its digest; `just kata-manifest refresh=1` reads each digest
# from its registry again.
kata-manifest refresh="":
    helm template kata-deploy oci://ghcr.io/kata-containers/kata-deploy-charts/kata-deploy --version 4.3.1 -n kube-system -f packages/cli/manifests-src/kata/values.yaml | python3 -I packages/cli/manifests-src/kata/render.py packages/cli/manifests-src/kata/values.yaml packages/cli/manifests/kata/kata-deploy.json {{ if refresh == "" { "" } else { "--refresh" } }} > packages/cli/manifests/kata/kata-deploy.json.new
    mv packages/cli/manifests/kata/kata-deploy.json.new packages/cli/manifests/kata/kata-deploy.json

# render the agent-sandbox manifest shipped inside the npm package from the core manifest of its pinned release (ADR-0001, ADR-0019; check in the result)
agent-sandbox-manifest version="v1.0.12":
    curl -fsSL https://github.com/kubernetes-sigs/agent-sandbox/releases/download/{{ version }}/sandbox.yaml | python3 -I packages/cli/manifests-src/agent-sandbox/render.py {{ version }} > packages/cli/manifests/agent-sandbox/agent-sandbox.json.new
    mv packages/cli/manifests/agent-sandbox/agent-sandbox.json.new packages/cli/manifests/agent-sandbox/agent-sandbox.json

# write the Orchestrator's MODEL_KEYS from pi-ai's data at the pin (ADR-0059; run at each pi bump, check in the result)
model-keys:
    node packages/harness/scripts/model-keys.ts packages/orchestrator/src/model-keys.generated.ts

# write the Orchestrator's GUEST_CATALOG (the models of pi's catalog on Anthropic Messages) from pi-ai's data at the pin (ADR-0086; run at each pi bump, check in the result)
guest-catalog:
    node packages/harness/scripts/guest-catalog.ts packages/orchestrator/src/guest-catalog.generated.ts

# write the Go and the JavaScript code of the guest protocol from proto/ (ADR-0088; needs go; check in the result)
guest-protocol:
    rm -rf packages/custodian/internal/guestpb packages/harness/src/guestpb
    pnpm exec buf generate proto --template proto/buf.gen.yaml

# build the operator controller image by hand and load it into kind (a shortcut, not a prerequisite)
operator-image:
    docker build -f images/operator/Dockerfile -t jr2-operator:local packages/operator
    kind load docker-image jr2-operator:local --name {{ cluster }}

# --- the Kit images at their PUBLISHED names (ADR-0044; requires docker + buildx) ---
#
# The checkout arm of ADR-0044, and NOT a `jr2 up` shortcut like the recipes above: these are the
# real published tags (`<registry>/jr2-<x>:<kitversion>`), the ones an INSTALLED kit deploys and
# never builds. This is how the canonical home gets its images at release —
#
#     just kit-push ghcr.io/snapwich
#
# — and how a self-host or a dev-loop registry gets images the home does not have yet. Multi-arch by
# default because a mirror (`jr2 kit push`) copies whatever it finds, deficiencies included; a caller
# who knows its target's architecture passes one platform and skips qemu.

# build the Kit images multi-arch and push them at their published names
kit-push registry platforms="linux/amd64,linux/arm64":
    scripts/kit-push.sh {{ registry }} {{ platforms }}

# --- operator (requires kubebuilder; see packages/operator/README.md) ---

# install the Repo CRD into the current kube context
operator-install:
    cd packages/operator && make install

# run the operator against the current kube context (foreground)
operator-run:
    cd packages/operator && make run

# run the operator test suite (envtest + fake-client unit tests)
operator-test:
    cd packages/operator && make test

# --- the Custodian (ADR-0068; requires go) ---
#
# The Go module of the Effector, the guest agent (jr2-guest) and the proxy (jr2-proxy). Its tests are loopback only.

# run the tests of packages/custodian
custodian-test:
    cd packages/custodian && make test

# lint packages/custodian (golangci-lint, the operator's version)
custodian-lint:
    cd packages/custodian && make lint

# --- the manual release loop (ADR-0043/0044; requires docker + kind, and network every run) ---
#
# EVERY run, not just the first: the npm registry's storage is wiped on each `up` — that wipe is what
# lets the version `main` carries republish without stamping another — so verdaccio's uplink cache
# is cold again and the whole dependency tree resolves through npmjs.
#
# The kit as a USER gets it: packages resolved from a registry, Kit images PULLED from a registry,
# the `jr2` binary installed globally, an instance folder that lives nowhere near this checkout. Only
# the two registries are local — the same rule ADR-0038 applies to the model provider — so installed
# mode, the branch every other tier skips, is the branch that runs. `dist-up` leaves both registries
# and the throwaway global install standing so a developer can play; `dist-down` puts both ports
# back. The @dist e2e tier drives this same loop unattended.

# Outside the checkout, and that is load-bearing: the installed CLI decides checkout vs installed
# mode by walking up from its own real path, so a global prefix under the kit root would run the
# very mode this loop exists to skip (ADR-0043; scripts/dist-publish.sh refuses it outright).
dist_dir := env_var_or_default("TMPDIR", "/tmp") / "jr2-dist"

# the kind cluster for `dist-up` and for the walk of the output blocks: the install page's kind config file and the registry patch, then Cilium, as the install page tells; it refuses when the cluster exists
dist-kind-up: (_install-page-kind-config "features/.tmp/kind-" + cluster + "-installed.yaml")
    kind create cluster --config features/.tmp/kind-{{ cluster }}-installed.yaml --name {{ cluster }}
    just _cilium {{ cluster }}

# publish the kit locally, push its images at the published tags, install the CLI globally
dist-up:
    #!/usr/bin/env bash
    set -euo pipefail
    scripts/dist-registry.sh up
    # The stand-in Kit image home (ADR-0044). Up BEFORE the publish, which pushes into it.
    scripts/dist-image-registry.sh up
    # The publish, the Kit images, and the global install are a SCRIPT because the @dist e2e tier
    # runs the identical bring-up unattended — the two faces of one loop cannot drift.
    scripts/dist-publish.sh
    ver="$(node -p 'require("./packages/orchestrator/package.json").version')"
    # Both addresses ASKED of their scripts: each port has one owner (ADR-0055 retired the manifest
    # line that used to fix the npm one).
    registry="$(scripts/dist-registry.sh address)"
    kit_registry="$(scripts/dist-image-registry.sh address)"

    cat <<MSG

    @jr2/cli v$ver is installed. Put it on PATH:

      export PATH="{{ dist_dir }}/npm-global/bin:\$PATH"

    Then live like a user — outside this checkout, outside any git repo:

      jr2 init /tmp/demo && cd /tmp/demo
      npm install --registry $registry
      # an installed kit BUILDS no Kit image — it pulls the published tags, so point the cluster at
      # the loop's stand-in home instead of ghcr.io/snapwich (ADR-0044):
      #   kitRegistry: process.env.JR2_KIT_REGISTRY  →  jr2.config.ts
      #   JR2_KIT_REGISTRY=$kit_registry             →  .env
      jr2 up

    \`just dist-down\` stops both registries.
    MSG

# The loop's third face, and the only one that reaches a real (non-kind) cluster today: installed
# mode deploys kit refs that carry no registry prefix (ADR-0038, deferred), so a real cluster cannot
# pull them — but a checkout `jr2` builds every image it deploys and prefixes it. What that binary
# cannot do is conjure `@jr2/*` for an instance outside this workspace, whose bundle is a frozen
# install from its own lockfile (ADR-0043). So: publish, and let the checkout do the rest. No Kit
# images and no global install — those are the installed kit's half, and this face has no installed
# kit in it.
#
# The registry STAYS UP for the whole loop, not just the install: the lockfile `npm install` writes
# resolves every package — not only `@jr2/*` — to this registry, and the bundle's `npm ci` reads
# those URLs back on every `jr2 up`.

# publish the kit locally and stop — for a CHECKOUT `jr2` driving a STANDALONE instance
dist-packages:
    #!/usr/bin/env bash
    set -euo pipefail
    scripts/dist-registry.sh up
    scripts/dist-publish.sh --packages-only
    registry="$(scripts/dist-registry.sh address)"

    cat <<MSG

    Live like a user, outside this checkout, with the CHECKOUT binary:

      node {{ justfile_directory() }}/packages/cli/bin/jr2.js init /tmp/demo && cd /tmp/demo
      npm install --registry $registry
      # a non-kind cluster needs a registry it can pull from — the scaffold names none:
      #   registry: "registry.example.com"  →  jr2.config.ts
      node {{ justfile_directory() }}/packages/cli/bin/jr2.js up --context <ctx>

    Re-running this recipe WIPES the registry and republishes, so an instance installed against
    the previous run must \`npm install\` again — its lockfile records the old tarballs' integrity.

    \`just dist-down\` stops the registry — after the last \`jr2 up\`, not after the install.
    MSG

# stop the loop's registries (the throwaway global install stays; it is inert without them)
dist-down:
    #!/usr/bin/env bash
    # Not `set -e`: a registry that refuses to stop must not leave the OTHER one standing — each
    # port is freed independently, and the recipe still fails if either did.
    set -uo pipefail
    rc=0
    scripts/dist-registry.sh down || rc=$?
    scripts/dist-image-registry.sh down || rc=$?
    exit $rc

# --- the @dist e2e tier (ADR-0043/0044; the same loop, unattended) ---
#
# The only setup a human owes it is a cluster: the tier's own suite fixture stands up both
# registries, publishes the kit, pushes the Kit images at their published tags, and installs the
# `jr2` binary into a throwaway prefix — once per suite run, in a temp dir of its own, so it borrows
# no state from `dist-up` and leaves none behind. The PORTS are the exception, because both faces
# default to the same two: the tier refuses to start while a manual loop holds them
# (`just dist-down`).
#
# The cluster is the tier's own, `jr2-dist`: a one-node kind cluster made from the kind config file
# that the install page gives (docs/site/examples/get-started/install/kind-jr2.yaml), as a user makes
# it. That file turns kind's own CNI off, so the recipe installs Cilium (`_cilium`), as the install page
# tells the user to (ADR-0084). It installs no Kata and runs no `jr2 cluster init`: no scenario of the
# tier has a Sandbox. The recipe adds one patch to that file, and only for the stand-in
# registry: it tells containerd that per-registry config exists (ADR-0044), which is what lets the
# fixture point the node at its own registry; a cluster created without it is refused by name at
# bring-up, not diagnosed later as a pull failure. The cluster is made fresh, so `e2e-dist-up`
# deletes one that a run left; `e2e-dist-down` deletes it.

# write the install page's kind config file to `out`, with the one patch that the stand-in Kit image registry needs
_install-page-kind-config out:
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p "$(dirname '{{ out }}')"
    config=docs/site/examples/get-started/install/kind-jr2.yaml
    # The patch is one more item of the file's last key; a file whose last key is another one is refused, not mended.
    if [ "$(grep -E '^[A-Za-z]' "$config" | tail -1)" != "containerdConfigPatches:" ]; then
      echo "$config no longer ends with containerdConfigPatches: change _install-page-kind-config to add the registry patch there" >&2
      exit 1
    fi
    { cat "$config"; printf '%s\n' '  - |-' '    [plugins."io.containerd.grpc.v1.cri".registry]' '      config_path = "/etc/containerd/certs.d"'; } > '{{ out }}'

# a fresh kind cluster for the @dist tier from the install page's kind config file, with Cilium and no image in it
e2e-dist-up: (_install-page-kind-config "features/.tmp/kind-" + dist_cluster + ".yaml")
    #!/usr/bin/env bash
    set -euo pipefail
    kind delete cluster --name {{ dist_cluster }} --kubeconfig features/.tmp/kubeconfig-{{ dist_cluster }}
    kind create cluster --config features/.tmp/kind-{{ dist_cluster }}.yaml --name {{ dist_cluster }} --kubeconfig features/.tmp/kubeconfig-{{ dist_cluster }}
    just _cilium {{ dist_cluster }}
    echo "now: \`just e2e-dist\`, then \`just e2e-dist-down\`"

# run the @dist e2e tier (needs `just e2e-dist-up`, and network on every run — the storage is wiped)
e2e-dist:
    mkdir -p features/.tmp && kind export kubeconfig --name {{ dist_cluster }} --kubeconfig features/.tmp/kubeconfig-{{ dist_cluster }}
    KUBECONFIG={{ justfile_directory() }}/features/.tmp/kubeconfig-{{ dist_cluster }} pnpm --filter @jr2/e2e test:e2e:dist

# delete the @dist tier's kind cluster
e2e-dist-down:
    kind delete cluster --name {{ dist_cluster }} --kubeconfig features/.tmp/kubeconfig-{{ dist_cluster }}

# --- @model e2e tier (ADR-0066; requires docker + kind + a model endpoint) ---
#
# The @kind tier with the last fake removed: the same cluster (`just e2e-kind-up`), and
# behind each scenario's Custodian a REAL model endpoint, named by a profile in
# `features/model-endpoints/<name>.json` and selected with `JR2_MODEL_ENDPOINT` (default
# `homelab`); the key, if the endpoint wants one, rides `JR2_MODEL_API_KEY` alone. Not in CI and
# not in `pnpm -r test`: it is nondeterministic by nature, and it is run by whoever changed what
# the model reads — the Briefing, the Menu, the Working tools, Compaction, the notices, the pi pin
# — before calling the change done. The endpoint is PROBED first, from this host, so the recipe
# can always be invoked: with nothing answering it says `skipped:` and exits 0, never silently.
# Reachability from the PODS is `jr2 up`'s own provider preflight, per scenario, for every profile.
# It checks each model from a check pod. So a pod with no egress to the API fails the converge at
# the check pod (ADR-0019, ADR-0066).

# The profile's `workers` is how many scenarios run at once, passed to cucumber as `--parallel`
# when it is above 1; its `parallel` is how many trials each claim keeps in flight. So `workers` ×
# `parallel` runs are in flight, and the product must stay within what the endpoint serves (the
# home-lab vLLM serves 16 streams) and what the host holds (about 0.9 CPU and 2.4 GiB a scenario,
# plus 0.9 CPU and 2.4 GiB a Sandbox trial in flight: its Size, its Custodian and, on Kata, its VM's overhead; a 16 CPU, 45 GB host that three kind clusters
# share). Like `e2e-kind`'s `parallel`, it is a property of the endpoint and the host, so it lives
# in the profile, not in `cucumber.json`.
#
# `JR2_MODEL_SUITE` names this run to the lock on `features/model-instance/`
# (`features/lib/model-lock.ts`): the workers of this run share it, and a second run in this
# checkout fails at once, whatever its profile. Two runs at once need two worktrees.
#
# `JR2_MODEL_GUEST_HARNESS=claude-code` runs the guest harness axis (ADR-0086,
# `features/lib/model-guest.ts`): the scenarios tagged `@claude-code`, with Claude Code as the guest
# harness of their seats, keyed `<id>--<model>+claude-code` apart from jr2's engine. A guest harness needs
# Anthropic Messages, so on another profile the recipe says `skipped:` and exits 0 before the probe.
#
# run the @model e2e tier against the selected endpoint profile (needs `just e2e-kind-up`)
e2e-model: (_e2e-model "model")

# A COLD host builds every image the tier deploys once per worker, as `e2e-kind-warm` says of the
# @kind tier. So one converge first, serially, with no trial (`features/model-warm.feature`): it
# spends every build once (ADR-0041), and the workers that follow find them. The same probe and the
# same profile as `e2e-model`, because `jr2 up`'s provider preflight needs the endpoint. Not folded
# into `e2e-model`: a warm host pays a converge for nothing.
#
# build the @model tier's images once, serially, before a cold host runs it with several workers
e2e-model-warm: (_e2e-model "model-warm")

_e2e-model cucumber_profile:
    #!/usr/bin/env bash
    set -euo pipefail
    name="${JR2_MODEL_ENDPOINT:-homelab}"
    profile="features/model-endpoints/${name}.json"
    [ -f "$profile" ] || { echo "error: no endpoint profile ${profile} (JR2_MODEL_ENDPOINT=${name})" >&2; exit 1; }
    # The guest harness axis (ADR-0086): a name that is no guest harness stops here (exit 2), and a
    # profile that is not on Anthropic Messages skips the tier, before anything starts.
    guest_skip=$(node features/lib/model-guest.ts skip --profile "$profile" --name "$name")
    if [ -n "$guest_skip" ]; then echo "$guest_skip"; exit 0; fi
    read -r api base workers key < <(node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(p.api, p.baseUrl.replace(/\/+$/,""), p.workers ?? 1, p.key ?? "")' "$profile")
    [[ "$workers" =~ ^[1-9][0-9]*$ ]] || { echo "error: profile ${name} has workers ${workers}; it must be a whole number of 1 or more" >&2; exit 1; }
    # A catalog-provider profile (`key`) cannot answer without its key: say which variable is unset.
    if [ -n "$key" ] && [ -z "${JR2_MODEL_API_KEY:-}" ]; then
        echo "skipped: JR2_MODEL_API_KEY is not set, and profile ${name} needs it (${key}) — the @model tier did not run"
        exit 0
    fi
    # The probe lists the models, the way each api does: Anthropic's base has no `/v1` and wants
    # `x-api-key` with a version, an OpenAI-compatible base ends in `/v1` and takes a bearer. The key
    # goes to curl on a pipe, never in its argv (ADR-0066: env alone).
    case "$api" in
        anthropic-messages) url="${base}/v1/models"; headers="anthropic-version: 2023-06-01"$'\n'"x-api-key: ${JR2_MODEL_API_KEY:-}" ;;
        *) url="${base}/models"; headers="${JR2_MODEL_API_KEY:+Authorization: Bearer ${JR2_MODEL_API_KEY}}" ;;
    esac
    # `000` is no answer at all (curl failed to connect); another status is a refusal, printed.
    code=$(curl -s --max-time 10 -H @<(printf '%s\n' "$headers") "$url" -o /dev/null -w '%{http_code}' || true)
    if [ "${code:-000}" = "000" ]; then
        echo "skipped: no model endpoint at ${base} (profile ${name}) — the @model tier did not run"
        exit 0
    fi
    if [ "${code:0:1}" != "2" ]; then
        echo "skipped: the model endpoint at ${base} answered HTTP ${code} (profile ${name}) — the @model tier did not run"
        exit 0
    fi
    # The warm runs its one scenario in-process; the tier runs `workers` at once.
    parallel=()
    if [ "{{ cucumber_profile }}" = "model" ] && [ "$workers" -gt 1 ]; then parallel=(--parallel "$workers"); fi
    # On the guest harness axis the tier runs only the scenarios tagged for it; the warm has none.
    tags=()
    if [ "{{ cucumber_profile }}" = "model" ] && [ -n "${JR2_MODEL_GUEST_HARNESS:-}" ]; then tags=(--tags "@${JR2_MODEL_GUEST_HARNESS}"); fi
    mkdir -p features/.tmp && kind export kubeconfig --name {{ cluster }} --kubeconfig features/.tmp/kubeconfig-{{ cluster }}
    # The verdict rolls a run into the window only from one clean commit (ADR-0066): read it now,
    # and the verdict checks that HEAD did not move and the tree stayed clean.
    suite="$$-$(date +%s)"
    commit=$(git rev-parse HEAD)
    clean=$([ -z "$(git status --porcelain)" ] && echo 1 || echo 0)
    status=0
    KUBECONFIG={{ justfile_directory() }}/features/.tmp/kubeconfig-{{ cluster }} JR2_MODEL_ENDPOINT="$name" JR2_MODEL_SUITE="$suite" \
        pnpm --filter @jr2/e2e exec cucumber-js --profile {{ cucumber_profile }} ${parallel[@]+"${parallel[@]}"} ${tags[@]+"${tags[@]}"} || status=$?
    if [ "{{ cucumber_profile }}" = "model" ]; then
        node features/lib/model-verdict.ts run --suite "$suite" --commit "$commit" --clean "$clean" \
            --scenarios-failed "$([ "$status" = 0 ] && echo 0 || echo 1)" || { [ "$status" != 0 ] || status=1; }
    fi
    exit "$status"

# roll the held @model run into the window, after reading it (ADR-0066)
e2e-model-accept reason:
    node features/lib/model-verdict.ts accept --reason {{ quote(reason) }}

# set the @model anchor of the selected endpoint profile (and guest harness axis) to its current window (ADR-0066)
e2e-model-anchor note:
    node features/lib/model-verdict.ts anchor --endpoint "${JR2_MODEL_ENDPOINT:-homelab}" --note {{ quote(note) }}

# --- the release (ADR-0055; the tag push is the release) ---
#
# LOCKSTEP: one version across every manifest and the scaffold's exact pins, bumped together here,
# never rewritten at publish time. The recipe bumps, runs the unit gate, commits `release: <ver>`
# and tags `v<ver>`; the human pushes `main` and the tag, and .github/workflows/release.yml does
# the rest in order — check the tag against the manifests and every refusal of the publish, every
# tier (each heavy tier on its own runner kind cluster with each Sandbox on Kata, @kind as eight shards), Kit images to their
# home, THEN the packages STAGED on npm — a 2FA approval per package makes them
# live. `just publish` is the same irreversible half run by hand from the pushed tag, for a 0.x
# release that cannot wait on the job: a 2FA prompt per package instead of an approval, and the
# job converges behind it (live versions skipped). The guard against an accidental publish is the
# credential either way: the job holds no token (trusted publishing, stage-only), and a dev box's
# login publishes nothing without its second factor.

# bump every manifest (patch|minor|major|x.y.z), gate, commit, and tag — then `git push origin main v<ver>`
release bump:
    scripts/release.sh {{ bump }}

# from the pushed tag, by hand: Kit images to ghcr.io/snapwich, then `npm publish` each package (2FA per package)
publish platforms="":
    scripts/publish.sh {{ platforms }}
