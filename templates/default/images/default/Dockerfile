# A Sandbox Image (ADR-0037): the tools your agents can reach, and the shell you get with
# `jr2 workspace shell`. This file is yours — jr2 never rewrites it and reads nothing out of it.
#
# The build context is THIS directory (`images/default/`), so `COPY` paths are relative to it and
# nothing outside it can invalidate the image's content hash.
#
# jr2 never builds on top of this file. Your image is run byte-for-byte: when the pod starts, an init
# container copies jr2's guest agent and its static tools to /opt/jr2, and jr2 sets the container's
# command to /opt/jr2/bin/jr2-guest, so the guest agent is the container's first process. Your
# `ENTRYPOINT`/`CMD` do not run — a container has one command and the guest agent must own it. jr2
# appends (never prepends) /opt/jr2/bin to PATH — so a toolchain YOU pin wins. Your `USER` and
# `HOME` are respected, dotfiles included; declare neither and the pod runs uid 1000 with
# HOME=/home/jr2. A process you need running anyway gets its own seat: the User Container (`user:`
# on `workspace()`, ADR-0005).
#
# The floor of this image, which the init container `preflight` checks in it before the guest agent
# starts. A failure stops the pod and names the fix:
#   - `/bin/sh`, a POSIX shell;
#   - `git` on the PATH — the agent clones, worktrees, and commits with the git you chose. With no
#     identity here, the agent commits as `jr2 Agent <agent@jr2.invalid>`, jr2's default at the lowest
#     rung of git's config: an identity you set at any level wins over it (ADR-0037);
#   - a HOME that the image's user can write, for `git config --global`.
# jr2's programs are static, so the C library of the base does not matter: glibc and musl (alpine)
# both do.
#
# This one folder is a path convention; there is no `images/` scan (ADR-0049/0050). A SECOND Sandbox
# Image is a docker context that travels with the Machine that names it — put the folder beside the
# workflow module and pass `image: import.meta.resolve("./my-image")` to `workspace()`, and `jr2 up`
# finds it by walking the registered Machines. `image` also takes a registry REF (anything that is
# not a `file:` URL) for an image you baked and host yourself, which jr2 never builds. This instance
# builds it once a registered Machine composes a Sandbox (a `workspace()` with `repos`).

FROM node:24-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Your agents' toolchain goes here — compilers, CLIs, language servers, dotfiles.
