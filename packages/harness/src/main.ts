// The Harness process's entry (ADR-0018/0027): the Harness in a Custodian (ADR-0058, ADR-0076,
// `custodian-main.ts`). It is outside the Sandbox, its programs run through the guest agent, and
// each wire to the Orchestrator is mutual TLS with its own key. `JR2_PLACEMENT` names its placement.
// A Harness started without it is composed wrong, so it refuses to start and names the variable: it
// never runs another composition in silence.

// First, before any other module of the Harness runs: node must look for modules in jr2's folders
// alone (ADR-0076, `module-paths.ts`).
import "./lib/module-paths-guard.ts";
import { logLine } from "@jr2/agent-protocol/log-line";

if (!process.env.JR2_PLACEMENT) {
  const why = "JR2_PLACEMENT is not set: the Harness runs only as the `harness` container of a Custodian (ADR-0058)";
  console.error(
    logLine("harness", [
      ["action", "refuse"],
      ["msg", why],
    ]),
  );
  process.exit(2);
}
await import("./server/custodian-main.ts");
