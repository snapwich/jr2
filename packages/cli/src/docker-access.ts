// The warning of rootful Docker access (ADR-0085, ADR-0076, ADR-0068): at each converge, `jr2 up`
// says, for each `workspace()` with rootful Docker access, what Workspace code in its Sandbox can do.
// The daemon runs as root in the guest, so a container that Workspace code starts with `--privileged`
// can read and change each file of the pod's other containers and stop their processes: the
// Harness's Stand-ins (with the control Stand-in, each request that the Harness makes for its
// Agents) and its record of the conversations, the Sandbox Effector's key (with which it can start
// each Effect of the Effector, and give the Orchestrator the outcome of its choice in the Effector's
// place), its Effect secrets and its push and signing keys, and a User Container with what a
// person's session holds there. The warning names each of them from the placements that the converge read, and it does not
// refuse: the Machine's author wrote "rootful".

import { workspaceHeldPod, type HeldPodPlan, type SandboxEffectorPlan } from "@jr2/orchestrator/internal";
import type { CheckedInstance } from "./instance-check.ts";
import { onMachine } from "./instance-check.ts";

/** A list of names for a line: `"a", "b"`. */
const named = (names: readonly string[]): string => names.map((n) => `"${n}"`).join(", ");

/**
 * The lines of the warning for each `workspace()` with rootful Docker access, in walk order: a
 * first line that starts with `warning:`, then one line for each thing that its Workspace code can
 * do, each indented. No line for a Workspace with rootless Docker access.
 */
export function rootfulWarnings(
  docker: CheckedInstance["docker"],
  placements: { held: readonly HeldPodPlan[]; sandbox: readonly SandboxEffectorPlan[] },
): string[] {
  const lines: string[] = [];
  for (const d of docker) {
    if (d.access !== "rootful") continue;
    const pod = workspaceHeldPod({ workflow: d.workflow, route: d.route });
    const held = placements.held.find((p) => p.pod === pod);
    const effector = placements.sandbox.find((p) => p.pod === pod);
    lines.push(
      `warning: docker: workflow "${d.workflow}"${onMachine(d.path)} has a workspace() with rootful Docker access, so ` +
        "the token protection is off in its Sandbox: Workspace code can be root in the Sandbox's kernel, read and " +
        "change each file of the pod's other containers, and stop their processes (ADR-0085, ADR-0076). In that " +
        "Sandbox, Workspace code can:",
    );
    lines.push(
      "  - act as each Agent of the Sandbox with the Stand-in of the control token: read each Agent's Menu, " +
        "deliver its picks, and mark its notices heard, so that the Agent never gets them",
    );
    lines.push(
      "  - change the Harness's record of the conversations of the Sandbox, and send entries to the record of each " +
        "Agent's conversation that the Orchestrator keeps",
    );
    // Each Workspace has a Held plan, also one that holds nothing (`SecretPlacements.held`); a missing
    // plan is a defect of jr2, and then the warning cannot name the Held secrets.
    if (held === undefined) {
      lines.push(
        "  - spend the Stand-in of each Held secret of the Sandbox at the hosts that its secret is bound to: jr2 " +
          "cannot name them, because this converge found no plan of the Sandbox's Held secrets",
      );
    } else {
      lines.push(
        held.names.length
          ? `  - spend the Stand-in of each Held secret of the Sandbox at the hosts that its secret is bound to: ${named(held.names)}`
          : "  - spend the Stand-in of no Held secret: the Sandbox holds none",
      );
    }
    if (effector !== undefined) {
      if (effector.custodian.length) {
        lines.push(
          "  - spend the Stand-in of each Effect secret that the Custodian holds for its Sandbox Effector, at the " +
            `Effect's target: ${named(effector.custodian.map((c) => c.name))}`,
        );
      }
      if (effector.secrets.length) {
        lines.push(
          `  - read the value of each Effect secret that its Sandbox Effector holds: ${named(effector.secrets.map((s) => s.name))}`,
        );
      }
      lines.push(
        "  - read the key of its Sandbox Effector, and with it start each Effect that the Effector holds, or stop the " +
          "Effector and give the Orchestrator, in its place, an outcome of its choice for each Effect of the Effector",
      );
      for (const push of effector.pushes) {
        const entry =
          push.match !== undefined
            ? `git.credentials entry "${push.match}"`
            : "git.credentials entry that the url of the Repo Slot matches at provision";
        lines.push(`  - push with the push credential of the ${entry}, for Repo Slot "${push.slot}"`);
        // The provision projects the entry's whole push Secret, its signing key with it, for each push under the
        // entry: a push that does not sign gives Workspace code the key too (ADR-0051, ADR-0068).
        if (push.signingKey) {
          lines.push(
            `  - read the signing key of the ${entry}${push.match !== undefined ? "" : ", when that entry carries one"}, ` +
              `which its Sandbox Effector holds for the push of Repo Slot "${push.slot}", signed or not, and sign a ` +
              "commit as the key's owner (ADR-0068)",
          );
        }
      }
    }
    if (d.userContainer) {
      lines.push(
        "  - reach the files and processes of the User Container, and so the credentials of a person's session " +
          "there, such as a forwarded ssh agent, which jr2 does not see (ADR-0005)",
      );
    }
    lines.push('  Write docker: "rootless" on that workspace() to keep the token protection.');
  }
  return lines;
}
