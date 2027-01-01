// The report of the Requirements (ADR-0089), as `jr2 up` and `jr2 cluster prove` print it and `jr2 status` shows it
// again, read from the text as a person reads it: the header of each RuntimeClass, one row for each Requirement, and each
// node that is left out.

/** The part of the report for one RuntimeClass. */
export type ReportPart = {
  /** What the header says of the RuntimeClass: `RuntimeClass kata-jr2`, or `no RuntimeClass`. */
  runtimeClass: string;
  /** The nodes where a Trial ran. */
  nodes: number;
  rows: Map<string, { state: "proven" | "lowered" | "not proven" | "applied"; text: string }>;
  /** What each line `left out:` says: the node, then the cause. */
  leftOut: Array<{ node: string; why: string }>;
  /** The same of each line `left out for Docker access:`. */
  leftOutForDocker: Array<{ node: string; why: string }>;
  /** The same of each line `left out for a Query:`. The query pod is of no RuntimeClass: its row and its lines come after
   * those of the last one, so the last part has them. */
  leftOutForQuery: Array<{ node: string; why: string }>;
  /** What each line `only for <what>:` says: a node that serves some Workspaces alone. */
  onlyFor: Array<{ what: string; node: string; why: string }>;
};

const HEADER = /^requirements: (\d+) (?:Sandbox )?nodes?, (RuntimeClass \S+|no RuntimeClass)$/;
const ROW =
  /^ {2}(fence|kernel|node reach|limits|privilege|work|docker|query pod|operator) +(proven|lowered|not proven|applied)(?: +(.*))?$/;
const LEFT_OUT = /^ {2}left out(?: for (Docker access|a Query))?: (\S+): (.*)$/;
const ONLY_FOR = /^ {2}only for ([^:]+): (\S+): (.*)$/;

/** The lines of the report in what a command printed, each as it is, or none. */
export function reportLinesIn(said: string): string[] {
  const lines = said.split("\n");
  const first = lines.findIndex((l) => HEADER.test(l));
  if (first < 0) return [];
  const end = lines.findIndex((l, i) => i > first && !HEADER.test(l) && !l.startsWith("  "));
  return lines.slice(first, end < 0 ? undefined : end);
}

/** The report in what a command printed, one part for each RuntimeClass. */
export function reportIn(said: string): ReportPart[] {
  const parts: ReportPart[] = [];
  for (const line of reportLinesIn(said)) {
    const header = HEADER.exec(line);
    if (header)
      parts.push({
        runtimeClass: header[2]!,
        nodes: Number(header[1]),
        rows: new Map(),
        leftOut: [],
        leftOutForDocker: [],
        leftOutForQuery: [],
        onlyFor: [],
      });
    const row = ROW.exec(line);
    if (row) parts.at(-1)!.rows.set(row[1]!, { state: row[2] as "proven", text: row[3] ?? "" });
    const only = ONLY_FOR.exec(line);
    if (only) parts.at(-1)!.onlyFor.push({ what: only[1]!, node: only[2]!, why: only[3]! });
    const left = LEFT_OUT.exec(line);
    if (left) {
      const part = parts.at(-1)!;
      const of = { "Docker access": part.leftOutForDocker, "a Query": part.leftOutForQuery }[left[1]!] ?? part.leftOut;
      of.push({ node: left[2]!, why: left[3]! });
    }
  }
  return parts;
}
