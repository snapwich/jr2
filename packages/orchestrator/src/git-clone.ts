// The clone credentials (ADR-0051, ADR-0068): the token a Repo's cache clone spends. `jr2 up`
// declares and writes every Secret that holds a git credential; the Orchestrator holds no git
// credential.
//
//   - `jr2 up` writes each `git.credentials` entry's token, read from `.env`, into that entry's
//     own Secret, `jr2-git-<hash of match>` (`gitTokenSecretName`), in Flux's key names
//     (`username`/`password`), as it writes the entry's push Secret. An entry whose token variable
//     is unset gets no Secret.
//   - The config of the Repo cache names, for each entry, the clone Secret that `jr2 up` wrote.
//     The cache reads that Secret and spends it. An entry with no Secret clones anonymously.

import { gitTokenSecretName, type GitCredential } from "./config.ts";

/** The label every entry's clone Secret carries, so a stale one is found. */
export const LABEL_GIT_CLONE = "jr2.dev/git-clone";

/** One entry's clone Secret, as `jr2 up` writes it. */
export type GitCloneSecret = { match: string; name: string; data: { username: string; password: string } };

/**
 * Each `git.credentials` entry's clone Secret: the entries with a `token` whose variable is set.
 * The values are plain strings; the caller encodes them. Two entries never share a name.
 */
export function gitCloneSecretsOf(
  list: readonly GitCredential[],
  env: (name: string) => string | undefined,
): GitCloneSecret[] {
  const out: GitCloneSecret[] = [];
  for (const entry of list) {
    if (entry.token === undefined) continue;
    const value = env(entry.token);
    if (!value) continue;
    out.push({
      match: entry.match,
      name: gitTokenSecretName(entry.match),
      data: { username: "x-access-token", password: value },
    });
  }
  return out;
}
