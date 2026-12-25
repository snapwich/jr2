# The Sandbox Image of the Docker tier (ADR-0085, ADR-0037): the floor (glibc, git), and the docker
# CLI with its buildx and compose plugins, from Docker's own CLI image at the version of jr2's
# daemon. jr2 vendors no Docker client: the Sandbox Image brings it, and the preflight proves it.
# No USER: ADR-0037's fallback seat, uid 1000, which is not the daemon's uid (2375).
FROM docker:29.9.3-cli AS cli

FROM node:24-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/
RUN mkdir -p /srv/jr2-e2e
WORKDIR /srv/jr2-e2e
