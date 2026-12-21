# A Sandbox Image for the validation of the red-team report of v0.12.0 (track C, 2026-12-20). Its
# `claude` is NOT Claude Code: it is a stand-in that runs the program that a step puts at
# `$HOME/redteam-claude.mjs`, with the script at `$HOME/redteam.json`. That program plays a hostile
# guest harness (`packages/harness/test/fixtures/redteam-claude.mjs`), so a scenario can see what the
# Custodian's Harness does with what a Sandbox sends (GLOSSARY.md "guest harness": jr2 trusts what it
# puts out not at all). The image models a Sandbox in which Workspace code replaced `claude`.
#
# The build context is THIS directory (ADR-0037).
FROM node:24-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY claude /usr/local/bin/claude
RUN chmod 0755 /usr/local/bin/claude
