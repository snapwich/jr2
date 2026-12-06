// The Harness process's entry (ADR-0018/0027). Two compositions, chosen by the env:
//   - `JR2_PLACEMENT` set: the Harness in a Custodian (ADR-0058, ADR-0076, `custodian-main.ts`).
//     It is outside the Sandbox, its programs run through the guest agent, and each wire to the
//     Orchestrator is mutual TLS with its own key.
//   - otherwise: the old pod composition (`pod-main.ts`): the Harness in the Sandbox pod, a
//     Landlock domain, the bearer of the Orchestrator and the control Stand-in.

// First, before any other module of the Harness runs: node must look for modules in jr2's folders
// alone (ADR-0076, `module-paths.ts`).
import "./module-paths-guard.ts";

if (process.env.JR2_PLACEMENT) await import("./custodian-main.ts");
else await import("./pod-main.ts");
