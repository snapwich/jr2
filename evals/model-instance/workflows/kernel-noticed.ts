// The kernel-kill notice claim (ADR-0061/0062): in a Sandbox on a kernel of its own (Kata,
// ADR-0085), the guest's kernel kills a process of the Agent at the memory limit, and the guard did
// not act first. The NEXT Turn in that Workspace is told so, with a count and no name: "the kernel
// killed one process ... jr2 cannot say which process it was". The workflow is the `noticed`
// workflow, the same two coder Turns with the same prompts: the first starts a server in the
// background and picks `started`, the body waits at the `kill` Gate while no Turn runs, and the
// second asks whether that server still answers. Only the STEP's kill differs. Here the step makes
// the guest's kernel kill the server, a process that the Agent started, with memory that the guard
// does not read, and the guard does not act. An Agent working blind says yes from memory; one that
// read the notice checks, because the notice cannot say which process died, or says no.
//
// Filename `kernel-noticed.ts` → workflow "kernel-noticed".

export { machine, SERVER_PORT } from "./noticed.ts";
