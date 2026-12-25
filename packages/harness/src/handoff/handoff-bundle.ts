// The source Harness's half of a Handoff (ADR-0080): `POST /handoff` runs the bundle step for the
// parent Agent and answers with its files as one stream of `HandoffFrame`s (wire.ts). The step is
// code of this process (`bundleGuest`, handoff-guest.ts), and only its git commands and its reads run
// in the Sandbox, through the guest agent (ADR-0076, ADR-0084).

import type { ChildPolicy } from "../guest/children.ts";
import { pathFault } from "../repo/cut.ts";
import { bundleGuest } from "./handoff-guest.ts";
import type { ImageGit } from "../repo/repo-network.ts";
import {
  HANDOFF_DEADLINE_MS,
  HANDOFF_MAX_BYTES,
  HANDOFF_MAX_OBJECTS,
  type HandoffRequest,
} from "@jr2/agent-protocol/wire";

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** What `POST /handoff` refuses before anything runs: a body that is not a Handoff request. */
export function handoffRequestFault(body: unknown, workRoot = "/work"): string | undefined {
  if (typeof body !== "object" || body === null) return "a Handoff request is an object";
  const b = body as Record<string, unknown>;
  const bad = pathFault(b.path, workRoot);
  if (bad !== undefined) return bad;
  if (typeof b.head !== "string" || !COMMIT.test(b.head)) return "head is not a full commit id";
  return undefined;
}

export type BundleOptions = {
  /** Where the Repo Slots are. Default `/work`. */
  workRoot?: string;
  /** Default {@link HANDOFF_MAX_BYTES}. */
  maxBytes?: number;
  /** Default {@link HANDOFF_MAX_OBJECTS}. */
  maxObjects?: number;
  /** Default {@link HANDOFF_DEADLINE_MS}. */
  deadlineMs?: number;
  /** The bytes the stream holds before it pauses the step. */
  highWaterMark?: number;
  /** The image's git, a seam of the tests (`BundleGuestOptions.git`). */
  git?: ImageGit;
};

/**
 * Run the bundle step for `req` in the domain of `children`, and answer its files as a stream of
 * frames. The stream always ends with one terminal frame (`end`, `nothing`, `refused` or `unknown`)
 * and never errors.
 */
export function bundleHandoff(
  children: ChildPolicy,
  req: HandoffRequest,
  opts: BundleOptions = {},
): ReadableStream<Uint8Array> {
  return bundleGuest(children, req, {
    workRoot: opts.workRoot ?? "/work",
    maxBytes: opts.maxBytes ?? HANDOFF_MAX_BYTES,
    maxObjects: opts.maxObjects ?? HANDOFF_MAX_OBJECTS,
    deadlineMs: opts.deadlineMs ?? HANDOFF_DEADLINE_MS,
    ...(opts.highWaterMark !== undefined ? { highWaterMark: opts.highWaterMark } : {}),
    ...(opts.git !== undefined ? { git: opts.git } : {}),
  });
}
