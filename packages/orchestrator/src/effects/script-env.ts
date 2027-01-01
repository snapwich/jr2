// The `env` of a program of a Script (ADR-0090): plain values, and never a secret. `$` reads it in the pod, and the
// Orchestrator reads it again.

/** Why a Script takes no secret, and what to write. */
export const NO_SECRET =
  "a Script holds no secret: a program that needs one is a `command` with `secrets`, in a state of its own";

/**
 * Why a program of a Script cannot start with this `env`, or undefined when it can: each value is a plain string. The
 * types say the same, and a `secret()` gets a text that says why (ADR-0090). What runs `$` calls it.
 */
export function envFault(env: Readonly<Record<string, unknown>> | undefined): string | undefined {
  for (const [name, value] of Object.entries(env ?? {})) {
    if (typeof value === "string") continue;
    return holdsSecret(value)
      ? `env: ${name} holds a secret, and \`env\` takes plain values — ${NO_SECRET} (ADR-0090)`
      : `env: ${name} is not a string (ADR-0090)`;
  }
  return undefined;
}

/** Is this a `secret()`, or a `text` with a `secret()` in it? */
const holdsSecret = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  ("secret" in value || ("text" in value && Array.isArray(value.text) && value.text.some(holdsSecret)));
