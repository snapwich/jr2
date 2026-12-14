# A Sandbox Image with Claude Code. The build context is this folder.
FROM node:24-slim

# git is part of the floor: the guest agent clones, makes the Worktrees and commits with it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# claude on the system PATH, at a fixed version in the range that jr2 supports.
RUN npm install -g @anthropic-ai/claude-code@2.1.346
