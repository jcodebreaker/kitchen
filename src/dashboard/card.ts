// What a job's card and panel say beyond its job.json, read from its folder: the question it asks, what it waits for,
// its criteria with QA's results, the check running now, its work streams. Read-only.
import fs from "node:fs";
import path from "node:path";
import { claimOf, criteriaOf, leftOutOf, readIntake, readQa, reviewChecks } from "../engine/lanes.ts";
import { type Job, PR_OPEN_WORDS, prOpen } from "../engine/machine.ts";
import type { Plan } from "../engine/plan.ts";
import { numOf } from "../engine/refine.ts";
import { jobDirOf } from "../engine/store.ts";
import type { Kept } from "../inbox/schedule.ts";
import type { LedgerLine } from "../ledger/append.ts";
import { activityOf, type Ev } from "./activity.ts";

/** What a job that needs you asks: intake's question (question.md), why it stopped, or why Kitchen held it at Ready. */
export function questionOf(j: Job, dir: string): string | null {
  if (prOpen(j)) return PR_OPEN_WORDS;
  if (j.stage === "ready") return `Ready for you: ${j.held ?? "a person merges it"}`;
  if (j.stage === "needs-info") {
    try {
      const q = fs
        .readFileSync(path.join(dir, "question.md"), "utf8")
        .replace(/<!--[\s\S]*?-->/g, "")
        .trim();
      if (q) return q;
    } catch {}
  }
  return j.stage === "needs-info" || j.stage === "needs-human" ? (j.pausedReason ?? "It needs your answer to go on.") : null;
}
/** The activity streams of one stage entry, oldest first (activity/m<moves>-<lane>-<t0>.jsonl). */
export function liveStreams(dir: string, moves: number): { role: string; file: string; t0: number }[] {
  const d = path.join(dir, "activity");
  if (!fs.existsSync(d)) return [];
  return fs
    .readdirSync(d)
    .flatMap((f) => {
      const m = /^m(\d+)-(.+)-(\d+)\.jsonl$/.exec(f);
      return m && Number(m[1]) === moves ? [{ role: m[2], file: path.join(d, f), t0: Number(m[3]) }] : [];
    })
    .sort((a, b) => a.t0 - b.t0);
}

/**
 * ADR 0020: what a Needs-you job waits for beyond an answer. refine: intake's reason and its readings (or slices,
 * or gaps); confirm: intake's criteria and what it left out.
 */
export type Waits = { for: "refine"; reason: string; items: string[] } | { for: "confirm"; items: string[]; leftOut: string };
export function waitsOf(j: Job, dir: string): Waits | null {
  if (j.stage !== "needs-info" || !j.waits) return null;
  if (j.waits.for === "confirm") return { for: "confirm", items: criteriaOf(dir).map((c) => `${c.id} (${c.check}): ${claimOf(c)}`), leftOut: leftOutOf(dir) };
  const i = readIntake(dir);
  return { for: "refine", reason: j.waits.reason, items: i?.decision === "REFINE" ? i.items : [] };
}

/** `skip`: ADR 0029 §2, QA couldn't test it ("not tested", with why): muted, never a fail. */
export type Crit = { id: string; text: string; st: "ok" | "bad" | "wait" | "skip"; e: string };
/** The job's criteria (intake's), and earlier blocking review findings (ADR 0044), with QA's latest results. */
export function critOf(dir: string, round: number, o: { check?: boolean } = {}): Crit[] {
  const crit = criteriaOf(dir);
  let rows: { id: string; result: string; note: string; evidence: string[]; why?: string }[] = [];
  for (let r = round; r >= 1 && !rows.length; r--) {
    const qa = readQa(dir, r, crit, o);
    if ("criteria" in qa) rows = qa.criteria;
  }
  // ADR 0044: each earlier blocking review finding is a QA row too.
  const rv = o.check ? [] : reviewChecks(dir, round).map((x) => ({ id: x.id, text: `review finding${x.at ? ` at ${x.at}` : ""}: ${x.why}` }));
  return [...crit.map((c) => ({ id: c.id, text: `${claimOf(c)} (${c.check})` })), ...rv].map((c) => {
    const r = rows.find((x) => x.id === c.id);
    return {
      id: c.id,
      text: c.text,
      st: !r ? "wait" : r.result === "PASS" ? "ok" : r.result === "NOT_RUN" ? "skip" : "bad",
      e: !r
        ? ""
        : r.result === "NOT_RUN"
          ? `not tested · ${r.why ?? ""}${r.evidence.length ? ` · ${r.evidence.join(", ")}` : ""}`
          : `${r.result}${r.note ? ` · ${r.note}` : ""}${r.evidence.length ? ` · ${r.evidence.join(", ")}` : ""}`,
    };
  });
}

/** ADR 0025 §4: the check running now and the last line its log has so far (the log is written as it arrives). */
export type Checking = { cmd: string; at: string; log: string; last: string; setup?: true; of?: number };
/** ADR 0025 §4 (ADR 0029 §4: `setup` is `kitchen qa up`'s step, `of` the health wait's limit). */
export function checkingOf(j: Pick<Job, "checking">, dir: string): Checking | null {
  if (!j.checking) return null;
  let last = "";
  try {
    const fd = fs.openSync(path.join(dir, j.checking.log), "r");
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, 4096));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      last =
        buf
          .toString("utf8")
          // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal colour codes in a check's output
          .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
          .split(/[\r\n]+/)
          .map((l) => l.trim())
          .filter(Boolean)
          .at(-1) ?? "";
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  // The header alone: nothing printed yet.
  const c = j.checking;
  return {
    cmd: c.cmd,
    at: c.at,
    log: c.log,
    last: last === `$ ${c.cmd}` ? "" : last.slice(0, 300),
    ...(c.setup ? { setup: true as const } : {}),
    ...(c.of ? { of: c.of } : {}),
  };
}

export const NO_ORCHESTRATOR = "Waiting for the orchestrator (kitchen run)";
const and = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : (xs[0] ?? ""));

/**
 * ADR 0029 §3: why a job in a lane with no agent on it waits, from the same wave plan `kitchen job next` makes: for
 * room (the jobs using it), for a job on its AFTER: line, or for an orchestrator. The card and the panel both show it.
 * Null while an agent works on it. Pure.
 */
export function waitingOf(id: string, plan: Plan | null, o: { parallel: number; orchestrator: boolean }): string | null {
  if (!o.orchestrator) return NO_ORCHESTRATOR;
  if (!plan || plan.running.some((r) => r.id === id)) return null;
  const h = plan.held.find((x) => x.id === id);
  if (!h) return plan.start.some((x) => x.id === id) ? "Starting its lane" : null;
  const dep = /^waits for (\S+) .*named on its AFTER: line$/.exec(h.why);
  if (dep) return `Waiting for ${numOf(dep[1])} to merge first (named on its AFTER: line)`;
  if (!h.why.startsWith("waits for room")) return `Waiting: ${h.why}`;
  // The lanes that take room: build, QA, review, merge check first (intake may start past parallel), at most parallel.
  const using = [...plan.running, ...plan.start]
    .sort((a, b) => Number(a.lane === "intake") - Number(b.lane === "intake"))
    .slice(0, o.parallel)
    .map((x) => numOf(x.id));
  const all = using.length === 1 ? "is using it" : using.length === 2 ? "are using both" : `are using all ${using.length}`;
  if (!using.length) return `Waiting for a free lane (parallel: ${o.parallel})`;
  if (using.length > 3) return `Waiting for a free lane · ${using.length} jobs are using all ${using.length}`;
  return `Waiting for a free lane · ${and(using)} ${all} (parallel: ${o.parallel})`;
}

/** One ledger line, as a card's "now" line. Pure. */
export function stepOf(l: LedgerLine): string {
  if (l.event === "agent") return `${l.role ?? "agent"} ${String(l.result ?? "started")}`.trim();
  if (l.event === "move") return `moved ${l.stage} → ${String(l.result ?? "?")}`;
  return `${l.event}${l.result ? ` ${String(l.result)}` : ""}`;
}

/** The last line of the activity stream its open lane writes now, if any. */
export function liveLine(repo: string, dir: string, j: Pick<Job, "running" | "worktree">): Ev | undefined {
  const cur = j.running?.stream ? path.join(dir, j.running.stream) : undefined;
  return (cur && fs.existsSync(cur) ? activityOf(cur, [j.worktree, repo]) : []).at(-1);
}

/** ADR 0047: one work stream as the dashboard nests it under its job's Build: its builder's state and live line. */
export type StreamRow = {
  id: string;
  n: number;
  name: string;
  stage: string;
  /** run: its builder works now; ok: built; wait: not started (or waiting for room); you: it stopped; paused. */
  st: "run" | "ok" | "wait" | "you" | "paused";
  files: string[];
  model: string | null;
  /** ADR 0048: its builder's session while it works (a row's agent line opens that conversation), else null. */
  key: string | null;
  live: Ev | null;
  /** Its builder's last words (its finish line), once it ended. */
  line: string | null;
};

/** ADR 0047: a split job's streams, in order, each with its builder's live line. Pure but for reading their files. */
export function streamRows(repo: string, j: Pick<Job, "id" | "streams">, jobs: Job[]): StreamRow[] | null {
  if (!j.streams) return null;
  return jobs
    .filter((k) => k.stream?.parent === j.id)
    .sort((a, b) => (a.stream?.n ?? 0) - (b.stream?.n ?? 0))
    .map((k) => {
      const dir = jobDirOf(repo, k.id);
      const last = k.agentRuns.at(-1);
      return {
        id: k.id,
        n: k.stream?.n ?? 0,
        name: k.stream?.name ?? k.title,
        stage: k.stage,
        st: k.running
          ? "run"
          : k.stage === "done"
            ? "ok"
            : k.stage === "needs-human" || k.stage === "rejected"
              ? "you"
              : k.stage === "paused"
                ? "paused"
                : "wait",
        files: k.files ?? [],
        model: last?.model ?? null,
        key: k.running?.key ?? null,
        live: liveLine(repo, dir, k) ?? null,
        line: k.running ? null : (last?.line ?? k.pausedReason ?? null),
      };
    });
}

/** ADR 0028 §5: for a check filed before jobs recorded their schedule, how often a schedule files the same text and target, or null. */
export function everyOf(kept: Kept[], dir: string, j: Job): string | null {
  const ks = kept.filter((k) => k.task.name === "check");
  if (!ks.length) return null;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  let text: string;
  try {
    text = norm(fs.readFileSync(path.join(dir, "ticket.md"), "utf8").replace(/^# [^\n]*\n+/, ""));
  } catch {
    return null;
  }
  const k = ks.find((x) => x.task.name === "check" && norm(x.task.text) === text && (x.task.into ?? null) === (j.target ?? null));
  return k?.every ?? null;
}
