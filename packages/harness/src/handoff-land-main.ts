// The land process of a Handoff (ADR-0080): it runs in the child Agent's Landlock domain, started by
// the spawner (`handoff-land.ts`), and writes the files of one Handoff, which the Orchestrator
// carries in a `PUT /handoffs/<id>` body, to the folder of that cut (`landedFolder`). The child's cut
// then reads them (`handoff-take.ts`) and removes the folder when it settles.
//
// Its stdin is the body, as the Harness gets it: `HandoffLandFrame`s (wire.ts), each part's bytes in
// `data` frames, then `{ end: true }`. What it does:
//
//   1. It removes what an earlier body for the same id left (a second body replaces the first),
//      and writes into `<id>.part`, a folder of its own.
//   2. It checks the form as it reads: a header is one JSON line of a bounded length, the bundle
//      comes first and once, each Git LFS object by its oid comes once and has at least one byte,
//      the data of a part sums to its size, and the bounds of the Handoff hold. A body out of the
//      form keeps nothing.
//   3. After each chunk that it wrote, it writes `{"took":<bytes>}` on its stdout: the Harness sends
//      the next chunks only while it is not far ahead (`handoff-land.ts`), so neither process holds
//      the whole body.
//   4. At `end` and the end of its stdin, it renames `<id>.part` to `<id>`, and only then writes
//      `{"landed":true}`. A body that ends before `end` keeps nothing: the Orchestrator ended the
//      carry. This process removes `<id>.part` when it finds the fault; when the Harness kills it
//      (the body broke), the Harness removes `<id>.part` after its exit (`handoff-land.ts`).
//
// The folder is on the Sandbox's `/work` volume, so a restart of the Harness container keeps it, and
// the cut's start that the Orchestrator sends again after the restart finds the files.
//
// A fault is a non-zero exit, with the reason on stderr.

import { constants, realpathSync } from "node:fs";
import { mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { LandFault, LandParser } from "./handoff-form.ts";

/** What the Harness gives the land process, as its one argument (JSON). */
export type LandInput = {
  /** The folder of the landed Handoffs: `<work root>/.jr2/handoffs`. */
  root: string;
  /** The cut's Effect id. */
  id: string;
  maxBytes?: number;
  maxObjects?: number;
};

/** The folder of the landed Handoffs in a Sandbox: in `/work/.jr2/`, jr2's own folder of `/work`
 * (ADR-0075), beside the Repo Slots, because a cut's Effect id names no slot. */
export const HANDOFF_LAND_DIR = ".jr2/handoffs";

/** An Effect id that names a folder: what the Orchestrator gives (a UUID), and nothing that is a
 * path. */
export const LAND_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The folder of the landed files of the cut whose Effect id is `id`. It holds `bundle`, and
 * `lfs/<oid>` for each Git LFS object that came with it. */
export const landedFolder = (workRoot: string, id: string): string => join(workRoot, HANDOFF_LAND_DIR, id);

/** Write one line to stdout, and wait while the pipe is full. */
function say(f: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    if (process.stdout.write(`${JSON.stringify(f)}\n`, (err) => (err ? reject(err) : undefined))) return resolve();
    process.stdout.once("drain", resolve);
  });
}

/**
 * Land the body that `chunks` gives in `<root>/<id>`. `took` is told the bytes of the body that it
 * has written, after each chunk. Throws `LandFault` for a body out of its form or that ends before
 * `end` (`handoff-form.ts`); the part folder is then gone.
 */
export async function land(
  input: LandInput,
  chunks: AsyncIterable<Buffer>,
  took: (bytes: number) => Promise<void> = async () => {},
): Promise<void> {
  if (!LAND_ID.test(input.id)) throw new LandFault(`"${input.id}" is no Effect id`);
  const final = join(input.root, input.id);
  const part = `${final}.part`;
  await mkdir(input.root, { recursive: true });
  await rm(part, { recursive: true, force: true });
  await mkdir(join(part, "lfs"), { recursive: true });

  let file: FileHandle | undefined;
  const parser = new LandParser(
    {
      open: async (name) => {
        file = await open(
          join(part, name),
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o640,
        );
      },
      write: async (bytes) => {
        await file!.write(bytes);
      },
      close: async () => {
        await file?.close();
        file = undefined;
      },
    },
    {
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      ...(input.maxObjects !== undefined ? { maxObjects: input.maxObjects } : {}),
    },
  );
  let seen = 0;
  try {
    for await (const chunk of chunks) {
      await parser.feed(chunk);
      seen += chunk.length;
      await took(seen);
    }
    await parser.end();
    await rm(final, { recursive: true, force: true });
    await rename(part, final);
  } catch (err) {
    await file?.close().catch(() => {});
    await rm(part, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

/** Land stdin, and say `landed`. A fault is a non-zero exit, with the reason on stderr. */
export async function main(argv: readonly string[]): Promise<void> {
  try {
    await land(JSON.parse(argv[0] ?? "{}") as LandInput, process.stdin, (bytes) => say({ took: bytes }));
    await say({ landed: true });
  } catch (err) {
    process.stderr.write(`${(err instanceof Error ? err.message : String(err)).slice(0, 1024)}\n`);
    process.exitCode = 3;
  }
}

// `node handoff-land-main.ts <json>`, started by the Harness through the spawner.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url).pathname)
) {
  void main(process.argv.slice(2));
}
