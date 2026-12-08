# The @kind tier's Sandbox Image with a USER and no user context (ADR-0062): its user's home has no
# `~/.pi/agent`. The `contexted-home` workflow makes that folder with a command, as an Agent's
# program can, and the reader then reads it.
#
# The same base and git layer as `images/default`, so the build reuses that cache.
FROM node:24-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

USER 1000
