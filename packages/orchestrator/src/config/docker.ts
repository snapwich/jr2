// Docker access (ADR-0085): a static option of `workspace()`, and the facts of the Docker daemon that
// both sides read — `jr2 up` (the refusals and the warning of the converge, the admission policy)
// and the Sandbox's pod (the container `dockerd`). One module, so the two sides cannot disagree on a
// name.
//
// The option is `docker?: boolean | { enabled: true, resources? }`. With no value, or `false`, the
// Sandbox has no Docker daemon. With `true`, or the object form, the Sandbox's pod has a container
// `dockerd`, from the Kit image `jr2-dockerd`, privileged in the Sandbox's kernel, whose daemon runs as
// root there: so only a Sandbox on a kernel of its own can have it, and a Workspace that asks for it is
// refused where no node has that Proof (ADR-0089), never given less in silence. The object form holds
// the daemon's share of the Size. A customization can change the value, as it can change the Size: Docker access
// gives Workspace code nothing of jr2's.

import { assertSize, type Size } from "./size.ts";

// The widening that ADR-0085 states, in the shape of the User Container's (ADR-0005, ADR-0060): the
// object form exists for the share alone, so it is never off.
/**
 * Docker access in its object form, with the Docker daemon's part of the Workspace's Size. Write it
 * in the `docker` option of `workspace()` or of `customize()`. That option also takes `true`; use
 * this object form only to give the daemon a part of the Size.
 *
 * Each container that Docker starts runs in the daemon's container and uses its memory. With no
 * part, the daemon's container has no limit of its own, and its containers can use the whole Size
 * of the Sandbox. With a part, jr2 takes it from the part of the container of the Sandbox Image, and
 * a container that Docker starts is killed at the daemon's limit, not at the limit of the Sandbox.
 * `docker run --memory` and the other resource flags hold too, because the daemon is root in the
 * Sandbox's kernel.
 *
 * It refuses, where you write it. `<where>` is `workspace()` or `customize()`:
 *
 * - `<where>: docker.<key> is not accepted — Docker access is true, false or { enabled: true,
 *   resources? } (ADR-0085)`
 * - `<where>: docker.enabled is true in the object form (got <value>) …`
 *
 * `resources` is checked as a {@link Size}, with the same refusals. `jr2 up` refuses a part that
 * leaves the container of the Sandbox Image less than its floor, as it does for the User Container.
 *
 * @example
 * ```ts
 * import { customize } from "@jr2/orchestrator";
 * import { task } from "@jr2/machines";
 *
 * export const machine = customize(task, {
 *   repos: { app: { url: "https://github.com/you/app.git" } },
 *   agents: { coder: { model: "anthropic/claude-haiku-5-5" } },
 *   docker: { enabled: true, resources: { limits: { memory: "1Gi" } } },
 * });
 * ```
 *
 * @see docs/reference/decisions/0085-a-sandbox-runs-on-a-kernel-of-its-own-and-only-such-a-sandbox-gets-docker.md
 * @see docs/reference/decisions/0060-a-workspace-states-its-size-and-jr2-reserves-all-of-it.md
 */
export type DockerDaemon = {
  /** Always `true`: the object form gives the Sandbox a Docker daemon. */
  enabled: true;
  /** The daemon's part of the Workspace's Size, as a Size. jr2 takes it from the part of the
   * container of the Sandbox Image. A field you leave out gives the daemon no limit of its own for
   * it. Default: no part. */
  resources?: Size;
};

/** The `docker` option of a `workspace()` in each of its shapes. */
export type DockerOption = boolean | DockerDaemon;

/** Docker access as jr2 reads it: absent for no daemon, else the daemon's share of the Size. */
export type DockerSeat = { resources?: Size };

/** The `docker` option in either shape, read as the daemon's seat; undefined for `false` or no option. */
export function dockerSeatOf(value: DockerOption | undefined): DockerSeat | undefined {
  if (value === undefined || value === false) return undefined;
  if (value === true) return {};
  return value.resources !== undefined ? { resources: value.resources } : {};
}

/** The pod's container of the Docker daemon (ADR-0005). */
export const DOCKERD_CONTAINER = "dockerd";

/** The admission policy (and its binding) that keeps a privileged container of a Sandbox on jr2's
 * RuntimeClass (ADR-0085). */
export const SANDBOX_PRIVILEGED_POLICY = "jr2-sandbox-privileged";

/**
 * Refuse a `docker` value where it is written (ADR-0085): a boolean, or a {@link DockerDaemon} whose
 * share is a Size. `where` names the caller: `workspace()` or `customize()`.
 */
export function assertDockerAccess(where: string, value: unknown): asserts value is DockerOption {
  if (typeof value === "boolean") return;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `${where}: \`docker\` is true, false or { enabled: true, resources? } (got ${JSON.stringify(value)}) — true ` +
        "gives the Sandbox a Docker daemon in a container of its pod, and it needs a Sandbox on a kernel of its own " +
        "(ADR-0085).",
    );
  }
  for (const key of Object.keys(value)) {
    if (key !== "enabled" && key !== "resources") {
      throw new Error(
        `${where}: docker.${key} is not accepted — Docker access is true, false or { enabled: true, resources? } ` +
          "(ADR-0085)",
      );
    }
  }
  const enabled = (value as { enabled?: unknown }).enabled;
  if (enabled !== true) {
    throw new Error(
      `${where}: docker.enabled is true in the object form (got ${JSON.stringify(enabled)}) — the object form gives ` +
        "the Docker daemon a part of the Size; write docker: false for no daemon (ADR-0085).",
    );
  }
  const resources = (value as { resources?: unknown }).resources;
  if (resources !== undefined) assertSize(`${where} docker.resources`, resources);
}
