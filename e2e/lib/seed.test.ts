// The seed Repo's init container (ADR-0051, ADR-0053): a node restart re-runs it on the same
// emptyDir, so it must succeed there and keep what scenarios pushed. Run with the host's git and sh,
// on temp dirs in place of `/srv` and `/tmp/w`.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { lfsPointer, lfsRepoScript, makeRepoScript, MANIFEST, pushRemoteLogScript, type LfsRepoSpec } from "./seed.ts";

const exec = promisify(execFile);

/** Every temp dir a test made, removed once the file's tests are done. */
const roots: string[] = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "seed-"));
  roots.push(root);
  return root;
}

test("the make-repo script runs again on the same volume, and keeps a branch a scenario pushed", async () => {
  const root = await tempRoot();
  const srv = join(root, "srv");
  await mkdir(srv);
  const script = makeRepoScript(srv, join(root, "w"));

  await exec("sh", ["-ec", script]);
  const main = (await exec("git", ["-C", join(srv, "app.git"), "rev-parse", "main"])).stdout.trim();
  await exec("git", ["-C", join(srv, "app.git"), "branch", "pushed", main]);

  // A node restart: the init container runs again over the same emptyDir.
  await exec("sh", ["-ec", script]);
  assert.equal((await exec("git", ["-C", join(srv, "app.git"), "rev-parse", "main"])).stdout.trim(), main);
  assert.equal((await exec("git", ["-C", join(srv, "app.git"), "rev-parse", "pushed"])).stdout.trim(), main);
  await exec("git", ["-C", join(srv, "other.git"), "rev-parse", "main"]);
  // The push remote (ADR-0067): app's content, its own repository.
  await exec("git", ["-C", join(srv, "push.git"), "rev-parse", "main"]);
  // The GPG push remote (ADR-0068): the same content, its own repository.
  await exec("git", ["-C", join(srv, "gpg.git"), "rev-parse", "main"]);
});

test("a run cut halfway leaves nothing a second run mistakes for done", async () => {
  const root = await tempRoot();
  const srv = join(root, "srv");
  await mkdir(join(srv, "app.git.new"), { recursive: true }); // the half-made clone of a cut run
  await exec("sh", ["-ec", makeRepoScript(srv, join(root, "w"))]);
  await exec("git", ["-C", join(srv, "app.git"), "rev-parse", "main"]);
});

test("an LFS repository holds canonical pointers on main and its branches, and names the seed's LFS server", async () => {
  const root = await tempRoot();
  const srv = join(root, "srv");
  await mkdir(srv);
  const a = { oid: "a".repeat(64), size: 10 };
  const b = { oid: "b".repeat(64), size: 2048 };
  const c = { oid: "c".repeat(64), size: 7 };
  const spec: LfsRepoSpec = {
    main: [{ "big.bin": a }, { "big.bin": b, "d/other.bin": c }],
    branches: { side: { "big.bin": c } },
  };
  // The host's global config may have a git-lfs filter, which would smudge.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  await exec("sh", ["-ec", lfsRepoScript(srv, join(root, "w"), "lfs-x", spec)], { env });
  const repo = join(srv, "lfs-x.git");
  const show = async (spec: string) => (await exec("git", ["-C", repo, "show", spec])).stdout;
  assert.equal(await show("main~1:big.bin"), lfsPointer(a));
  assert.equal(await show("main:big.bin"), lfsPointer(b));
  assert.equal(await show("main:d/other.bin"), lfsPointer(c));
  assert.equal(await show("side:big.bin"), lfsPointer(c));
  assert.equal((await exec("git", ["-C", repo, "rev-list", "--count", "main"])).stdout.trim(), "3");
  assert.match(await show("main:.gitattributes"), /^\*\.bin filter=lfs diff=lfs merge=lfs -text$/m);
  const url = await exec("git", ["config", "--blob", "main:.lfsconfig", "lfs.url"], { cwd: repo });
  assert.equal(url.stdout.trim(), "http://seed.jr2-e2e-seed.svc.cluster.local:22/lfs/lfs-x/info/lfs");
  // git-lfs reads each one as a pointer, when the host has git-lfs.
  const lfs = await exec("git", ["lfs", "version"]).catch(() => undefined);
  if (lfs !== undefined) {
    const listed = await exec("git", ["lfs", "ls-files", "--long", "main"], { cwd: repo });
    assert.match(listed.stdout, new RegExp(`${b.oid} [-*] big.bin`));
    assert.match(listed.stdout, new RegExp(`${c.oid} [-*] d/other.bin`));
  }
  // The dumb HTTP protocol reads the refs that update-server-info wrote.
  assert.match((await exec("cat", [join(repo, "info", "refs")])).stdout, /refs\/heads\/side/);
});

test("a branch of branchServers names its own LFS server, and a repository with no .lfsconfig keeps its objects in its own store", async () => {
  const root = await tempRoot();
  const srv = join(root, "srv");
  const pending = join(root, "pending");
  await mkdir(srv);
  await mkdir(pending);
  const a = { oid: "a".repeat(64), size: 3 };
  const c = { oid: "c".repeat(64), size: 5 };
  await writeFile(join(pending, a.oid), "aaa");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const named = (repo: string, rev: string) =>
    exec("git", ["config", "--blob", `${rev}:.lfsconfig`, "lfs.url"], { cwd: repo }).then(
      (r) => r.stdout.trim(),
      () => undefined,
    );

  const spec: LfsRepoSpec = {
    main: [{ "big.bin": a }],
    branches: { evil: { "x.bin": c } },
    branchServers: { evil: "lfs-other" },
  };
  await exec("sh", ["-ec", lfsRepoScript(srv, join(root, "w"), "lfs-y", spec)], { env });
  const y = join(srv, "lfs-y.git");
  assert.equal(await named(y, "main"), "http://seed.jr2-e2e-seed.svc.cluster.local:22/lfs/lfs-y/info/lfs");
  assert.equal(await named(y, "evil"), "http://seed.jr2-e2e-seed.svc.cluster.local:22/lfs/lfs-other/info/lfs");

  const pure: LfsRepoSpec = { main: [{ "big.bin": a }], lfsconfig: false };
  await exec("sh", ["-ec", lfsRepoScript(srv, join(root, "w"), "lfs-z", pure, { objects: pending })], { env });
  const z = join(srv, "lfs-z.git");
  assert.equal(await named(z, "main"), undefined, "no commit has a .lfsconfig");
  assert.equal((await exec("git", ["-C", z, "show", "main:big.bin"])).stdout, lfsPointer(a));
  assert.equal(await readFile(join(z, "lfs", "objects", "aa", "aa", a.oid), "utf8"), "aaa");
  await assert.rejects(stat(pending), "the pending folder is gone");
});

test("the seed's name resolves to an address outside the cluster's ranges: its pod is on the node's network, its Service headless (ADR-0051, ADR-0084)", () => {
  // The Repo cache's policy and each Custodian's proxy refuse the pod and Service ranges, as for any remote.
  const docs = MANIFEST.split(/^---$/m);
  const doc = (kind: string, name: string) =>
    docs.find((d) => new RegExp(`^kind: ${kind}$`, "m").test(d) && new RegExp(`^  name: ${name}$`, "m").test(d));
  const deployment = doc("Deployment", "seed");
  const service = doc("Service", "seed");
  assert.ok(deployment && service);
  assert.match(deployment, /^      hostNetwork: true$/m, "the seed's pod has the node's address");
  assert.match(
    deployment,
    /^    type: Recreate$/m,
    "a new pod takes the node's ports only after the old one gave them back",
  );
  assert.match(
    service,
    /^  clusterIP: None$/m,
    "kube-dns answers the seed's name with the pod's address, not a Service address",
  );
});

test("the push remote's log from main to a published commit: read-only git in push.git, the commit checked", () => {
  const c = "c".repeat(40);
  assert.equal(
    pushRemoteLogScript(c),
    `git -c safe.directory='*' -C /srv/push.git log --format='%H %an <%ae> | %cn <%ce> | %s' main..${c}`,
  );
  assert.throws(() => pushRemoteLogScript("main; rm -rf /srv"), /a commit id/);
});
