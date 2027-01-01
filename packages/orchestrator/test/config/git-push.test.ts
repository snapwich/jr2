// The clone and push credentials (ADR-0051): one folder per `git.credentials` entry, never per pod, and
// the refusal rule of a push. In-process, socket-free (ADR-0010).

import { test } from "node:test";
import assert from "node:assert/strict";
import { gitClonesOf, type GitTokens } from "../../src/config/git-clone.ts";
import {
  declaredPushKinds,
  gitPushesOf,
  gitPushSecretName,
  pushRefusal,
  type GitPush,
} from "../../src/config/git-push.ts";
import { gitTokenSecretName, type GitCredential } from "../../src/config/config.ts";

/** A Kubernetes Secret, as `jr2.config.ts` refers to one. */
const key = (name: string) => ({ secretRef: { name } });

const LIST: GitCredential[] = [
  { match: "*", token: "GITHUB_TOKEN", sshKey: key("jr2-git-ssh") },
  {
    match: "github.com/ourorg/",
    push: { sshKey: key("deploy-key") },
    sign: { gpgKey: key("signing"), name: "jr2 bot", email: "bot@example.test" },
  },
  { match: "gitlab.com/", token: "GITLAB_TOKEN" },
  { match: "bitbucket.org/public/" },
];

const TOKENS: GitTokens = new Map([
  ["GITHUB_TOKEN", { kind: "literal", value: "ghp_0123456789abcdef" }],
  ["GITLAB_TOKEN", { kind: "secret", secret: "gitlab", key: "token" }],
]);

test("each entry's push folder: what it pushes and signs with, in Flux's key names, and only a literal token has a copy", () => {
  const pushes = gitPushesOf(LIST, TOKENS);
  assert.deepEqual(
    pushes.map((p) => p.match),
    ["*", "github.com/ourorg/", "gitlab.com/"],
    "an entry with nothing it can push with has no folder",
  );
  const [wild, ours, lab] = pushes as [GitPush, GitPush, GitPush];
  const files = (p: GitPush) => p.files.map((f) => `${f.name} ${f.secret}/${f.key}`);
  assert.equal(wild.folder, gitPushSecretName("*"));
  assert.notEqual(wild.folder, gitTokenSecretName("*"), "never the Repo cache's folder");
  assert.deepEqual(files(wild), [
    `entry.json ${wild.folder}/entry.json`,
    "identity jr2-git-ssh/identity",
    "known_hosts jr2-git-ssh/known_hosts",
    // The Effector's helper answers the token itself; no Stand-in of it exists (ADR-0068).
    `password ${wild.folder}/password`,
  ]);
  assert.deepEqual(wild.data, {
    "entry.json": JSON.stringify({ match: "*", order: 0, push: ["ssh", "token"] }),
    password: "ghp_0123456789abcdef",
  });
  // A `push` field is the push credential alone; the signing key is in the same folder. No value of the user's
  // Secrets is in jr2's.
  assert.deepEqual(ours.push, ["ssh"]);
  assert.equal(ours.sign, "gpg");
  assert.deepEqual(files(ours), [
    `entry.json ${ours.folder}/entry.json`,
    "identity deploy-key/identity",
    "known_hosts deploy-key/known_hosts",
    "sign.private.asc signing/private.asc",
  ]);
  assert.deepEqual(Object.keys(ours.data), ["entry.json"]);
  assert.match(ours.data["entry.json"]!, /"sign":\{"format":"gpg","name":"jr2 bot"/);
  // A token that is a key of the user's Secret is that key, by reference.
  assert.deepEqual(files(lab), [`entry.json ${lab.folder}/entry.json`, "password gitlab/token"]);
  assert.deepEqual(Object.keys(lab.data), ["entry.json"]);
  assert.deepEqual(declaredPushKinds(LIST[2]!), ["token"], "as written, it pushes with its token");
});

test("each entry's clone token: a folder of its own, with the value of a literal alone", () => {
  const wild = gitTokenSecretName("*");
  const lab = gitTokenSecretName("gitlab.com/");
  assert.deepEqual(gitClonesOf(LIST, TOKENS), [
    { match: "*", token: "GITHUB_TOKEN", folder: wild, secret: wild, key: "password", value: "ghp_0123456789abcdef" },
    { match: "gitlab.com/", token: "GITLAB_TOKEN", folder: lab, secret: "gitlab", key: "token" },
  ]);
});

test("jr2 up's refusal reads each entry as written: the longest match, its kinds, its signing key", () => {
  const at = 'workflow "w": push "p" pushes Repo Slot "app" (u)';
  const check = (need: { url: string; sign: boolean; squash?: boolean }) =>
    pushRefusal({ at, ...need }, LIST, declaredPushKinds, (entry) => entry.sign !== undefined);
  const ok = check({ url: "git@github.com:ourorg/app.git", sign: true });
  assert.ok("entry" in ok && ok.entry.match === "github.com/ourorg/", "the longest match wins");
  const wild = check({ url: "https://bitbucket.org/x/y.git", sign: false });
  assert.ok("entry" in wild && wild.entry.match === "*", "the wildcard pushes too");
  const https = check({ url: "https://github.com/ourorg/app.git", sign: false });
  assert.ok("refusal" in https && /over https can spend/.test(https.refusal));
  const unsigned = check({ url: "https://bitbucket.org/x/y.git", sign: true });
  assert.ok("refusal" in unsigned && /holds no sign field/.test(unsigned.refusal));
  // ADR-0067: an unsigned squash on an entry with neither sign nor committer.
  const squash = check({ url: "https://bitbucket.org/x/y.git", sign: false, squash: true });
  assert.ok("refusal" in squash && /holds neither sign nor committer/.test(squash.refusal), JSON.stringify(squash));
  const signer = check({ url: "git@github.com:ourorg/app.git", sign: false, squash: true });
  assert.ok("entry" in signer, "an entry with a sign field commits an unsigned squash as its signer");
});

// Each refusal names a fix; following it must clear the refusal, never trade it for the next one
// (defects found in review: a single-segment match that was not a prefix, http told to add a
// token before it was told https, an ssh-only entry told its https url pushes with a token, and a
// push field told to take a second credential).
test("each push refusal names a fix, and the fix it names is accepted", () => {
  const fixes: {
    name: string;
    list: GitCredential[];
    url: string;
    says: RegExp;
    fixed: { list: GitCredential[]; url: string };
  }[] = [
    {
      name: "no entry, a single-segment url",
      list: [],
      url: "https://gitea.local/app.git",
      says: /add one: git: \{ credentials: \[\{ match: "gitea\.local\/", token:/,
      fixed: { list: [{ match: "gitea.local/", token: "T" }], url: "https://gitea.local/app.git" },
    },
    {
      name: "no entry, ssh with a port",
      list: [],
      url: "ssh://git@host:2222/app.git",
      says: /match: "host:2222\/", sshKey:/,
      fixed: { list: [{ match: "host:2222/", sshKey: key("k") }], url: "ssh://git@host:2222/app.git" },
    },
    {
      name: "no entry, http",
      list: [],
      url: "http://git.example.com/org/app.git",
      says: /bind the slot to the https url, and add the entry it then spends: .*match: "git\.example\.com\/org\/", token:/,
      fixed: { list: [{ match: "git.example.com/org/", token: "T" }], url: "https://git.example.com/org/app.git" },
    },
    {
      name: "http, an entry with a token",
      list: [{ match: "*", token: "T" }],
      url: "http://git.example.com/org/app.git",
      says: /bind the slot to the https url \(git\.credentials entry "\*" then pushes with its token\)/,
      fixed: { list: [{ match: "*", token: "T" }], url: "https://git.example.com/org/app.git" },
    },
    {
      name: "http, an ssh-only entry",
      list: [{ match: "git.example.com/", sshKey: key("deploy") }],
      url: "http://git.example.com/org/app.git",
      says: /bind the slot to the ssh url \(git\.credentials entry "git\.example\.com\/" then pushes with its ssh key\)/,
      fixed: { list: [{ match: "git.example.com/", sshKey: key("deploy") }], url: "git@git.example.com:org/app.git" },
    },
    {
      name: "http, a push sshKey entry",
      list: [{ match: "git.example.com/", push: { sshKey: key("deploy") } }],
      url: "http://git.example.com/org/app.git",
      says: /bind the slot to the ssh url/,
      fixed: {
        list: [{ match: "git.example.com/", push: { sshKey: key("deploy") } }],
        url: "ssh://git@git.example.com/org/app.git",
      },
    },
    {
      name: "http, an entry with no credential",
      list: [{ match: "*" }],
      url: "http://git.example.com/org/app.git",
      says: /bind the slot to the https url, and add push: \{ token: .* \} to git\.credentials entry "\*"/,
      fixed: { list: [{ match: "*", push: { token: "T" } }], url: "https://git.example.com/org/app.git" },
    },
    {
      name: "https, a push sshKey entry",
      list: [{ match: "git.example.com/", push: { sshKey: key("deploy") } }],
      url: "https://git.example.com/org/app.git",
      says: /its push field names an ssh key, and a push field names one credential; bind the slot to the ssh url/,
      fixed: {
        list: [{ match: "git.example.com/", push: { sshKey: key("deploy") } }],
        url: "git@git.example.com:org/app.git",
      },
    },
    {
      name: "ssh, a push token entry",
      list: [{ match: "git.example.com/", push: { token: "T" } }],
      url: "git@git.example.com:org/app.git",
      says: /its push field names a token, .*bind the slot to the https url/,
      fixed: {
        list: [{ match: "git.example.com/", push: { token: "T" } }],
        url: "https://git.example.com/org/app.git",
      },
    },
    {
      name: "https, an entry with a clone ssh key only",
      list: [{ match: "*", sshKey: key("deploy") }],
      url: "https://git.example.com/org/app.git",
      says: /add token: "<the name of its entry of secrets>" to it/,
      fixed: { list: [{ match: "*", sshKey: key("deploy"), token: "T" }], url: "https://git.example.com/org/app.git" },
    },
    {
      name: "ssh, an entry with a clone token only",
      list: [{ match: "*", token: "T" }],
      url: "git@git.example.com:org/app.git",
      says: /add sshKey: \{ secretRef: \{ name: "<a Secret with identity and known_hosts>" \} \} to it/,
      fixed: { list: [{ match: "*", token: "T", sshKey: key("deploy") }], url: "git@git.example.com:org/app.git" },
    },
    {
      name: "https, an entry with no credential",
      list: [{ match: "*" }],
      url: "https://git.example.com/org/app.git",
      says: /add push: \{ token: .* \} to it/,
      fixed: { list: [{ match: "*", push: { token: "T" } }], url: "https://git.example.com/org/app.git" },
    },
  ];
  const signs = (entry: GitCredential) => entry.sign !== undefined;
  for (const c of fixes) {
    const before = pushRefusal({ at: "a push", url: c.url, sign: false }, c.list, declaredPushKinds, signs);
    assert.ok("refusal" in before, `${c.name}: refused`);
    assert.match(before.refusal, c.says, c.name);
    const after = pushRefusal({ at: "a push", url: c.fixed.url, sign: false }, c.fixed.list, declaredPushKinds, signs);
    assert.ok("entry" in after, `${c.name}: the fix is accepted — ${"refusal" in after ? after.refusal : ""}`);
    // The fix keeps what the entry pushed with before.
    const was = c.list.length === 0 ? [] : declaredPushKinds(c.list[0]!);
    for (const kind of was) assert.ok(declaredPushKinds(c.fixed.list[0]!).includes(kind), `${c.name}: keeps ${kind}`);
  }
});
