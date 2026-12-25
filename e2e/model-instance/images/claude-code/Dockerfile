# The @model tier's Sandbox Image for the guest harness axis (ADR-0066, ADR-0086): `images/default`
# with Claude Code in it, and nothing else different. A user installs `claude` in the Sandbox Image,
# as on any machine, and jr2 does not bring it (ADR-0086), so this image is the user's part.
# `_guest.ts` names it for each claim's `workspace()` on the axis; off the axis no Machine names it,
# and `jr2 up` does not build it.
#
# The build context is THIS directory (ADR-0037).
FROM node:24-slim

# git for the Worktrees (ADR-0004), as in `images/default`.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# The version that ADR-0086 measured. The Harness refuses a `claude` outside the range of its pinned
# Agent SDK at the first Turn, with the version that it found.
RUN npm install -g @anthropic-ai/claude-code@2.1.346 \
    && npm cache clean --force \
    && claude --version

# The marker tool and the WORKDIR of `images/default`, so that `claude` is the only difference
# between the two axes. The workdir claim's setup includes the WORKDIR: a misplaced relative write
# lands there on both axes.
RUN printf '#!/bin/sh\necho jr2-toolchain-ok\n' > /usr/local/bin/jr2-toolchain \
    && chmod 0755 /usr/local/bin/jr2-toolchain
RUN mkdir -p /srv/jr2-e2e
WORKDIR /srv/jr2-e2e

# No USER, as in `images/default`: the pod runs the image as uid 1000 with HOME=/home/jr2 (ADR-0037),
# and Claude Code keeps its session under that `~/.claude` (ADR-0086).
