// The words of the notice of a kernel kill that the guard counted (ADR-0061, ADR-0062), as the
// Briefing writes them (`noticeText` in `packages/harness/src/briefing.ts`). A black-box tier cannot
// import them from `@jr2/harness`, so this is a copy, and `kernel-notice.test.ts` pins it against
// the source.

/** Why the kernel killed, as the guard tells it (`KILL_CAUSES` in `packages/harness/src/wire.ts`);
 * absent when the guard could not tell. */
export type KernelKillCause = "limit" | "sandbox";

/** The notice of `processes` processes that the kernel killed, during `agent`'s Turn when it is
 * given, with the `sandbox` container's `limit`. */
export function kernelKillNotice(
  processes: number,
  cause: KernelKillCause | undefined,
  limit: string,
  agent?: string,
): string {
  const one = processes === 1;
  const killed = `Notice: the kernel killed ${one ? "one process" : `${processes} processes`} in the Sandbox`;
  const at = ` of ${limit}`;
  const turn = agent === undefined ? "" : ` during \`${agent}\`'s Turn`;
  const why =
    cause === "limit"
      ? `${killed} at its memory limit${at}${turn}. `
      : cause === "sandbox"
        ? `${killed}${turn}, because the Sandbox ran out of memory. The Agents' processes used less than ` +
          `their memory limit${at}: a process outside them, for example in another container of the ` +
          "Sandbox, may have used that memory. "
        : `${killed} for memory${turn}. jr2 cannot say whether the Agents' processes were at their ` +
          `memory limit${at}. `;
  return (
    why +
    `jr2 cannot say which ${one ? "process it was" : "processes they were"}. ` +
    `${one ? "This kill" : "These kills"} did not end the other processes, and /dev/shm was not cleared.`
  );
}

/** The fixed fragments of those words, each as the Briefing's source spells it. */
export const KERNEL_KILL_NOTICE_FRAGMENTS = [
  '`Notice: the kernel killed ${one ? "one process" : `${notice.processes} processes`} in the Sandbox`',
  "`${killed} at its memory limit${limit}${turn}. `",
  "`${killed}${turn}, because the Sandbox ran out of memory. The Agents' processes used less than `",
  "`their memory limit${limit}: a process outside them, for example in another container of the `",
  '"Sandbox, may have used that memory. "',
  "`${killed} for memory${turn}. jr2 cannot say whether the Agents' processes were at their `",
  "`memory limit${limit}. `",
  '`jr2 cannot say which ${one ? "process it was" : "processes they were"}. `',
  '`${one ? "This kill" : "These kills"} did not end the other processes, and /dev/shm was not cleared.`',
];
