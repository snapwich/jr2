// Docker access (ADR-0085): a static option of `workspace()`, and the facts of the Docker daemon that
// both sides read — `jr2 up` (the refusals of the converge, the admission policy) and the Sandbox port
// (the pod's container `dockerd`). One module, so the two sides cannot disagree on a number.
//
// The option has the values "none" and "rootless". "none" is the default: the Sandbox has no Docker
// daemon. A Sandbox with Docker access has a container `dockerd`, from the Kit image `jr2-dockerd`,
// privileged in the guest of its VM: so only a Sandbox on a kernel of its own can have it, and a
// Workspace that asks for it in the node's-kernel case is refused, never given less in silence.

/** The values of Docker access that a `workspace()` and a `customize()` accept. */
export type DockerAccess = "none" | "rootless";

/** Each value of {@link DockerAccess}, in order. */
export const DOCKER_ACCESS: readonly DockerAccess[] = ["none", "rootless"];

/** The pod's container of the Docker daemon (ADR-0005). */
export const DOCKERD_CONTAINER = "dockerd";

/** The daemon's port on the pod's loopback. The Harness container's `DOCKER_HOST` names it. */
export const DOCKERD_PORT = 2375;

/** What the Harness container's `DOCKER_HOST` holds: the daemon's TCP listener on the loopback. */
export const DOCKER_HOST = `tcp://127.0.0.1:${DOCKERD_PORT}`;

/**
 * The uid of the rootless daemon in the guest, which no seat of jr2 uses (ADR-0085). Not 1000, the
 * uid of Docker's own rootless image, because 1000 is the fallback seat's uid (ADR-0037). The start
 * script of the Kit image `jr2-dockerd` (`deploy/dockerd/jr2-dockerd`) holds the same number.
 */
export const DOCKERD_UID = 2375;

/** Where the daemon's container mounts its own emptyDir for Docker's data. */
export const DOCKER_DATA_MOUNT = "/var/lib/jr2-docker";

/** The pod volume of Docker's data. */
export const DOCKER_DATA_VOLUME = "docker-data";

/** The admission policy (and its binding) that keeps a privileged container of a Sandbox on jr2's
 * RuntimeClass (ADR-0085). */
export const SANDBOX_PRIVILEGED_POLICY = "jr2-sandbox-privileged";

/**
 * Refuse a value of `docker` that is not a {@link DockerAccess}, where it is written. `where` names
 * the caller: `workspace()` or `customize()`. "rootful" has a reason of its own: neither one gives it.
 */
export function assertDockerAccess(where: string, value: unknown): asserts value is DockerAccess {
  if (value === "none" || value === "rootless") return;
  throw new Error(
    `${where}: \`docker\` is "none" or "rootless" (got ${JSON.stringify(value)}) — "rootless" gives the Sandbox a ` +
      "Docker daemon in a container of its pod, and it needs a Sandbox on a kernel of its own (ADR-0085).",
  );
}

/** The USER of an image that runs as the daemon's uid: the uid alone, or `uid:gid`. */
export function isDockerdUser(user: string): boolean {
  return user.split(":")[0]!.trim() === String(DOCKERD_UID);
}
