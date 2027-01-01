// What a Command pod holds (ADR-0067, ADR-0068): the steps of the `carried` workflow, and the path
// segment of the `called` workflow that is refused with nothing sent. Each step reads what the
// Machine routed on, and three of them read more: the live Command pod, the run's feed, and the count
// of the echo, which says how many requests left.

import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  echoCount,
  effectorKeyOf,
  httpOutput,
  kubectl,
  leakOf,
  liveWorkspace,
  operatorReads,
  pemBody,
  podSpec,
  runningCommandPod,
  scanFor,
  secretsOfVolumes,
} from "./kind.steps.ts";
import type { E2EWorld } from "./world.ts";

/** The text that the author of `carried` approved, as the setup writes it in the file. */
const APPROVED = "the approved report\n";
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

type Ran = {
  outcome?: string;
  ok?: boolean;
  code?: number;
  stdout?: string;
  stderr?: string;
  dirty?: boolean;
  files?: Array<{ to: string; sha256: string }>;
};
type Answer = { outcome?: string; status?: number; body?: string; reason?: string; sha256?: string };
type Carried<T> = { sha?: string; first?: T; second?: T };
const carried = async <T>(world: E2EWorld): Promise<Carried<T>> => (await httpOutput(world)) as Carried<T>;

/** The Command pod of the pinned command, from the step that reads it to the one that lets it go. */
const pinnedPods = new WeakMap<E2EWorld, string>();

/** The pod has no volume of a Secret and no folder of secrets, and no env and no file there holds a
 * secret of this Workspace's Effector or the Effector's key (ADR-0068). */
Then(
  "the pinned command's Command pod holds no secret and no key of jr2's",
  { timeout: 420_000 },
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.echoToken && this.echoBearer, "setupKind made this scenario's secrets");
    const pod = await runningCommandPod(this);
    pinnedPods.set(this, pod);
    const spec = await podSpec(this, pod);
    assert.deepEqual(secretsOfVolumes(spec.spec.volumes), [], "the Command pod mounts no Secret");
    const command = spec.spec.containers.find((c) => c.name === "command");
    assert.ok(command, `the Command pod ${pod} has a command container`);
    const mounts = (command.volumeMounts ?? []).map((m) => m.mountPath);
    assert.ok(!mounts.includes("/run/jr2/secrets"), `the Command pod has a folder of secrets: ${mounts.join(", ")}`);
    const key = await effectorKeyOf(this, (await liveWorkspace(this)).custodianPod);
    const found = await scanFor(this, pod, "command", pemBody(key), this.echoToken, this.echoBearer);
    assert.equal(found, "CLEAN", `it holds the Effector's key (#0), echo-token (#1) or echo-bearer (#2): ${found}`);
  },
);

When("the pinned command is let go", async function (this: E2EWorld): Promise<void> {
  const pod = pinnedPods.get(this);
  assert.ok(pod, "the step before found the Command pod");
  await kubectl(this, ["exec", `pod/${pod}`, "-c", "command", "--", "touch", "/work/jr2-e2e-go"]);
});

Then(
  "the pinned command saw the pinned commit alone, in a clean checkout",
  async function (this: E2EWorld): Promise<void> {
    const { sha, first } = await carried<Ran>(this);
    assert.match(sha ?? "", /^[0-9a-f]{40}$/, "the setup gave the id of the approved commit");
    assert.equal(first?.outcome, "exited", JSON.stringify(first));
    assert.equal(first.code, 0, JSON.stringify(first));
    assert.equal(first.stdout, `head=${sha}\nstatus=[]\nuntracked=[]\n${APPROVED}`);
    assert.equal(first.dirty, true, "the output says that the Worktree had an edit that is not committed");
  },
);

Then(
  "the command read the approved file in its Command pod, and its output has the file's sha256",
  async function (this: E2EWorld): Promise<void> {
    const { first } = await carried<Ran>(this);
    assert.equal(first?.outcome, "exited", JSON.stringify(first));
    assert.equal(first.code, 0, JSON.stringify(first));
    // `ls -A` of its folder prints nothing: no file of the commit is there, and the file is apart.
    assert.equal(first.stdout, `the program ran\n${APPROVED}`);
    assert.deepEqual(first.files, [{ to: "out/report.txt", sha256: sha256(APPROVED) }]);
  },
);

/** The program writes its first line before it reads the file, so an empty stdout says that it did
 * not start. That no program ran in the pod is a test of the Effector too (`files_test.go`, with a
 * file that the program would make). */
Then(
  "the same command on the changed file could not start, and nothing was run",
  async function (this: E2EWorld): Promise<void> {
    const { second } = await carried<Ran>(this);
    assert.deepEqual(second, {
      outcome: "exited",
      ok: false,
      code: 127,
      stdout: "",
      stderr: "jr2: out/report.txt: its sha256 is not the expected one; nothing was run\n",
    });
  },
);

Then(
  "the command started in an empty folder, and its file held the secret's value",
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.echoToken, "setupKind made this scenario's echo token");
    const { first } = await carried<Ran>(this);
    assert.equal(first?.outcome, "exited", JSON.stringify(first));
    assert.equal(first.code, 0, JSON.stringify(first));
    // The file's sha256 is the proof of the value: a file with the words `[secret:echo-token]` would
    // read the same after the scrub.
    assert.equal(
      first.stdout,
      "start=[]\nenv=[secret:echo-token]\n_authToken=[secret:echo-token]\n" +
        `${sha256(`_authToken=${this.echoToken}\n`)}\n`,
    );
  },
);

Then(
  "no form of the echo token is in the run's output, its feed or a kept conversation",
  async function (this: E2EWorld): Promise<void> {
    assert.ok(this.echoToken, "setupKind made this scenario's echo token");
    const { feed, conversations } = await operatorReads(this);
    const places = { output: JSON.stringify(await httpOutput(this)), feed, conversations };
    for (const [place, text] of Object.entries(places)) {
      assert.equal(leakOf(text, this.echoToken), undefined, `the ${place} holds a form of the token`);
    }
  },
);

Then(
  "the approved file was sent with its sha256, and the changed file was refused with nothing sent",
  async function (this: E2EWorld): Promise<void> {
    const { first, second } = await carried<Answer>(this);
    assert.equal(first?.outcome, "response", JSON.stringify(first));
    assert.equal(first.status, 200);
    assert.ok(String(first.body).includes(`\nbody ${APPROVED}`), `the file was the body: ${first.body}`);
    assert.equal(first.sha256, sha256(APPROVED), "the output has the sha256 of the bytes that were sent");
    assert.equal(second?.outcome, "refused", JSON.stringify(second));
    assert.ok(second.reason?.includes(`the expected one is ${sha256(APPROVED)}`), JSON.stringify(second));
    assert.equal(await echoCount(this), 1, "the echo got the approved file, and no other request");
  },
);

Then(
  "the call with the path segment {string} is refused, and the echo got only the call with a plain one",
  async function (this: E2EWorld, segment: string): Promise<void> {
    const { climbed, stayed } = (await httpOutput(this)) as { climbed?: Answer; stayed?: Answer };
    assert.equal(climbed?.outcome, "refused", JSON.stringify(climbed));
    assert.ok(climbed.reason?.includes(`path segment 1 is ${JSON.stringify(segment)}`), JSON.stringify(climbed));
    assert.equal(stayed?.outcome, "response", JSON.stringify(stayed));
    assert.equal(await echoCount(this), 1, "one request left the Effector");
  },
);
