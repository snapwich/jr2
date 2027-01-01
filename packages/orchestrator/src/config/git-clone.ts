// The clone credentials (ADR-0051, ADR-0068): the token a Repo's clone and fetch spend. Only the Repo
// cache holds one; the Orchestrator holds no git credential.
//
//   - A `git.credentials` entry names its token in `secrets`, and the source of that entry decides
//     what the cache mounts (`GitTokens`, from secret-placement.ts). A literal: `jr2 up` writes it into
//     the entry's own Secret, `jr2-git-<hash of match>` (`gitTokenSecretName`), under `password`. A
//     `valueFrom`: the cache mounts that one key of the user's Secret by reference, never copied, so a
//     new value reaches the next fetch with no `jr2 up`.
//   - Each is one folder of the cache, named by `gitTokenSecretName`, with the one file `password`.
//     The config of the cache names the folder of each entry. An entry with no `token` has none, and it
//     clones anonymously.

import { gitTokenSecretName, type GitCredential } from "./config.ts";

/** The label every entry's clone Secret carries, so a stale one is found. */
export const LABEL_GIT_CLONE = "jr2.dev/git-clone";

/** The file of a token in a folder of git credentials, of the Repo cache and of an Effector: Flux's
 * key name. A token goes as the password of a Basic pair, with the user name `x-access-token`. */
export const GIT_TOKEN_FILE = "password";

/** Where the value of one git token is: a literal that `jr2 up` writes, or a key of the user's Secret. */
export type GitTokenSource = { kind: "literal"; value: string } | { kind: "secret"; secret: string; key: string };

/** Each token that `git.credentials` names, by its name in `secrets`. */
export type GitTokens = ReadonlyMap<string, GitTokenSource>;

/** The source of a token that an entry names. `secretPlacementsOf` refuses a name with no source. */
export function gitTokenOf(tokens: GitTokens, name: string): GitTokenSource {
  const source = tokens.get(name);
  if (source === undefined) throw new Error(`git.credentials: the token ${name} has no source — a jr2 defect`);
  return source;
}

/** One entry's clone token: the folder of the Repo cache that holds it, and the key that the folder
 * mounts as {@link GIT_TOKEN_FILE}. */
export type GitClone = {
  match: string;
  /** Its name in `secrets`. */
  token: string;
  folder: string;
  secret: string;
  key: string;
  /** The value, when the token is a literal: `jr2 up` writes it into `secret`, which is its own. */
  value?: string;
};

/** The clone token of each `git.credentials` entry that has one. Two entries never share a folder. */
export function gitClonesOf(list: readonly GitCredential[], tokens: GitTokens): GitClone[] {
  return list.flatMap((entry) => {
    if (entry.token === undefined) return [];
    const folder = gitTokenSecretName(entry.match);
    const source = gitTokenOf(tokens, entry.token);
    const at = { match: entry.match, token: entry.token, folder };
    return source.kind === "literal"
      ? [{ ...at, secret: folder, key: GIT_TOKEN_FILE, value: source.value }]
      : [{ ...at, secret: source.secret, key: source.key }];
  });
}
