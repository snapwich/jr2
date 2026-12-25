// A reader of the OpenMetrics text that the Orchestrator serves on its metrics port (ADR-0087), for
// the steps that scrape it. It reads the samples, their exemplars and the end mark only: what a step
// asserts. A `_created` line of a counter or a histogram is a sample of its own name.

/** The exemplar at the end of a sample line: its labels, its value, and its time in seconds since
 * the epoch when the line has one. */
export type Exemplar = { labels: Record<string, string>; value: number; time?: number };

/** One sample line: the sample's name, its labels, its value as a number, and its exemplar when the
 * line has one. The exemplar's labels are not the sample's. */
export type Sample = { name: string; labels: Record<string, string>; value: number; exemplar?: Exemplar };

/** The text, read: each sample in order, and whether the last line is `# EOF`. */
export type Scrape = { samples: Sample[]; eof: boolean };

/** The value of a label, with the three escapes of OpenMetrics (`\\`, `\"`, `\n`) read. */
function unescape(text: string): string {
  return text.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c));
}

/** The labels of `line` from the `{` at `from`, and the index after their `}`; a thrown Error that
 * names the line when they do not parse. */
function labelsAt(line: string, from: number): { labels: Record<string, string>; end: number } {
  const labels: Record<string, string> = {};
  if (line[from + 1] === "}") return { labels, end: from + 2 };
  const pair = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"(,|\})/y;
  pair.lastIndex = from + 1;
  for (;;) {
    const m = pair.exec(line);
    if (!m) throw new Error(`not a sample line: ${line}`);
    labels[m[1]!] = unescape(m[2]!);
    if (m[3] === "}") break;
  }
  return { labels, end: pair.lastIndex };
}

/** The exemplar of the text after a sample's value (` # {…} <value> [<time>]`), or a thrown Error
 * that names the line. */
function exemplarOf(line: string, rest: string): Exemplar {
  if (!rest.startsWith("{")) throw new Error(`not an exemplar: ${line}`);
  const { labels, end } = labelsAt(rest, 0);
  const [value, time, more] = rest.slice(end).trim().split(" ");
  if (value === undefined || value === "" || more !== undefined || Number.isNaN(Number(value))) {
    throw new Error(`not an exemplar: ${line}`);
  }
  if (time !== undefined && Number.isNaN(Number(time))) throw new Error(`not an exemplar: ${line}`);
  return { labels, value: Number(value), ...(time !== undefined ? { time: Number(time) } : {}) };
}

/** One sample line, or a thrown Error that names the line. */
function sampleOf(line: string): Sample {
  const brace = line.indexOf("{");
  const space = line.indexOf(" ");
  let name: string;
  let labels: Record<string, string> = {};
  let after: string;
  if (brace === -1 || (space !== -1 && space < brace)) {
    name = line.slice(0, space === -1 ? line.length : space);
    after = space === -1 ? "" : line.slice(space + 1);
  } else {
    name = line.slice(0, brace);
    const read = labelsAt(line, brace);
    labels = read.labels;
    after = line.slice(read.end).trim();
  }
  const mark = after.indexOf(" # ");
  const value = Number((mark === -1 ? after : after.slice(0, mark)).trim().split(" ")[0]);
  const sample: Sample = { name, labels, value };
  if (mark !== -1) sample.exemplar = exemplarOf(line, after.slice(mark + 3));
  return sample;
}

/** Read the text. A sample line that does not parse throws. */
export function readScrape(text: string): Scrape {
  const lines = text.split("\n");
  const eof = lines.at(-1) === "" && lines.at(-2) === "# EOF";
  const samples = lines.filter((l) => l !== "" && !l.startsWith("#")).map(sampleOf);
  return { samples, eof };
}

/** The sum of the samples of one name whose labels have each pair of `where`; 0 when there is none. */
export function sampleSum(scrape: Scrape, name: string, where: Record<string, string> = {}): number {
  return scrape.samples
    .filter((s) => s.name === name && Object.entries(where).every(([k, v]) => s.labels[k] === v))
    .reduce((sum, s) => sum + s.value, 0);
}

/** Whether one sample of that name has each pair of `where`. */
export function hasSample(scrape: Scrape, name: string, where: Record<string, string> = {}): boolean {
  return scrape.samples.some((s) => s.name === name && Object.entries(where).every(([k, v]) => s.labels[k] === v));
}

/** Each label value of the scrape that has one of the `ids` in it: a name made at run time. */
export function valuesNaming(scrape: Scrape, ids: readonly string[]): string[] {
  const found = new Set<string>();
  for (const s of scrape.samples) {
    for (const [k, v] of Object.entries(s.labels)) {
      if (ids.some((id) => id !== "" && v.includes(id))) found.add(`${s.name}{${k}="${v}"}`);
    }
  }
  return [...found];
}
