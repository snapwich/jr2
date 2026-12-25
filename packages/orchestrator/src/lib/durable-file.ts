// A file on the volume that a crash or a power loss leaves whole: the old content or the new. The
// Assemblies and the runtime Charts are written with it.

import { randomBytes } from "node:crypto";
import { writeFile, rename, open } from "node:fs/promises";
import { join } from "node:path";

/** The temp file `writeDurably` renames over its target. A crash before the rename leaves one. */
export const DURABLE_TMP = /\.tmp-[0-9a-f]{8}$/;

/** Write a file so that a crash leaves the old content or the new, never a part: a temp file,
 * fsynced, renamed over the target, and the directory fsynced. */
export async function writeDurably(path: string, text: string): Promise<void> {
  const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
  await writeFile(tmp, text);
  await fsyncPath(tmp);
  await rename(tmp, path);
  await fsyncDir(join(path, ".."));
}

/** Make a rename in `dir` durable. */
export function fsyncDir(dir: string): Promise<void> {
  return fsyncPath(dir);
}

/** fsync one file or directory. */
export async function fsyncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
