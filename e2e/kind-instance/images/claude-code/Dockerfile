# The @kind tier's Sandbox Image for an Agent with a guest harness (ADR-0086): the base and the git
# layer of `images/default`, and Claude Code, which the user installs in the Sandbox Image as on any
# machine. jr2 does not deliver it. The version is the one that Stage 3 measured (2.1.346), inside the
# range of the Harness's pinned Agent SDK (`CLAUDE_VERSIONS`, packages/harness/src/claude-code/claude-process.ts).
# The model is the tier's scripted Anthropic Messages endpoint (`e2e/lib/fake-anthropic.ts`),
# so the program is real and only the model is faked (ADR-0038).
#
# The build context is THIS directory (ADR-0037).
FROM node:24-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# The npm package installs the native program of the platform (an optional dependency) and puts
# `claude` on the PATH. No update runs in the Sandbox: the Harness turns the updater off (ADR-0086).
RUN npm install -g @anthropic-ai/claude-code@2.1.346 \
    && npm cache clean --force \
    && claude --version

# No USER: ADR-0037's fallback seat, uid 1000 with HOME=/home/jr2, as `images/default` runs. Claude
# Code keeps its session under that HOME (`~/.claude`). On the fallback seat, HOME is an emptyDir
# volume of the pod: a restart of the container keeps the session, and a new pod loses it.
