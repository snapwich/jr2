#!/usr/bin/env bash
#
# The release loop's publish (ADR-0043): the kit, delivered the way a user receives it.
#
#   1. the five instance-facing packages → the local npm registry
#   2. the Kit images at their PUBLISHED tags → the local image registry the nodes pull from
#   3. the `jr2` binary → a throwaway global npm prefix
#   4. the Custodian's pinned Envoy → the same local image registry, by that binary's `jr2 kit push`
#
# Both registries must already be up (scripts/dist-registry.sh up, scripts/dist-image-registry.sh
# up). This is a script rather than lines inside `just dist-up` because the @dist e2e tier runs the
# same bring-up unattended: one loop with two faces (ADR-0043), not two loops that drift.
#
# Step 2 is not redundant with `jr2 up`. An INSTALLED kit builds no Kit image at all — it deploys the
# published `<kitRegistry>/<repo>:<kitversion>` refs (ADR-0038/0044) — so something has to play the
# release that would have pushed them, and the push is the whole point: the node PULLS.
#
# `--packages-only` stops after step 1, because steps 2 to 4 are the INSTALLED kit's half and only
# its half: they exist so a binary that builds no image and resolves no source can still find both.
# A CHECKOUT CLI needs neither — it builds every image it deploys (ADR-0038) and runs from the
# checkout — but it cannot conjure `@jr2/*` for a STANDALONE instance, whose bundle is a frozen
# install from its own lockfile (ADR-0043). That instance is a real shape a developer drives (the
# `/tmp` folder ADR-0043 names), and it is driven by a binary that supplies every image it deploys
# itself — so step 1 alone is the whole of what the kit owes it. The guard below still runs:
# publishing locally is exactly what must stay guarded.
#
# Env: JR2_DIST_DIR (runtime state, default <tmp>/jr2-dist — outside the checkout, see the guard
# below), JR2_DIST_PORT (default 4873 — the same default scripts/dist-registry.sh serves),
# JR2_DIST_IMAGE_PORT (default 5001 — read through scripts/dist-image-registry.sh, never here).
set -euo pipefail

packages_only=""
case "${1:-}" in
  --packages-only) packages_only=yes ;;
  "") ;;
  *)
    echo "usage: $(basename "$0") [--packages-only]" >&2
    exit 2
    ;;
esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dir="${JR2_DIST_DIR:-${TMPDIR:-/tmp}/jr2-dist}"
port="${JR2_DIST_PORT:-4873}"
registry="http://localhost:$port"

# The global prefix must live OUTSIDE the checkout, and this is the same failure `npm link` was
# rejected for (ADR-0043): the CLI resolves its mode by walking up from its own real path, so a
# prefix under the kit root finds that root and `jr2 up` takes CHECKOUT mode — building Kit images
# from source instead of deploying the published tags, which is the one branch this loop exists to
# run. It fails silently otherwise: the converge succeeds and tests the wrong mode.
case "$dir/" in
  "$root/"*)
    echo "JR2_DIST_DIR ($dir) is inside the kit checkout — the installed CLI would find it and run checkout mode" >&2
    exit 1
    ;;
esac

# The loop's own npmrc carries the fake publish token; the user's ~/.npmrc — and any real
# credential in it — stays out of the loop entirely.
export NPM_CONFIG_USERCONFIG="$dir/npmrc"

cd "$root"

# `--registry` IS the guarantee here. The manifests used to carry a localhost `publishConfig`
# that outranked it (ADR-0043) — and that line had no exit, because the edit that let a release
# reach npmjs broke this loop with it. The guard is now the credential (ADR-0055): the npmrc above
# holds a fake token for localhost and nothing else, so a run that somehow addressed npmjs would
# fail ENEEDAUTH before it pushed a byte.
# Only the instance-facing packages are public (ADR-0043, ADR-0054), so `-r` skips the rest.
#
# `--force` is what makes the WIPE hold. Without it `pnpm publish -r` asks whether each version is
# already published and answers from pnpm's own metadata cache (~/.cache/pnpm/metadata-v1.3/
# localhost+4873), which outlives the registry it describes: one previous run of this loop teaches
# that cache that @jr2/cli at this checkout's version exists, and every run after it publishes NOTHING — reporting "there
# are no new packages that should be published" and exiting 0, so the failure lands minutes later
# as an E404 on an install, pointing at everything except the publish that did not happen. The
# ephemeral registry is precisely the mechanism that deletes version bookkeeping (ADR-0043), so a
# cached answer about the last registry's contents is not stale data here — it is an answer to a
# question this loop does not ask. A version that really is present still fails loudly, on the
# registry's own 409.
pnpm -r publish --registry "$registry" --no-git-checks --force

if [[ -n "$packages_only" ]]; then
  echo "published to $registry (packages only — no Kit images, no global install)"
  exit 0
fi

# The Kit images, PUSHED to the loop's stand-in home and pulled from there by the nodes (ADR-0044).
# The registry must already be up (scripts/dist-image-registry.sh up), like verdaccio above.
#
# `kind load` at the published names used to stand here, and it was a lie shaped like a delivery: the
# bytes landed on the node without a pull, so `kitRegistry`, the hosts.toml, the pod's registry-
# prefixed ref — the whole path an installed kit actually takes to a Kit image — executed in no tier.
# Only the registry is faked now, which is the same rule this loop applies to npm (ADR-0043).
#
# ONE platform, the host's own: multi-arch is `just kit-push`'s default because a self-host mirrors
# whatever it finds, but this registry serves one local kind cluster and a qemu build for the arch it
# will never run is minutes spent on nothing.
kit_registry="$("$root/scripts/dist-image-registry.sh" address)"
"$root/scripts/kit-push.sh" "$kit_registry" "linux/$(docker version -f '{{.Server.Arch}}')"

# A prefix of its own, never the real global one: a loop that installs into the developer's npm owes
# them an uninstall, and this one should owe nothing.
npm i -g @jr2/cli --registry "$registry" --prefix "$dir/npm-global"

# The Pinned images, by the INSTALLED binary's own mirror verb (ADR-0044): the Custodian's Envoy
# (ADR-0059), agent-sandbox's controller (ADR-0001) and the images of kata-deploy (ADR-0085).
# `kitRegistry` re-homes their refs like a Kit image's, so without the Envoy any Workflow with an
# Agent fails the provider preflight on ErrImagePull. kit-push.sh does not carry them, because jr2
# builds none of them; `jr2 kit push` copies them, finds the four Kit images above already present,
# and so runs here as a self-hoster runs it. Instance-less, so it runs outside any Instance folder.
(cd "$dir" && "$dir/npm-global/bin/jr2" kit push "$kit_registry")
