// The median of a `--repeat N` bench: pure math over the runs' result summaries, no files, no clock.
// One run is noise; the median and range of several valid runs is the number two Kitchen versions are compared on.

/**
 * What the aggregate reads from one run's result JSON. `oraclePass`: oracles that passed on staging; `readyCorrect`:
 * tickets held at Ready whose oracle passed on their branch merged onto a scratch staging (absent in older results).
 * A ticket's pass is either; the pass rate arms are compared on is their sum.
 */
export type RunResult = {
  summary: {
    tickets: number;
    oraclePass: number;
    readyCorrect?: number;
    merged: number;
    needsYou: number;
    rounds: number;
    wallSecs: number;
    usd: number;
    invalid?: string;
  };
  tickets: { key: string; oracle: string; readyOracle?: string }[];
};

export type Spread = { median: number; min: number; max: number };

export type Aggregate = {
  /** Runs given, valid or not. */
  runs: number;
  /** Valid runs: the ones the aggregate is over (an invalid run lost the API, not a Kitchen failure). */
  valid: number;
  tickets: number;
  /** Passes, staging and ready-correct together. */
  oraclePass: Spread;
  /** The median of the ready-correct ones among them. */
  readyCorrect: number;
  usd: Spread;
  wallSecs: number;
  merged: number;
  needsYou: number;
  rounds: number;
  /** For each ticket, in the order run, how many valid runs passed its oracle. */
  perTicket: { key: string; passed: number }[];
};

const passed = (t: RunResult["tickets"][number]) => t.oracle === "PASS" || t.readyOracle === "PASS";

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const spread = (xs: number[]): Spread => ({ median: median(xs), min: Math.min(...xs), max: Math.max(...xs) });

/** The aggregate over `runs`' valid ones; null when none is valid. */
export function aggregate(runs: RunResult[]): Aggregate | null {
  const ok = runs.filter((r) => !r.summary.invalid);
  if (!ok.length) return null;
  const keys = [...new Set(ok.flatMap((r) => r.tickets.map((t) => t.key)))];
  return {
    runs: runs.length,
    valid: ok.length,
    tickets: ok[0].summary.tickets,
    oraclePass: spread(ok.map((r) => r.summary.oraclePass + (r.summary.readyCorrect ?? 0))),
    readyCorrect: median(ok.map((r) => r.summary.readyCorrect ?? 0)),
    usd: spread(ok.map((r) => r.summary.usd)),
    wallSecs: Math.round(median(ok.map((r) => r.summary.wallSecs))),
    merged: median(ok.map((r) => r.summary.merged)),
    needsYou: median(ok.map((r) => r.summary.needsYou)),
    rounds: median(ok.map((r) => r.summary.rounds)),
    perTicket: keys.map((key) => ({ key, passed: ok.filter((r) => r.tickets.some((t) => t.key === key && passed(t))).length })),
  };
}

export const wall = (secs: number) => `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s`;

/** `9/10 (8–10)`, `$1.20 ($0.90–$2.10)`: the median, then the range; `· 1 ready` when ready-correct ones are in it. */
export const oracleCell = (g: Aggregate) =>
  `${g.oraclePass.median}/${g.tickets} (${g.oraclePass.min}–${g.oraclePass.max})${g.readyCorrect ? ` · ${g.readyCorrect} ready` : ""}`;
/** One run's: `2/3`, or `2/3 (1 staging + 1 ready)` when a ticket held at Ready was correct. */
export const oracleRunCell = (s: RunResult["summary"]) => {
  const r = s.readyCorrect ?? 0;
  return `${s.oraclePass + r}/${s.tickets}${r ? ` (${s.oraclePass} staging + ${r} ready)` : ""}`;
};
export const usdCell = (g: Aggregate) => `$${g.usd.median.toFixed(2)} ($${g.usd.min.toFixed(2)}–$${g.usd.max.toFixed(2)})`;
export const perTicketCell = (g: Aggregate) => g.perTicket.map((t) => `${t.key} ${t.passed}/${g.valid}`).join(", ");

/** The SUMMARY.md row for the median: same columns as a run's row, mode `median of K`. */
export function aggregateRow(g: Aggregate, o: { date: string; dry: boolean; kitchen: string; preset: string; file: string }): string {
  const mode = `median of ${g.valid}${o.dry ? " (dry)" : ""}`;
  return `| ${o.date} | ${mode} | ${o.kitchen} | ${o.preset} | ${oracleCell(g)} | ${g.merged} | ${g.needsYou} | ${g.rounds} | ${wall(g.wallSecs)} | ${usdCell(g)} | ${perTicketCell(g)} | ${o.file} |`;
}
