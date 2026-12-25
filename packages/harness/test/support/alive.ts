// Whether a process runs, for a test that ends one it did not start.

import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

/** Whether the process `pid` runs. A zombie has ended: it stays until its parent reaps it, and the PID 1 of a container
 * can be a program that reaps no orphan. A signal of 0 does not tell the two apart. */
export function alive(pid: number): boolean {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return false;
  }
  // The state comes after the name, which is in parentheses and can hold a parenthesis itself.
  return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
}

/** Waits until the process `pid` has ended, for 30 s at most: a loaded host can delay a kill. False: it still runs. */
export async function ends(pid: number): Promise<boolean> {
  for (let i = 0; i < 600 && alive(pid); i++) await sleep(50);
  return !alive(pid);
}
