// Docker access (ADR-0085): a static option of `workspace()`, and the facts of the Docker daemon that
// both sides read — `jr2 up` (the refusals and the warnings of the converge, the admission policy)
// and the Sandbox port (the pod's container `dockerd`). One module, so the two sides cannot disagree
// on a number.
//
// The option has the values "none", "rootless" and "rootful", or the object `{ access, resources }`
// whose other key is the daemon's share of the Size. "none" is the default: the Sandbox has no Docker
// daemon. A Sandbox with Docker access has a container `dockerd`, from the Kit image `jr2-dockerd`,
// privileged in the guest of its VM: so only a Sandbox on a kernel of its own can have it, and a
// Workspace that asks for it in the node's-kernel case is refused, never given less in silence.
// "rootful" is the Machine author's word alone: a customization can lower the value, and raise
// "none" to "rootless", and never set "rootful".

import { assertSize, type Size } from "./size.ts";

/** The values of Docker access that a `workspace()` accepts. */
export type DockerAccess = "none" | "rootless" | "rootful";

/** Each value of {@link DockerAccess}, in order. */
export const DOCKER_ACCESS: readonly DockerAccess[] = ["none", "rootless", "rootful"];

// The widening that ADR-0085 states, in the shape of the User Container's (ADR-0005, ADR-0060): the
// object form exists for the share alone, so its access is never "none".
/**
 * Docker access in its object form: as whom the Docker daemon runs, and its part of the Workspace's
 * Size. Write it in the `docker` option of `workspace()`, or of `customize()` with `access:
 * "rootless"`. That option also takes the value as a string; use this object form only to give the
 * daemon a part of the Size.
 *
 * Each container that Docker starts runs in the daemon's container and uses its memory. With no
 * part, the daemon's container has no limit of its own, and its containers can use the whole Size
 * of the Sandbox. With a part, jr2 takes it from the Harness container's part, and a container that
 * Docker starts is killed at the daemon's limit, not at the limit of the Sandbox.
 *
 * It refuses, where you write it. `<where>` is `workspace()` or `customize()`:
 *
 * - `<where>: docker.<key> is not accepted — Docker access is "none", "rootless", "rootful" or
 *   { access, resources? } (ADR-0085)`
 * - `<where>: docker.access is "rootless" or "rootful" in the object form (got <value>) …`
 *
 * `resources` is checked as a {@link Size}, with the same refusals. `jr2 up` refuses a part that
 * leaves the Harness container less than its floor, as it does for the User Container.
 *
 * @example
 * ```ts
 * import { customize } from "@jr2/orchestrator";
 * import { task } from "@jr2/machines";
 *
 * export const machine = customize(task, {
 *   repos: { app: { url: "https://github.com/you/app.git" } },
 *   agents: { coder: { model: "anthropic/claude-haiku-5-5" } },
 *   docker: { access: "rootless", resources: { limits: { memory: "1Gi" } } },
 * });
 * ```
 *
 * @see docs/reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md
 * @see docs/reference/decisions/0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md
 */
export type DockerDaemon = {
  /** As whom the daemon runs: `"rootless"`, or `"rootful"`, which only a `workspace()` can write. */
  access: "rootless" | "rootful";
  /** The daemon's part of the Workspace's Size, as a Size. jr2 takes it from the Harness
   * container's part. A field you leave out gives the daemon no limit of its own for it. Default:
   * no part. */
  resources?: Size;
};

/** The `docker` option of a `workspace()` in each of its shapes. */
export type DockerOption = DockerAccess | DockerDaemon;

/** Docker access as jr2 reads it: absent for "none", else the daemon's access and its share. */
export type DockerSeat = { access: "rootless" | "rootful"; resources?: Size };

/** The `docker` option in either shape, read as its two halves; undefined for "none" or no option. */
export function dockerSeatOf(value: DockerOption | undefined): DockerSeat | undefined {
  if (value === undefined || value === "none") return undefined;
  if (typeof value === "string") return { access: value };
  return { access: value.access, ...(value.resources !== undefined ? { resources: value.resources } : {}) };
}

/** The pod's container of the Docker daemon (ADR-0005). */
export const DOCKERD_CONTAINER = "dockerd";

/** The daemon's port on the pod's loopback. The Harness container's `DOCKER_HOST` names it. */
export const DOCKERD_PORT = 2375;

/** What the Harness container's `DOCKER_HOST` holds: the daemon's TCP listener on the loopback. */
export const DOCKER_HOST = `tcp://127.0.0.1:${DOCKERD_PORT}`;

/**
 * The uid of the rootless daemon in the guest, which no seat of jr2 uses (ADR-0085). Not 1000, the
 * uid of Docker's own rootless image, because 1000 is the fallback seat's uid (ADR-0037). The start
 * script of the Kit image `jr2-dockerd` (`deploy/dockerd/jr2-dockerd`) holds the same number, and a
 * unit test compares the two.
 */
export const DOCKERD_UID = 2375;

/**
 * The subordinate uids of the rootless daemon in the guest (ADR-0085): its `/etc/subuid` (and
 * `/etc/subgid`) range, which the start script writes. Root in a container of the daemon is
 * {@link DOCKERD_UID} in the guest, and its uid `n` (from 1) is the guest's uid
 * `first + n - 1`. Root in such a container holds each capability over a file of a uid of
 * the daemon, so each uid of this range is the daemon's as much as {@link DOCKERD_UID} is. The
 * start script holds the same numbers, and a unit test compares them.
 */
export const DOCKERD_SUBUIDS = { first: 100_000, count: 65_536 } as const;

/** The last uid of {@link DOCKERD_SUBUIDS}. */
const DOCKERD_SUBUID_LAST = DOCKERD_SUBUIDS.first + DOCKERD_SUBUIDS.count - 1;

/** The uids of the rootless daemon in the guest, as a message names them. */
export const DOCKERD_UIDS_TEXT = `${DOCKERD_UID} and ${DOCKERD_SUBUIDS.first} to ${DOCKERD_SUBUID_LAST}`;

/** True for a uid of the rootless daemon in the guest: {@link DOCKERD_UID}, or one of its
 * subordinate range {@link DOCKERD_SUBUIDS}. No container of a pod with rootless Docker access but
 * the daemon's may run as one (ADR-0085). */
export function isDockerdUid(uid: number): boolean {
  return uid === DOCKERD_UID || (uid >= DOCKERD_SUBUIDS.first && uid <= DOCKERD_SUBUID_LAST);
}

/** Where the daemon's container mounts its own emptyDir for Docker's data. */
export const DOCKER_DATA_MOUNT = "/var/lib/jr2-docker";

/** The pod volume of Docker's data. */
export const DOCKER_DATA_VOLUME = "docker-data";

/** The admission policy (and its binding) that keeps a privileged container of a Sandbox on jr2's
 * RuntimeClass (ADR-0085). */
export const SANDBOX_PRIVILEGED_POLICY = "jr2-sandbox-privileged";

/**
 * Refuse a `docker` value where it is written (ADR-0085): a {@link DockerAccess}, or a
 * {@link DockerDaemon} whose share is a Size. `where` names the caller: `workspace()` or
 * `customize()`. A `customize()` never gives "rootful": only the Machine's author gives Workspace
 * code root in the guest, by that name on the `workspace()`.
 */
export function assertDockerAccess(where: string, value: unknown): asserts value is DockerOption {
  const composer = where === "customize()";
  const access = typeof value === "object" && value !== null ? (value as { access?: unknown }).access : value;
  if (access === "rootful" && composer) {
    throw new Error(
      `${where}: \`docker\` cannot be "rootful": only the Machine's author gives Workspace code root in the guest, ` +
        'by that name on its workspace(). A customization can lower Docker access, or raise "none" to "rootless" ' +
        "(ADR-0085).",
    );
  }
  if (typeof value === "string" && (DOCKER_ACCESS as readonly string[]).includes(value)) return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `${where}: \`docker\` is "none", "rootless"${composer ? "" : ', "rootful"'} or { access, resources? } (got ` +
        `${JSON.stringify(value)}) — "rootless" gives the Sandbox a Docker daemon in a container of its pod, and it ` +
        "needs a Sandbox on a kernel of its own (ADR-0085).",
    );
  }
  for (const key of Object.keys(value)) {
    if (key !== "access" && key !== "resources") {
      throw new Error(
        `${where}: docker.${key} is not accepted — Docker access is "none", "rootless"${composer ? "" : ', "rootful"'} ` +
          "or { access, resources? } (ADR-0085)",
      );
    }
  }
  if (access !== "rootless" && access !== "rootful") {
    throw new Error(
      `${where}: docker.access is "rootless"${composer ? "" : ' or "rootful"'} in the object form (got ` +
        `${JSON.stringify(access)}) — the object form gives the Docker daemon a part of the Size, and "none" has ` +
        "no daemon (ADR-0085).",
    );
  }
  const resources = (value as { resources?: unknown }).resources;
  if (resources !== undefined) assertSize(`${where} docker.resources`, resources);
}

/** The `USER` of an image that runs as a uid of the daemon ({@link isDockerdUid}): the uid alone, or
 * `uid:gid`. A user by name is false: jr2 does not read the image's `/etc/passwd`, and the
 * provision reads the container's uid off the pod. */
export function isDockerdUser(user: string): boolean {
  const uid = user.split(":")[0]!.trim();
  return /^\d+$/.test(uid) && isDockerdUid(Number(uid));
}
