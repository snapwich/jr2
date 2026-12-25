// The Kit image `jr2-harness` (images/harness/Dockerfile, ADR-0076): its process 1 starts node by
// its full path, the path that the root stage copies, so no PATH chooses the program that runs the
// Harness.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const DOCKERFILE = new URL("../../../../images/harness/Dockerfile", import.meta.url);

test("the ENTRYPOINT starts node by the full path that the image copies it to, never by a search of PATH", async () => {
  const text = await readFile(DOCKERFILE, "utf8");
  const line = text.split("\n").find((l) => l.startsWith("ENTRYPOINT "));
  assert.ok(line, "the Dockerfile has an ENTRYPOINT");
  const argv = JSON.parse(line.slice("ENTRYPOINT ".length)) as string[];
  assert.equal(argv[0], "/usr/local/bin/tini");
  assert.equal(argv[1], "--");
  assert.equal(argv[2], "/usr/local/bin/node", "node by its full path");
  for (const arg of argv) assert.ok(arg.startsWith("/") || arg.startsWith("-"), `${arg} is a path or a flag`);
  // The root stage copies node to that path, from the base image where it is.
  assert.match(text, /^\s*cp \/usr\/local\/bin\/node \/out\/usr\/local\/bin\/node;/m);
});
