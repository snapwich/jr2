# @jr2/agent-protocol

What jr2's Orchestrator and its Harness share. The Orchestrator is an npm package and the Harness ships in a Kit image,
so what both of them hold is in a package of its own:

- `wire`: the Harness wire, as types and the constants that both sides use.
- `key-cert` and `pinned-tls`: a key, the certificate that carries it, and the mutual TLS that pins it.
- `log-line`: the form of jr2's log lines.

You do not depend on this directly: a Workflow imports what it needs from `@jr2/orchestrator`. Docs, glossary, and
architecture decisions: [github.com/snapwich/jr2](https://github.com/snapwich/jr2).
