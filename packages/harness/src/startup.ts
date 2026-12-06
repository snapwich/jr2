// PATH and HOME of the domain's env (ADR-0037, ADR-0076). The Harness is in a Custodian, outside
// the Sandbox: the guest agent sets the umask, the PATH append and git's default identity for each
// program that it starts (ADR-0037). The Harness still makes the domain's env from the guest
// agent's start env (`children.ts`), and that env gets PATH and HOME from here, with the reasons:
//
//   - `/opt/jr2/bin` APPENDED to PATH, never prepended (ADR-0037): the image's own toolchain wins
//     where present and jr2's programs are the fallback. Prepending would silently shadow a pinned
//     toolchain inside the user's own image.
//   - `HOME` filled only when the image left it empty, matching the pod template's no-`USER`
//     fallback (uid 1000, `HOME=/home/jr2`). A real toolchain wants `~/.npm`, `~/.cargo`, `~/.cache`;
//     git with no `HOME` at all fails obscurely.

/** Where the Sandbox's `/opt/jr2` puts jr2's programs (ADR-0037). */
export const RUNTIME_BIN = "/opt/jr2/bin";

/** The home that the pod template gives an image that declares no `USER` (ADR-0037). */
export const FALLBACK_HOME = "/home/jr2";

/**
 * The PATH a process gets when its image cleared the variable. Appending `/opt/jr2/bin` to nothing
 * would leave a PATH holding jr2's bin ALONE — the user's toolchain deleted, which is the exact
 * failure appending exists to avoid — so a POSIX-default base goes underneath it first.
 */
const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/**
 * PATH and HOME on `env`: the domain's env, which is made from the guest agent's start env
 * (`children.ts`, ADR-0076). Idempotent on PATH: the entry does not accumulate.
 */
export function conditionPathAndHome(env: Record<string, string | undefined>): void {
  // An EMPTY PATH entry means "the current directory" to every exec that walks PATH, and the
  // current directory here is agent-authored `/work` — so empties are dropped rather than carried.
  const entries = (env.PATH ?? "").split(":").filter((entry) => entry.length > 0);
  if (entries.length === 0) entries.push(...DEFAULT_PATH.split(":"));
  if (!entries.includes(RUNTIME_BIN)) entries.push(RUNTIME_BIN);
  env.PATH = entries.join(":");

  if (!env.HOME) env.HOME = FALLBACK_HOME;
}
