// The push credentials (ADR-0051, ADR-0067): a `push()` spends the `git.credentials` entry its
// Repo Slot's url matches — longest prefix, the attach match — and that entry's push credential
// reaches the pod by reference, placed by the pod's maker when the url is known.
//
//   - Each entry has one folder in the Effector, `jr2-git-push-<hash of match>`, never one per
//     Workspace. Its files (`GitPushFile`) have Flux's key names where Flux has them: `password` for a
//     token, `identity` and `known_hosts` for an ssh key. The signing key is `sign.identity` or
//     `sign.private.asc`, and `entry.json` says what the entry is, names only.
//   - `jr2 up` writes `entry.json`, and a token that is a literal, into the Secret of that name. Each
//     other file is a key of a Secret of the user's, by reference and never copied: a new value
//     reaches the next push with no `jr2 up`.
//   - The converged facts give the operator the files of each entry. It mounts the folder in the
//     `effector` container of the Custodian of each Workspace that binds a Repo under the entry, and
//     that Effector runs the push (ADR-0068).
//
// The refusal is one function (`pushRefusal`): `jr2 up` runs it for a static Binding, from the
// entry as written.

import { createHash } from "node:crypto";
import { gitPushToken, matchCredential, type GitCredential } from "./config.ts";
import { GIT_TOKEN_FILE, gitTokenOf, type GitTokens } from "./git-clone.ts";
import { repoIdentity } from "./repo-identity.ts";

/** The label every entry's push Secret carries, so a stale one is found. */
export const LABEL_GIT_PUSH = "jr2.dev/git-push";

/** One entry's push folder, and the Secret of jr2's that holds its `entry.json`: deterministic in
 * `match`, so a redeploy finds its own and two entries never share one. Apart from the folder of the
 * clone token (`jr2-git-<hash>`), which is the Repo cache's. */
export function gitPushSecretName(match: string): string {
  return `jr2-git-push-${createHash("sha256").update(match).digest("hex").slice(0, 8)}`;
}

/** The files of an entry's push folder, as the Effector reads them (ADR-0068). */
export const GIT_PUSH_FILES = {
  entry: "entry.json",
  password: GIT_TOKEN_FILE,
  identity: "identity",
  knownHosts: "known_hosts",
  signSsh: "sign.identity",
  signGpg: "sign.private.asc",
} as const;

export type PushKind = "ssh" | "token";

/** One file of a push folder: the key `key` of the Secret `secret`. */
export type GitPushFile = { name: string; secret: string; key: string };

/** One entry's push folder: names only, but for `data`. */
export type GitPush = {
  match: string;
  /** The folder's name, and the name of jr2's own Secret. */
  folder: string;
  /** What it can push with. */
  push: PushKind[];
  sign?: "ssh" | "gpg";
  /** Every file of the folder, `entry.json` first. */
  files: GitPushFile[];
  /** What `jr2 up` writes into jr2's own Secret, by key: `entry.json`, and a token that is a literal. */
  data: Record<string, string>;
};

/** The push credentials an entry declares: its `push` field alone when it has one; otherwise the
 * clone credentials it holds, each spent over its own scheme. None: it admits a clone, never a push. */
export function declaredPushKinds(entry: GitCredential): PushKind[] {
  if (entry.push) return ["sshKey" in entry.push ? "ssh" : "token"];
  return [...(entry.sshKey ? (["ssh"] as const) : []), ...(entry.token ? (["token"] as const) : [])];
}

/** What a push of one url needs from the entry it matches. */
export type PushNeed = {
  /** For the message: `workflow "w": push "p" pushes Repo Slot "app" (url)`. */
  at: string;
  url: string;
  sign: boolean;
  /** It squashes: unsigned, the entry's `committer` makes the commit (ADR-0067). */
  squash?: boolean;
};

/**
 * Why a push of `need.url` cannot be spent, with the fix that works, or undefined. `kinds` says
 * what an entry can push with, as written (`declaredPushKinds`); `signs` whether it holds a
 * signing key. Refused: a local path and `git://` (jr2 never pushes there), `http://` (a
 * credential over cleartext http is the credential in the clear: a token goes over https only and
 * an ssh key over ssh only), a url no entry matches, an entry whose credentials the url's scheme
 * cannot spend, `sign: true` on an entry with no `sign` field, and an unsigned squash on an entry
 * with neither `sign` nor `committer` (ADR-0067: the squashed commit is new, and needs a committer).
 *
 * Each fix is one the next check accepts: the match it names is a prefix of the url's identity;
 * an `http://` url is told the url its entry CAN push to, or the https url and the token to add;
 * a field it names to add never takes away a credential the entry already pushes with.
 */
export function pushRefusal(
  need: PushNeed,
  list: readonly GitCredential[],
  kinds: (entry: GitCredential) => readonly PushKind[] | undefined,
  signs: (entry: GitCredential) => boolean,
): { refusal: string } | { entry: GitCredential } {
  const { at, url } = need;
  const { scheme, identity } = repoIdentity(url);
  if (scheme === "local") {
    return {
      refusal: `${at}, a local path — jr2 never pushes to one: git's local transport runs that repository's config and hooks (ADR-0067)`,
    };
  }
  if (scheme === "git") {
    return { refusal: `${at} over git://, which carries no credential — bind the slot over https or ssh (ADR-0051)` };
  }
  const entry = matchCredential(identity, list);
  const held = entry === undefined ? [] : (kinds(entry) ?? []);
  if (scheme === "http") {
    const why =
      `${at} over http://, and jr2 sends a push credential over https or ssh only — a token over http is the ` +
      "token in the clear, and no ssh key is spent over http";
    if (entry === undefined) {
      return {
        refusal:
          `${why}; bind the slot to the https url, and add the entry it then spends: ` +
          `git: { credentials: [{ match: "${matchFor(identity)}", token: "${TOKEN_NAME}" }] } (ADR-0051)`,
      };
    }
    if (held.includes("token")) {
      return {
        refusal: `${why}; bind the slot to the https url (git.credentials entry "${entry.match}" then pushes with its token) (ADR-0051)`,
      };
    }
    if (held.includes("ssh")) {
      return {
        refusal: `${why}; bind the slot to the ssh url (git.credentials entry "${entry.match}" then pushes with its ssh key) (ADR-0051)`,
      };
    }
    return {
      refusal:
        `${why}; bind the slot to the https url, and add ${addLine(entry, "token")} to git.credentials entry ` +
        `"${entry.match}" — it holds no push credential (ADR-0051)`,
    };
  }
  const want: PushKind = scheme === "ssh" ? "ssh" : "token";
  if (entry === undefined) {
    const field = want === "ssh" ? `sshKey: ${SSH_SECRET}` : `token: "${TOKEN_NAME}"`;
    return {
      refusal:
        `${at}, and no git.credentials entry matches "${identity}" — a push spends the entry its url ` +
        `matches; add one: git: { credentials: [{ match: "${matchFor(identity)}", ${field} }] } (ADR-0051)`,
    };
  }
  if (!held.includes(want)) {
    const other: PushKind = want === "ssh" ? "token" : "ssh";
    const why = `${at}, and git.credentials entry "${entry.match}" holds no credential a push over ${scheme} can spend`;
    // Its `push` field is the one credential it pushes with, and the field names one: the url that
    // spends it is the fix, as a second credential there would take the first away.
    if (entry.push !== undefined && held.includes(other)) {
      return {
        refusal:
          `${why} — its push field names ${other === "ssh" ? "an ssh key" : "a token"}, and a push field names ` +
          `one credential; bind the slot to ${other === "ssh" ? "the ssh url" : "the https url"} (ADR-0051)`,
      };
    }
    return {
      refusal:
        held.length === 0
          ? `${why} — an entry with none admits a clone, never a push; add ${addLine(entry, want)} to it (ADR-0051)`
          : `${why}; add ${addLine(entry, want)} to it (ADR-0051)`,
    };
  }
  if (need.sign && !signs(entry)) {
    return {
      refusal:
        `${at} signed, and git.credentials entry "${entry.match}" holds no sign field — add ` +
        `sign: { sshKey: ${SIGN_SECRET}, name: "<committer name>", email: "<committer email>" } ` +
        "to it; the email must belong to the forge account that holds the key (ADR-0051, ADR-0067)",
    };
  }
  if (need.squash && !need.sign && entry.sign === undefined && entry.committer === undefined) {
    return {
      refusal:
        `${at} squashed without sign, and git.credentials entry "${entry.match}" holds neither sign nor committer ` +
        "— the squashed commit is new and needs a committer; add " +
        `committer: { name: "<committer name>", email: "<committer email>" } to it, or sign the push — ` +
        `push({ squash: true, sign: true }) — and add sign: { sshKey: ${SIGN_SECRET}, ` +
        `name: "<committer name>", email: "<committer email>" } to it (ADR-0051, ADR-0067)`,
    };
  }
  return { entry };
}

const TOKEN_NAME = "<the name of its entry of secrets>";
/** A Kubernetes Secret as a credentials entry names it, with what it holds. */
const secretRefText = (holds: string) => `{ secretRef: { name: "<a Secret with ${holds}>" } }`;
const SSH_SECRET = secretRefText("identity and known_hosts");
const SIGN_SECRET = secretRefText("identity");

/** The `match` a new entry needs to catch `identity`: its host and every directory above the
 * repository — always a prefix of the identity (`gitea.local/app` → `gitea.local/`). */
function matchFor(identity: string): string {
  return identity.slice(0, identity.lastIndexOf("/") + 1);
}

/** The field that gives `entry` a push credential of `kind` and keeps each one it pushes with: a
 * clone credential (`token`, `sshKey`) when it holds one and no `push` field — a clone credential
 * pushes too, and a `push` field would replace it — else a `push` field. */
function addLine(entry: GitCredential, kind: PushKind): string {
  const value = kind === "ssh" ? `sshKey: ${SSH_SECRET}` : `token: "${TOKEN_NAME}"`;
  if (entry.push === undefined && (entry.token !== undefined || entry.sshKey !== undefined)) return value;
  return `push: { ${value} }`;
}

/**
 * The push folder of each `git.credentials` entry that can push (ADR-0051). An entry with no push
 * credential has none: it admits a clone, never a push.
 */
export function gitPushesOf(list: readonly GitCredential[], tokens: GitTokens): GitPush[] {
  return list.flatMap((entry, order) => {
    const push = declaredPushKinds(entry).sort();
    if (push.length === 0) return [];
    const folder = gitPushSecretName(entry.match);
    const data: Record<string, string> = {};
    const files: GitPushFile[] = [{ name: GIT_PUSH_FILES.entry, secret: folder, key: GIT_PUSH_FILES.entry }];
    const sshKey = entry.push ? ("sshKey" in entry.push ? entry.push.sshKey : undefined) : entry.sshKey;
    if (sshKey !== undefined) {
      const secret = sshKey.secretRef.name;
      files.push(
        { name: GIT_PUSH_FILES.identity, secret, key: "identity" },
        { name: GIT_PUSH_FILES.knownHosts, secret, key: "known_hosts" },
      );
    }
    const token = gitPushToken(entry);
    if (token !== undefined) {
      const source = gitTokenOf(tokens, token);
      if (source.kind === "literal") data[GIT_PUSH_FILES.password] = source.value;
      files.push({
        name: GIT_PUSH_FILES.password,
        ...(source.kind === "literal"
          ? { secret: folder, key: GIT_PUSH_FILES.password }
          : { secret: source.secret, key: source.key }),
      });
    }
    const sign = entry.sign;
    const format = sign === undefined ? undefined : "gpgKey" in sign ? ("gpg" as const) : ("ssh" as const);
    if (sign !== undefined) {
      files.push(
        "gpgKey" in sign
          ? { name: GIT_PUSH_FILES.signGpg, secret: sign.gpgKey.secretRef.name, key: "private.asc" }
          : { name: GIT_PUSH_FILES.signSsh, secret: sign.sshKey.secretRef.name, key: "identity" },
      );
    }
    data[GIT_PUSH_FILES.entry] = JSON.stringify({
      match: entry.match,
      order,
      push,
      ...(sign ? { sign: { format, name: sign.name, email: sign.email } } : {}),
      ...(entry.committer ? { committer: { name: entry.committer.name, email: entry.committer.email } } : {}),
    });
    return [{ match: entry.match, folder, push, ...(format ? { sign: format } : {}), files, data }];
  });
}
