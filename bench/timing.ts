// ADR 0047 §7: where a ticket's wall-clock time went, from the run's ledger. Pure: ledger lines in, seconds out. A
// ticket is a set of jobs: the job, plus its work streams (`<id>.s<n>`) or, in the slices arm, every slice's job.

export type TimedLine = { t?: string; event?: string; job?: string; stage?: string; result?: string };

const at = (l: TimedLine) => (l.t ? Date.parse(l.t) : Number.NaN);
const timed = (lines: TimedLine[], jobs: Set<string>) => lines.filter((l) => l.job && jobs.has(l.job) && !Number.isNaN(at(l)));

/** Pure: from the first ledger line of `jobs` to the last move of any of them (the ticket's span), in seconds; null without one. */
export function ticketSecs(lines: TimedLine[], jobs: Set<string>): number | null {
  const mine = timed(lines, jobs);
  const moves = mine.filter((l) => l.event === "move");
  if (!moves.length) return null;
  return Math.round((Math.max(...moves.map(at)) - Math.min(...mine.map(at))) / 1000);
}

/**
 * Pure: the wall-clock seconds at least one of `jobs` was in `stage`: each job's stays there (from a move into it, or a
 * work stream's first line, as it is made in Build; to the move out, or its last line), overlaps counted once. Null
 * when none was there.
 */
export function stageSecs(lines: TimedLine[], jobs: Set<string>, stage: string): number | null {
  const spans: [number, number][] = [];
  for (const id of jobs) {
    const mine = timed(lines, new Set([id])).sort((a, b) => at(a) - at(b));
    if (!mine.length) continue;
    let from: number | null = mine[0].event !== "move" && mine[0].stage === stage ? at(mine[0]) : null;
    for (const l of mine.filter((x) => x.event === "move")) {
      if (from === null && l.result === stage) from = at(l);
      else if (from !== null && l.stage === stage && l.result !== stage) {
        spans.push([from, at(l)]);
        from = null;
      }
    }
    if (from !== null) spans.push([from, at(mine[mine.length - 1])]);
  }
  if (!spans.length) return null;
  spans.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [s, e] = spans[0];
  for (const [a, b] of spans.slice(1)) {
    if (a <= e) e = Math.max(e, b);
    else {
      total += e - s;
      [s, e] = [a, b];
    }
  }
  return Math.round((total + e - s) / 1000);
}

/** Pure: seconds per lane (summed over sessions), from each lane session's own wall-clock time; only `jobs`' when given. */
export function laneSecs(lanes: { lane: string; secs?: number; job?: string }[], jobs?: Set<string>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of lanes) if (typeof l.secs === "number" && (!jobs || (l.job && jobs.has(l.job)))) out[l.lane] = (out[l.lane] ?? 0) + l.secs;
  return out;
}
