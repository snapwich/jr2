# A Sandbox Image with the docker CLI and its compose plugin. The build context is this folder.
FROM docker:29-cli AS cli

FROM node:24-slim

# git is part of the floor: the guest agent clones, makes the Worktrees and commits with it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# jr2 adds no Docker client to the Sandbox. The daemon is in a container of its own.
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/
