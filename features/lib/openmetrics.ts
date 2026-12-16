// A reader of the OpenMetrics text that the Orchestrator serves on its metrics port (ADR-0087), for
// the steps that scrape it. It reads the samples and the end mark only: what a step asserts.

/** One sample line: the sample's name, its labels, and its value as a number. */
export type Sample = { name: string; labels: Record<string, string>; value: number };

/** The text, read: each sample in order, and whether the last line is `# EOF`. */
export type Scrape = { samples: Sample[]; eof: boolean };

/** The value of a label, with the three escapes of OpenMetrics (`\\`, `\"`, `\n`) read. */
function unescape(text: string): string {
  return text.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c));
}

/** One sample line, or a thrown Error that names the line. */
function sampleOf(line: string): Sample {
  const brace = line.indexOf("{");
  const space = line.indexOf(" ");
  if (brace === -1 || (space !== -1 && space < brace)) {
    const [name, value] = line.split(" ");
    return { name: name!, labels: {}, value: Number(value) };
  }
  const name = line.slice(0, brace);
  const labels: Record<string, string> = {};
  const pair = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"(,|\})/y;
  pair.lastIndex = brace + 1;
  for (;;) {
    const m = pair.exec(line);
    if (!m) throw new Error(`not a sample line: ${line}`);
    labels[m[1]!] = unescape(m[2]!);
    if (m[3] === "}") break;
  }
  const rest = line.slice(pair.lastIndex).trim().split(" ");
  return { name, labels, value: Number(rest[0]) };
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
