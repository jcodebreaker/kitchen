// What the dashboard shows (dashboard/dashboard.html), read from `.kitchen/` only: job.json, each job's intake
// criteria and QA verdict, its review, report.html's presence, the ledger (moves, spend of `kitchen run` sessions),
// the orchestrator's liveness, and the live line of the lane agent working on each job (its activity stream,
// written by the activity hook). Read-only. A card's parts read from its job folder are in card.ts; how a stage, a
// phase and a lane are named, in stages.ts.
import fs from "node:fs";
import path from "node:path";
import { type Config, LANE_ROLES, loadConfig, modelFor, targetOf } from "../config.ts";
import { readControl } from "../engine/control.ts";
import { type FailKind, failureOf } from "../engine/diagnose.ts";
import { diffSize } from "../engine/git.ts";
import { heartbeatFile, syncPrs } from "../engine/jobs.ts";
import { criteriaOf, readQa, readReview } from "../engine/lanes.ts";
import { BY_YOU_STOPPED, isActive, isCheck, type Job, pausedByYou, promotable } from "../engine/machine.ts";
import { readNotes } from "../engine/notes.ts";
import { type Plan, planWave } from "../engine/plan.ts";
import { JOB_ID, jobDirOf, scanJobs } from "../engine/store.ts";
import { type Kept, listKept } from "../inbox/schedule.ts";
import { type LedgerLine, readLedger } from "../ledger/append.ts";
import { liveRun } from "../run/orchestrator.ts";
import { finishing } from "../sous-chef/events.ts";
import { askOf } from "../sous-chef/notify.ts";
import { sousChefStatus } from "../sous-chef/status.ts";
import type { Ev } from "./activity.ts";
import {
  type Checking,
  checkingOf,
  critOf,
  everyOf,
  liveLine,
  questionOf,
  type StreamRow,
  stepOf,
  streamRows,
  type Waits,
  waitingOf,
  waitsOf,
} from "./card.ts";
import {
  AGENT_NAMES,
  agentOf,
  type JobState,
  LANE_SHORT,
  LANES,
  type Lane,
  laneOf,
  laneWho,
  PHASES,
  type Phase,
  phaseOf,
  phasesOf,
  stateOf,
  workStage,
} from "./stages.ts";

// Code and tests outside the dashboard import these from here.
export { checkingOf, critOf, questionOf, waitingOf } from "./card.ts";
export { laneOf, stateOf } from "./stages.ts";

export type Chip = { id: string; result: string };

/** ADR 0032 §3: the card's three lines for a failed step (the raw output stays in detail.json). */
function diagOf(dir: string, j: Job, cfg: Config | null): JobCard["diag"] {
  const f = failureOf(dir, j, cfg ?? undefined);
  return f ? { kind: f.kind, what: f.what, line: f.line, next: f.next, log: f.log } : null;
}

const DIFFS = new Map<string, { at: number; files: FileStat[] }>();
async function changesOf(j: Job, now: number): Promise<FileStat[]> {
  if (!j.base || !j.worktree || !fs.existsSync(j.worktree)) return [];
  const c = DIFFS.get(j.id);
  if (c && now - c.at < (isActive(j.stage) ? 2500 : 60_000)) return c.files;
  const files = await diffSize(j.worktree, j.base, "HEAD")
    .then((d) => d.files)
    .catch(() => c?.files ?? []);
  DIFFS.set(j.id, { at: now, files });
  return files;
}
export type FileStat = { p: string; a: number; d: number };
export type JobCard = {
  id: string;
  title: string;
  stage: string;
  paused: string | null;
  reason: string | null;
  risk: string | null;
  kind: string | null;
  round: number;
  roundLimit: number;
  verdict: string | null;
  criteria: Chip[];
  review: { result: string; blocking: number; notes: number } | null;
  usd: number;
  secs: number;
  startedAt: string;
  updatedAt: string;
  movedAt: string;
  pausedSecs: number | null;
  step: string | null;
  active: boolean;
  /** Its PR's number (GitHub), as the page shows it today. */
  pr: number | null;
  /** ADR 0026 §4: its PR in full: open while it waits for review on GitHub (staging.merge: pr), merged or closed after. */
  pull: { number: number; url: string; state: "open" | "merged" | "closed" | null } | null;
  /** ADR 0026: the branch it merges into, only when it isn't staging.branch. */
  target?: string;
  report: string | null;
  branch: string;
  state: JobState;
  phase: Phase;
  checks: { ok: number; total: number };
  phases: { k: Phase; nm: string }[];
  agent: string | null;
  q: string | null;
  pausedBy: "pause" | "stop" | null;
  live: Ev | null;
  /** ADR 0045: the agent whose live line that is, by name ("Builder"); null with no lane open. */
  who: string | null;
  /**
   * ADR 0048: each agent session working on it now, for a row's line per agent: its key opens its conversation; a
   * work stream's builder carries its number (`n`, else 0) and its own live line (else null: the job's `live`).
   */
  runs: { key: string; lane: string; nm: string; n: number; live: Ev | null }[];
  /** A lane agent works on it now (a lane is open and an orchestrator is alive). */
  runnerOn: boolean;
  /** ADR 0030 §3: its lane session ended and Kitchen hasn't finished the lane yet. */
  finishing: boolean;
  /** ADR 0029 §3: what it waits for while no agent works on it (a free lane, a job on its AFTER: line, an orchestrator); else null. */
  waiting: string | null;
  files: FileStat[];
  doneAt: string | null;
  lane: Lane;
  proof: "pass" | "fail" | null;
  held: string | null;
  /** Where it merged, and who: a person (here), GitHub (its PR merged there, ADR 0026 §4), or Kitchen (null). */
  merged: { into: string; sha: string; by: "person" | "github" | null } | null;
  waits: Waits | null;
  /** ADR 0022: where it came from in the outer loop ("GitHub #17", "3 reports"), or null (New ticket). */
  from: string | null;
  /** ADR 0025 §4: the check command running now, since when, its log (in the job folder) and its last line; null between checks. */
  checking: Checking | null;
  /**
   * ADR 0028: a check ticket (`kind: "check"`): tested on its target's tip, never built. `result`: the words once done
   * ("Checked on staging · 4 of 4 pass", "Found 2 problems"); `findings`: the problems found, and the inbox proposals
   * they became; `explore`: minutes when it explores; `every`: how often a schedule files this same check ("day",
   * "hour"; ADR 0028 §5, matched on the ticket's text), or null. Null for any other job.
   */
  check: {
    result: string | null;
    findings: number;
    proposals: string[];
    explore: number | null;
    forced: boolean;
    every: string | null;
    /** ADR 0029 §6: why proposing its findings failed (retried on the next wave), or null. */
    proposalsFailed: string | null;
  } | null;
  /** ADR 0028 amendment: false for intake's `KEEP: no` (built to verify, not merged unless promoted); absent otherwise. */
  keep?: false;
  /**
   * ADR 0032 §3: a step that failed (checks, the app, a lane refused, a merge): what, its useful line and what to do,
   * with its log (in the job folder); the card shows these in place of the raw reason. Null otherwise.
   */
  diag: { kind: FailKind; what: string; line: string; next: string; log: string | null } | null;
  /** Verified and not merged: the words ("Verified · not merged"), or null. */
  verified: string | null;
  /** It can be promoted now (`kitchen promote`, the `promote` action): done, KEEP: no, not merged. */
  promotable: boolean;
  /** ADR 0047: its work streams, each with its live line (nested under Build), when intake split it; else null. */
  streams: StreamRow[] | null;
  /** ADR 0046: Sous-chef's question for the person, still open (the job shows in Needs you with it); null otherwise. */
  sousAsk: { text: string; at: string } | null;
};

export type Snapshot = {
  repo: string;
  /** ADR 0026: the default target (staging.branch); a card names its own only when it differs. */
  target: string;
  /** ADR 0026 §4: who merges a passing job (staging.merge): Kitchen, or a person through a PR. */
  merge: "kitchen" | "pr";
  at: string;
  usdToday: number;
  usdTotal: number;
  tool: string | null;
  /** ADR 0023: each lane's model for the active tool (the orchestrator line says it; a click changes it). */
  models: { role: string; lane: string; model: string }[];
  runner: { running: boolean; text: string };
  /** ADR 0046: whether Sous-chef watches, its last note on this repo's jobs, and its spend (all repos: it is one). */
  sousChef: { running: boolean; responding: boolean; text: string; lastNote: string | null; today: number; total: number };
  phases: { k: Phase; nm: string }[];
  lanes: { k: Lane; nm: string; who: string }[];
  jobs: JobCard[];
  /** Jobs the person removed in the last day (kitchen remove): hidden, named so the outer loop can say "Removed". */
  removed: { id: string; at: string }[];
  corrupt: string[];
};

/** ADR 0030 §3: the lane's session is over and the lane not finished yet: one function with Sous-chef's lane health. */
export { finishing };

/** The orchestrator: `kitchen run`'s session (ADR 0046 §10: in-session orchestrators are retired). */
export function orchestrator(repo: string, now = Date.now()): { running: boolean; text: string } {
  const r = liveRun(repo);
  if (r) return { running: true, text: `kitchen run, pid ${r.pid}` };
  try {
    const h = JSON.parse(fs.readFileSync(heartbeatFile(repo), "utf8")) as { at: string; drained?: boolean; by?: string };
    const ago = (now - Date.parse(h.at)) / 1000;
    const when = ago < 90 ? `${Math.round(ago)}s` : `${Math.round(ago / 60)} min`;
    if (h.drained) return { running: false, text: `idle: the last orchestrator drained the queue ${when} ago` };
    return { running: false, text: `not running (last seen ${when} ago)` };
  } catch {
    return { running: false, text: "not running" };
  }
}

/** What the ledger says of each job: its last line, its last two moves, and what its rounds and spend count. */
type Tally = {
  lastLine: Map<string, LedgerLine>;
  /** ADR 0030 §4: each job's lane sessions' spend. */
  spent: Map<string, number>;
  moves: Map<string, LedgerLine[]>;
  /** ADR 0018: catch-ups per job; a card counts only real rounds. */
  catchUps: Map<string, number>;
  /** ADR 0029 §2: a job's QA again on what it couldn't test is no round either (a check's is: ADR 0028). */
  qaAgain: Map<string, number>;
};
function tally(lines: LedgerLine[]): Tally {
  const t: Tally = { lastLine: new Map(), spent: new Map(), moves: new Map(), catchUps: new Map(), qaAgain: new Map() };
  for (const l of lines) {
    t.lastLine.set(l.job, l);
    if (typeof l.usd === "number") t.spent.set(l.job, (t.spent.get(l.job) ?? 0) + l.usd);
    if (l.event === "move") t.moves.set(l.job, [...(t.moves.get(l.job) ?? []), l].slice(-2));
    if (l.event === "move" && l.detail?.catchUp) t.catchUps.set(l.job, (t.catchUps.get(l.job) ?? 0) + 1);
    if (l.event === "move" && l.stage === "qa" && l.result === "qa") t.qaAgain.set(l.job, (t.qaAgain.get(l.job) ?? 0) + 1);
  }
  return t;
}

/** What every card of one snapshot reads alike. */
type Ctx = {
  repo: string;
  now: number;
  cfg: Config | null;
  ledger: Tally;
  orch: { running: boolean; text: string };
  run: ReturnType<typeof liveRun>;
  /** ADR 0029 §3: the wave plan `kitchen job next` would make, for why a job waits. */
  plan: Plan | null;
  open: Job[];
  kept: Kept[];
};

/** One job's card. */
async function cardOf(c: Ctx, j: Job): Promise<JobCard> {
  const { repo, now, cfg, orch, run, plan, kept } = c;
  const { lastLine, spent, moves, catchUps, qaAgain } = c.ledger;
  const dir = jobDirOf(repo, j.id);
  const chk = isCheck(j);
  const crit = critOf(dir, j.round, { check: chk });
  const qaNow = readQa(dir, j.round, criteriaOf(dir), { check: chk });
  const rv = readReview(dir, j.round);
  const review =
    "findings" in rv ? { result: rv.verdict, blocking: rv.findings.filter((f) => f.blocks).length, notes: rv.findings.filter((f) => !f.blocks).length } : null;
  const active = isActive(j.stage) || j.stage === "paused";
  const end = active ? now : Date.parse(j.updatedAt);
  const ms = moves.get(j.id) ?? [];
  const last = ms.at(-1);
  const prev = ms.length === 2 ? ms[0] : undefined;
  const movedAt = last?.t ?? j.startedAt;
  const stage = workStage(j);
  const streams = streamRows(repo, j, c.open);
  const streaming = !!streams?.some((x) => x.st === "run") && orch.running;
  const ask = askOf(dir);
  return {
    id: j.id,
    title: j.title,
    stage: j.stage,
    paused: j.stage === "paused" ? `paused${j.pausedFrom ? ` (from ${j.pausedFrom})` : ""}` : null,
    reason: j.pausedReason ?? null,
    risk: j.risk,
    round: j.round - (catchUps.get(j.id) ?? 0) - (chk ? 0 : (qaAgain.get(j.id) ?? 0)),
    roundLimit: j.roundLimit,
    kind: chk ? "check" : j.kind,
    verdict: "criteria" in qaNow ? qaNow.verdict : null,
    criteria: crit.filter((c) => c.st !== "wait").map((c) => ({ id: c.id, result: c.st === "ok" ? "PASS" : c.st === "skip" ? "NOT_RUN" : "FAIL" })),
    review,
    usd: (spent.get(j.id) ?? 0) + (j.streams?.ids ?? []).reduce((a, k) => a + (spent.get(k) ?? 0), 0),
    secs: Math.max(0, Math.round((end - Date.parse(j.startedAt)) / 1000)),
    startedAt: j.startedAt,
    updatedAt: j.updatedAt,
    movedAt,
    pausedSecs: j.stage === "paused" ? Math.max(0, Math.round((Date.parse(movedAt) - Date.parse(prev?.t ?? j.startedAt)) / 1000)) : null,
    step:
      [j.running ? `${j.running.lane} agent working` : null, lastLine.has(j.id) ? stepOf(lastLine.get(j.id) as LedgerLine) : null]
        .filter(Boolean)
        .join(" · ") || null,
    active,
    pr: j.pr?.number ?? null,
    pull: j.pr ? { number: j.pr.number, url: j.pr.url, state: j.pr.state ?? null } : null,
    ...(cfg && targetOf(cfg, j) !== cfg.staging.branch ? { target: targetOf(cfg, j) } : {}),
    report: fs.existsSync(path.join(dir, "report.html")) ? `jobs/${encodeURIComponent(j.id)}/report.html` : null,
    branch: j.branch,
    // ADR 0046: Sous-chef's open question puts the job in Needs you, wherever it is.
    state: ask ? "you" : stateOf(j),
    phase: phaseOf(stage),
    phases: phasesOf(j, chk),
    checks: { ok: crit.filter((x) => x.st === "ok").length, total: crit.length },
    agent: agentOf(stage),
    q: questionOf(j, dir),
    pausedBy: pausedByYou(j) ? (j.pausedReason === BY_YOU_STOPPED ? "stop" : "pause") : null,
    live:
      liveLine(repo, dir, j) ??
      streams
        ?.flatMap((x) => (x.live ? [x.live] : []))
        .sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""))
        .at(-1) ??
      null,
    // ADR 0047: while its streams build, the job's live line is a builder's.
    who: j.running ? (AGENT_NAMES[j.running.lane] ?? null) : streaming ? (AGENT_NAMES.build ?? null) : null,
    // ADR 0048: each agent session working on it now: its own lane's, else each building stream's (B1, B2…).
    runs: j.running
      ? [{ key: j.running.key, lane: j.running.lane, nm: AGENT_NAMES[j.running.lane] ?? j.running.lane, n: 0, live: null }]
      : (streams ?? [])
          .filter((x) => x.st === "run" && x.key)
          .map((x) => ({ key: x.key as string, lane: "build", nm: `Builder ${x.n}`, n: x.n, live: x.live })),
    runnerOn: (!!j.running || streaming) && orch.running,
    // ADR 0030 §3: only while the run that would finish it lives; after --stop the lane waits for the next run.
    finishing: !!run && finishing(j),
    waiting:
      isActive(j.stage) && !((j.running || streaming) && orch.running)
        ? waitingOf(j.id, plan, { parallel: cfg?.parallel ?? 1, orchestrator: orch.running })
        : null,
    files: await changesOf(j, now),
    doneAt: j.doneAt ?? null,
    lane: ask ? "you" : laneOf(j),
    proof:
      j.stage === "rejected" || ("criteria" in qaNow && qaNow.verdict === "INCOMPLETE")
        ? null
        : "criteria" in qaNow
          ? qaNow.verdict === "PASS"
            ? "pass"
            : "fail"
          : null, // no QA verdict yet: no pill (the Toolkit's "proven" is gone)
    held: j.held ?? null,
    merged: j.merged ? { into: j.merged.into, sha: j.merged.sha, by: j.mergedBy ?? null } : null,
    waits: waitsOf(j, dir),
    from: j.from?.label ?? null,
    checking: checkingOf(j, dir),
    check: chk
      ? {
          // ADR 0033 §4: a failed filing-again shows on the card until the next wave manages it.
          result: j.check?.result ? `${j.check.result}${j.check.refileError ? ` · filing it again failed: ${j.check.refileError}` : ""}` : null,
          findings: j.check?.findings ?? 0,
          proposals: j.check?.proposals ?? [],
          explore: j.check?.explore ?? null,
          forced: !!j.check?.forced,
          every: j.check?.every ?? everyOf(kept, dir, j),
          proposalsFailed: j.check?.proposalsFailed?.error ?? null,
        }
      : null,
    ...(j.keep === false ? { keep: false as const } : {}),
    diag: diagOf(dir, j, cfg),
    verified: j.stage === "done" ? (j.verified?.words ?? null) : null,
    promotable: promotable(j),
    streams,
    sousAsk: ask ? { text: ask.what, at: ask.at } : null,
  };
}

/**
 * The switcher's line for a repo (/repos.json): its Needs you, Running and job counts, as the page counts snapshot's
 * cards, read from job.json and Sous-chef's notes only (no cards built, no PR sync).
 */
export function repoCounts(repo: string): { you: number; running: number; jobs: number } {
  // The cards snapshot makes: not corrupt, not a work stream, not removed.
  const jobs = scanJobs(repo).flatMap((e) => (e.job && JOB_ID.test(e.job.id) && !e.job.stream && !e.job.archived ? [e.job] : []));
  // A card's state and pausedBy (cardOf): Sous-chef's open question puts it in Needs you; a stopped job counts in neither.
  const states = jobs.flatMap((j) => (pausedByYou(j) && j.pausedReason === BY_YOU_STOPPED ? [] : [askOf(jobDirOf(repo, j.id)) ? "you" : stateOf(j)]));
  return { you: states.filter((x) => x === "you").length, running: states.filter((x) => x === "run").length, jobs: jobs.length };
}

export async function snapshot(repo: string, now = Date.now()): Promise<Snapshot> {
  // ADR 0026 §4: what became of the open PRs, at most once a minute; in the background (a moved target re-runs the
  // merge check), so this snapshot never waits for it: the next poll shows the result.
  void syncPrs(repo).catch(() => {});
  let cfg: Config | null = null;
  try {
    cfg = loadConfig(repo);
  } catch {}
  const lines = readLedger(repo);
  const ledger = tally(lines);
  const orch = orchestrator(repo, now);
  const run = liveRun(repo);
  // ADR 0029 §3: the wave plan `kitchen job next` would make, for why a job waits.
  const all = scanJobs(repo);
  const open = all.flatMap((e) => (e.job && JOB_ID.test(e.job.id) && !e.job.archived ? [e.job] : []));
  const paused = new Set(open.filter((j) => !j.running && readControl(jobDirOf(repo, j.id)).pause).map((j) => j.id));
  const plan = cfg ? planWave(open, { parallel: cfg.parallel, paused, target: (j) => targetOf(cfg as Config, j) }) : null;
  const jobs: JobCard[] = [];
  const corrupt: string[] = [];
  const removed: { id: string; at: string }[] = [];
  const ctx: Ctx = { repo, now, cfg, ledger, orch, run, plan, open, kept: listKept(repo) };
  let lastNote: string | null = null;
  for (const e of all) {
    if (!e.job || !JOB_ID.test(e.job.id)) {
      corrupt.push(e.id);
      continue;
    }
    const j = e.job;
    // ADR 0047: a work stream is nested under its job's Build, never a card of its own.
    if (j.stream) continue;
    if (j.archived) {
      if (now - Date.parse(j.archived.at) < 86_400_000) removed.push({ id: j.id, at: j.archived.at });
      continue;
    }
    const lastSous = [...readNotes(jobDirOf(repo, j.id))].reverse().find((n) => n.who === "sous-chef")?.at ?? null;
    if (lastSous && (!lastNote || lastSous > lastNote)) lastNote = lastSous;
    jobs.push(await cardOf(ctx, j));
  }
  const who = laneWho(cfg);
  const today = new Date(now).toDateString();
  const priced = lines.filter((l) => typeof l.usd === "number");
  return {
    repo: path.basename(repo),
    target: cfg?.staging.branch ?? "staging",
    merge: cfg?.staging.merge ?? "kitchen",
    at: new Date(now).toISOString(),
    usdToday: priced.filter((l) => new Date(l.t).toDateString() === today).reduce((a, l) => a + (l.usd as number), 0),
    usdTotal: priced.reduce((a, l) => a + (l.usd as number), 0),
    tool: cfg?.agent.tool ?? null,
    models: cfg ? LANE_ROLES.map((role) => ({ role, lane: LANE_SHORT[role], model: modelFor(cfg as Config, role) })) : [],
    runner: orch,
    sousChef: (() => {
      const sc = sousChefStatus(now);
      return { running: sc.running, responding: sc.responding, text: sc.text, lastNote, today: sc.spend?.today ?? 0, total: sc.spend?.total ?? 0 };
    })(),
    phases: PHASES.map((p) => ({ k: p.k, nm: p.nm })),
    lanes: LANES.map((l) => ({ k: l.k, nm: l.nm, who: who[l.k] })),
    jobs: jobs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    removed,
    corrupt,
  };
}
