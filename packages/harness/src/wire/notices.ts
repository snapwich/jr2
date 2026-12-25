// The notices this Harness can word (ADR-0062): an admission's, and a surface read's at a step
// boundary. A kind it does not know is a newer Orchestrator's — skew (ADR-0027) — and a notice
// missing its facts cannot be said truly; both are dropped rather than rendered as half a sentence.

import {
  KILL_CAUSES,
  MAX_KILLED_PROCESSES,
  type Notice,
  type PickAnswer,
  type SteeringMessage,
} from "@jr2/agent-protocol/wire";

/** The notices in `value` that this Harness can word. Garbage in the slot is none. */
export function noticesOf(value: unknown): { notices?: Notice[] } {
  if (!Array.isArray(value)) return {};
  const notices = value.filter(isNotice);
  return notices.length > 0 ? { notices } : {};
}

/** True for a notice this Harness can word. */
export function isNotice(n: unknown): n is Notice {
  const str = (v: unknown) => typeof v === "string";
  if (typeof n !== "object" || n === null) return false;
  const { kind, scope, agent, peak, limit, reason, processes, cause } = n as Record<string, unknown>;
  if (kind === "memory-limit") {
    // No `agent`: every kill read from the pod's list names no Turn. `processes`: the count of a
    // kernel kill (ADR-0061), which the words say as it is, so only a count jr2 can give.
    return (
      scope === "workspace" &&
      (agent === undefined || str(agent)) &&
      (limit === undefined ? peak === undefined : str(limit)) &&
      (peak === undefined || str(peak)) &&
      (processes === undefined ||
        (typeof processes === "number" &&
          Number.isInteger(processes) &&
          processes >= 1 &&
          processes <= MAX_KILLED_PROCESSES)) &&
      // `cause`: why the kernel killed, only with a count, and only a cause this Harness can word.
      (cause === undefined || (processes !== undefined && (KILL_CAUSES as readonly unknown[]).includes(cause)))
    );
  }
  if (kind === "sandbox-restart") {
    // `cause` is the one cause jr2 can say of a container's end; a limit only with it.
    return (
      scope === "workspace" &&
      (cause === undefined ? limit === undefined : cause === "memory" && (limit === undefined || str(limit)))
    );
  }
  if (kind === "pick-answer") {
    const { pick, cut, answer, stopped } = n as Record<string, unknown>;
    return (
      scope === "conversation" &&
      str(pick) &&
      typeof cut === "boolean" &&
      isPickAnswer(answer) &&
      (stopped === undefined || stopped === true)
    );
  }
  return kind === "conversation-new" && scope === "conversation" && str(reason);
}

/** The Steering messages in `value` that this Harness can frame (ADR-0002). Garbage is none. */
export function steeringOf(value: unknown): { steering?: SteeringMessage[] } {
  if (!Array.isArray(value)) return {};
  const steering = value.filter(isSteering);
  return steering.length > 0 ? { steering } : {};
}

/** True for a Steering message this Harness can frame: a text, and an author it knows. An author
 * it does not know is a newer Orchestrator's, and a frame that names no author would say less than
 * the truth, so the message is dropped. */
export function isSteering(m: unknown): m is SteeringMessage {
  const str = (v: unknown) => typeof v === "string";
  if (typeof m !== "object" || m === null) return false;
  const { kind, scope, text, author, at } = m as Record<string, unknown>;
  if (kind !== "steering" || scope !== "slot" || !str(text) || !str(at)) return false;
  if (typeof author !== "object" || author === null) return false;
  const a = author as Record<string, unknown>;
  if (a.kind === "caller") {
    return (
      (a.via === "token" || a.via === "jwt" || a.via === "hook") &&
      str(a.name) &&
      (a.onBehalfOf === undefined || str(a.onBehalfOf))
    );
  }
  if (a.kind !== "machine") return false;
  if (a.from === undefined) return true;
  if (typeof a.from !== "object" || a.from === null) return false;
  const { party, id } = a.from as Record<string, unknown>;
  return (party === "agent" || party === "gate") && str(id);
}

/** A pick answer's facts this Harness can word (ADR-0024, ADR-0067): absent (no reply came), a
 * party's event with its payload, a child's output, or what the Machine's `answer` action set. */
function isPickAnswer(value: unknown): value is PickAnswer | undefined {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null) return false;
  const { kind, event, payload, sender, actor } = value as Record<string, unknown>;
  if (kind === "output") return typeof actor === "string" && "output" in value;
  if (kind === "answer") return "value" in value;
  if (kind !== "event" || typeof event !== "string") return false;
  if (typeof payload !== "object" || payload === null) return false;
  if (sender === undefined) return true;
  if (typeof sender !== "object" || sender === null) return false;
  const { party, id } = sender as Record<string, unknown>;
  return (party === "agent" || party === "gate") && typeof id === "string";
}
