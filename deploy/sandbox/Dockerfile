# The kit's stock Sandbox Image, `jr2-sandbox:<kitversion>` (ADR-0037): the image of a Sandbox whose
# `workspace()` names none and whose Instance has no `images/default`. It holds NO program of jr2's:
# jr2 adds the guest agent and its files at pod time, in `/opt/jr2`, and the guest agent is the
# container's command (ADR-0037). This image is an ordinary Sandbox Image, with the floor that ADR
# states and a small toolchain.
#
# Build context is this folder alone:  docker build -t jr2-sandbox:local deploy/sandbox
#
# The floor (ADR-0037): a POSIX shell, `git` on the system PATH at prefix /usr (so it reads
# /etc/gitconfig, and the guest agent's default identity applies), a writable HOME for the image's
# user, and `/opt/jr2` and `/work` unclaimed. Published, the image is a registry ref that jr2 never
# inspects, so it declares a NUMERIC non-root USER itself: 1000, with HOME=/home/jr2, the values of
# ADR-0037's fallback seat, so that the two seats name one path.
#
# The toolchain: Node 24 (the base), git, and the CA store. An Instance that needs more brings its
# own image (`images/default`, or a `workspace()` option). The `docker` CLI is not here: a Workspace
# with Docker access brings a Sandbox Image that has it (ADR-0085).
FROM node:24-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/* \
 && test "$(git --exec-path)" = /usr/lib/git-core \
 && mkdir -p /home/jr2 && chown 1000:0 /home/jr2 && chmod 0775 /home/jr2
ENV HOME=/home/jr2
USER 1000
WORKDIR /work
