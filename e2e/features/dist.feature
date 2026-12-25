@dist
Feature: the kit, as a user installs it
  Every other tier runs jr2 out of this checkout — which means the mode a user actually runs was, until
  ADR-0043, the one mode nothing exercised. Here the `jr2` under test is not this repo's `bin/jr2.js` at
  all: it is an npm package, published and installed globally, driving an instance folder that lives
  in /tmp with no workspace and no git repo above it.

  Only the REGISTRIES are local — the same rule ADR-0038 applies to the model provider — and there are
  two of them, because the product touches two (ADR-0044): npm, and the home its Kit images are pulled
  from. The publish, the `npm pack`, the `files:` list, the docs bundle `prepack` assembles and the
  AGENTS.md block `jr2 init` writes from it (ADR-0072), the inter-package resolution, the exact-version
  pin `jr2 init` writes, the frozen install the Assembly is staged from, the strip of the Kit closure,
  the publish to the running Orchestrator (`PUT /assembly`, ADR-0069), the published Kit image tags an
  installed kit deploys instead of building, and the node PULL that fetches them are all the real
  machinery. A failure here is a release bug, in the literal sense: it is what the first user
  would have hit.

  Opt-in (`@dist`, excluded from the default suite) because it needs infrastructure and a network on
  every run — the npm registry's storage is wiped per run, so its uplink cache is always cold:
    just e2e-dist-up      # a kind cluster; the suite fixture does the rest
    just e2e-dist
  The fixture stands up both registries, publishes the kit, pushes the Kit images at their
  published tags, and installs the CLI into a throwaway prefix ONCE per suite run; scenarios isolate
  by namespace and temp folder.

  Rule: a globally installed CLI converges a standalone instance
    ADR-0009's product claim, and the one this tier exists to prove. Each package manager is its own
    scenario because the manager is not incidental: it decides the lockfile, and the lockfile decides
    which frozen install `jr2 up` runs to stage the Assembly (ADR-0043, ADR-0069). npm and pnpm here;
    bun rides the dispatch's unit coverage until this tier needs it.

    Both scenarios also close ADR-0044's claim, since both converge anyway: an installed kit builds
    no Kit image, so every one it deploys, the Orchestrator's own included (ADR-0069), must arrive by
    pull from `kitRegistry` — the key a self-hosted, air-gapped, or mirror-only cluster sets, and the
    key this cluster sets at the local registry standing in for the canonical home.

    Scenario: an npm instance in a temp dir converges and runs
      Given a standalone instance scaffolded by the installed jr2
      When I install its dependencies with "npm"
      # ADR-0072: the packed @jr2/orchestrator holds the docs bundle, and init's AGENTS.md indexes it.
      # The tarball is one per run, so only this scenario asks the registry for it.
      Then the published @jr2/orchestrator tarball holds the docs bundle
      And the Instance's AGENTS.md indexes the installed Kit's docs bundle
      # ADR-0085: the CLI that installs Kata on a Sandbox node packs its manifest. No scenario here
      # has a Sandbox, so the install itself is not proven here (ADR-0043).
      And the installed @jr2/cli holds the Kata manifest of this tree
      # ADR-0001: and the manifest of the agent-sandbox release that it installs, for the same reason.
      And the installed @jr2/cli holds the agent-sandbox manifest of this tree
      # ADR-0050: the check of `jr2 up` with no cluster, from the installed binary, which loads the
      # kit's .ts sources from node_modules.
      When I check it with the installed jr2
      # `npm ci --omit=dev` in the staged copy, from the lockfile npm just wrote; the stripped tree
      # is the Assembly `jr2 up` publishes.
      When I converge it onto the cluster
      # `jr2 up` keeps the block between the markers, and leaves it as it is at the same version.
      Then the Instance's AGENTS.md indexes the installed Kit's docs bundle
      # ADR-0056, from the only tier with a real global and a real local: the global on
      # PATH forwarded to the Instance's own @jr2/cli, and the report names both — plus the
      # orchestrator the converge just deployed, at the same number.
      And jr2 version names the Instance's own jr2, the global that forwarded, and the deployed orchestrator
      And I run "ping" with message "dist"
      Then stdout is the terminal status with reply "pong: dist"
      And the command exits 0
      And the cluster pulled its Kit images from the local registry
      # The door, from the installed kit (ADR-0069): the strip left no Kit package in the Assembly,
      # and a publish at another Kit version is refused with the published Assembly still current.
      And the published Assembly carries no copy of a Kit package
      And the Orchestrator refuses a publish at another Kit version, naming both numbers
      # The other end of the loop, from the same installed binary: `jr2 down` takes the namespace
      # and everything `jr2 up` converged into it (ADR-0019) — the one verb this tier had never run.
      When I take the instance down
      Then the instance's namespace is gone

    Scenario: a pnpm instance in a temp dir converges and runs
      Given a standalone instance scaffolded by the installed jr2
      When I install its dependencies with "pnpm"
      Then the Instance's AGENTS.md indexes the installed Kit's docs bundle
      # The instance stands alone, so this is NOT the `pnpm deploy` path a workspace member takes:
      # it is `pnpm install --prod --frozen-lockfile` in the staged copy — the branch that only
      # exists off a checkout, and the reason the temp dir has no workspace above it.
      When I converge it onto the cluster
      Then the Instance's AGENTS.md indexes the installed Kit's docs bundle
      When I run "ping" with message "dist"
      Then stdout is the terminal status with reply "pong: dist"
      And the command exits 0
      And the cluster pulled its Kit images from the local registry
