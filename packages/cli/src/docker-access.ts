// The warning of Docker access (ADR-0085, ADR-0005): at each converge, `jr2 up` warns for each `workspace()` that has
// Docker access and a User Container. The daemon runs as root in the Sandbox's kernel, so a container that Workspace
// code starts with `--privileged` reaches the files and processes of each container of the pod. What it reaches there
// is the Sandbox's own, but for one thing of a person's: the User Container, with the credentials of a person's
// session there, such as a forwarded ssh agent, which jr2 never sees. The warning does not refuse.

import type { CheckedInstance } from "./instance-check.ts";
import { onMachine } from "./instance-check.ts";

/** One warning line for each `workspace()` with Docker access and a User Container, in walk order. */
export function userContainerWarnings(docker: CheckedInstance["docker"]): string[] {
  return docker
    .filter((d) => d.userContainer)
    .map(
      (d) =>
        `warning: docker: workflow "${d.workflow}"${onMachine(d.path)} has a workspace() with Docker access and a ` +
        "User Container: Workspace code can be root in the Sandbox's kernel and reach the files and processes of " +
        "the User Container, and so the credentials of a person's session there, such as a forwarded ssh agent, " +
        "which jr2 does not see (ADR-0085, ADR-0005)",
    );
}
