// One job, as the dashboard's panel shows it (GET /jobs/<id>/detail.json): its stage history with what each lane
// agent did (its activity stream), the steering thread woven in by time, the criteria with QA's latest results.
// Read from .kitchen/ only.
import fs from "node:fs";
import path from "node:path";
import { type Config, loadConfig, targetOf } from "../config.ts";
import { testedLine, versionsLine } from "../engine/checked.ts";
import { type Failure, failureOf } from "../engine/diagnose.ts";
import { checkFindingKey, criteriaOf, qaDir, readQa } from "../engine/lanes.ts";
import {
  type AgentRunRef,
  BY_YOU_STOPPED,
  CATCH_UP_LIMIT,
  isActive,
  isCheck,
  type Job,
  type Lane,
  pausedByYou,
  prOpen,
  STAGES,
  type Stage,
} from "../engine/machine.ts";
import { deliveryOf, type Message, readMessages } from "../engine/messages.ts";
import { readNotes } from "../engine/notes.ts";
import { findJob, jobDirOf, listJobs } from "../engine/store.ts";
import { listItems, listProposals } from "../inbox/store.ts";
import { type LedgerLine, readLedger } from "../ledger/append.ts";
import { askOf } from "../sous-chef/notify.ts";
import { activityOf, type Ev } from "./activity.ts";
import { type Crit, critOf, liveStreams, questionOf, type StreamRow, streamRows } from "./card.ts";
import { AGENT_NAMES, agentOf, STAGE_NAMES, stateOf } from "./stages.ts";

export type Seg = {
  stage: Stage;
  nm: string;
  /** ok, bad (sent back or escalated), run (an agent works now), you, paused, skip. */
  st: "ok" | "bad" | "back" | "run" | "you" | "paused" | "skip";
  round: number;
  who: string;
  start: string;
  end: string | null;
  sum: string;
  /** What isn't one agent's own: Kitchen's lines, asks, the person's messages to the job (not to one agent). */
  evs: (Ev | MsgEv)[];
  calls: number;
  sk?: string[];
  /** ADR 0045: the step path: each agent session in this step, oldest first. */
  runs: Run[];
  /** ADR 0047: on the Build step of a job intake split, its work streams: each builder's live line and its sessions. */
  streams?: StreamStep[];
};
/** ADR 0047: a work stream on its job's Build step: its row, and its builder's sessions (each opens its conversation). */
export type StreamStep = StreamRow & { runs: Run[] };
/** ADR 0045: one agent session, a row on the step path; its conversation is its own activity and what you said to it. */
export type Run = {
  key: string;
  /** Who it is: Intake, Builder, QA, Review, Merge check. */
  nm: string;
  /** Its role and model: "builder · sonnet". */
  who: string;
  /** run (working now), ok, bad (its lane was refused or sent back), stopped (ended without a finish: stopped, paused). */
  st: "run" | "ok" | "bad" | "stopped";
  start: string;
  end: string | null;
  /** Its outcome once it ended (finish's line); "" while it works. */
  sum: string;
  /** It reads a message after its current step (a Claude lane `kitchen run` started, stdin open). */
  live: boolean;
  evs: (Ev | MsgEv)[];
  calls: number;
  /** Your messages to it, with how each is read, for its row. */
  you: { t: string; status: string }[];
  /** ADR 0047: the job whose session it is, when not the job shown (a work stream's): a steer to it goes there. */
  job?: string;
};
export type MsgEv =
  | { c: "you"; t: string; at: string; kind: Message["kind"]; status: string; sent: boolean; to?: string }
  /** ADR 0032 §3: `diag`, a failed step's three lines and raw output, in place of the raw reason. */
  | { c: "ask"; t: string; at: string; who: string; diag?: Failure }
  | { c: "sys"; t: string; at: string }
  /** ADR 0046: a note of Sous-chef's on the step path (`ask`: its question for the person, still open or not). */
  | { c: "note"; t: string; at: string; who: "sous-chef" | "you"; ask?: true; open?: true };
export type Detail = {
  id: string;
  tl: Seg[];
  /** `shot`: ADR 0028, a check's screenshot for the criterion (a path under the page, /jobs/<id>/qa/<round>/<file>). */
  crit: (Crit & { shot?: string })[];
  ticket: string;
  /** ADR 0028 §4: what a check found, each with the inbox proposal it became. */
  found?: { pid: string; title: string; seen: string }[];
  /** ADR 0032 §2: what QA tested and the versions in play (the Checks tab's foot); null on a job from before. */
  tested: { line: string; versions: string | null } | null;
};

/**
 * ADR 0028: a check's Checks tab: each criterion with the first screenshot QA cited for it, and each finding with the
 * inbox proposal it became (the engine proposes them in order, so the i-th finding is the i-th proposal).
 */
function checkTab(repo: string, dir: string, j: Job): Pick<Detail, "crit" | "found"> {
  const crit = critOf(dir, j.round, { check: true });
  const criteria = criteriaOf(dir);
  for (let r = j.round; r >= 1; r--) {
    const qa = readQa(dir, r, criteria, { check: true });
    if (!("criteria" in qa) || (!qa.criteria.length && !qa.findings.length)) continue;
    const at = (f: string) => `jobs/${encodeURIComponent(j.id)}/qa/${r}/${f.split("/").map(encodeURIComponent).join("/")}`;
    const ps = j.check?.proposals ?? [];
    return {
      // The icon says pass or fail and the thumbnail is the screenshot: the line under it is QA's note and any other file.
      crit: crit.map((c) => {
        const row = qa.criteria.find((x) => x.id === c.id);
        if (!row) return c;
        const shot = row.evidence.find((f) => /\.(png|jpe?g)$/i.test(f));
        // ADR 0029 §2: "not tested" with its why, from critOf.
        const e = row.result === "NOT_RUN" ? c.e : [row.note, ...row.evidence.filter((f) => f !== shot)].filter(Boolean).join(" · ");
        return { ...c, e, ...(shot ? { shot: at(shot) } : {}) };
      }),
      // By the finding's inbox item (its key keeps QA's numbering), never by position. ADR 0033 §4: missing tooling
      // says so; tooling findings that share a chore all link to it.
      found: qa.findings.flatMap((f, i) => {
        const pid = proposalOf(repo, ps, checkFindingKey(j.id, r, i + 1));
        return pid ? [{ pid, title: f.kind === "tooling" ? `Missing tooling: ${f.title}` : f.title, seen: f.seen }] : [];
      }),
    };
  }
  return { crit, found: [] };
}

/** The proposal (one of the job's `ps`) that took the inbox item keyed `key`, or null. */
function proposalOf(repo: string, ps: string[], key: string): string | null {
  const item = listItems(repo).find((x) => x.key === key);
  if (!item) return null;
  return listProposals(repo).find((p) => ps.includes(p.id) && p.items.includes(item.id))?.id ?? null;
}

/** ADR 0028: a check's screenshot, inside its round's QA folder only; null for anything else. */
export function qaShot(repo: string, id: string, round: number, rel: string): string | null {
  if (!/\.(png|jpe?g)$/i.test(rel)) return null;
  const qd = path.resolve(qaDir(jobDirOf(repo, id), round));
  const f = path.resolve(qd, rel);
  return f.startsWith(`${qd}${path.sep}`) && fs.existsSync(f) && fs.statSync(f).isFile() ? f : null;
}

/** ticket.md's body: everything after the `# <title>` line, at most 4,000 characters. */
export function ticketText(dir: string): string {
  try {
    const t = fs
      .readFileSync(path.join(dir, "ticket.md"), "utf8")
      .replace(/^# [^\n]*\n+/, "")
      .trim();
    return t.length > 4000 ? `${t.slice(0, 3999)}…` : t;
  } catch {
    return "";
  }
}

/** ADR 0028 §5: a schedule's interval as the Activity says it: daily, hourly, every 2 hours. */
const often = (every?: string) => (every === "day" ? "daily" : every === "hour" ? "hourly" : `every ${every ?? "tick"}`);

const EVENTS_PER_SEG = 160;
/** A session's role and model, as a row says it: "builder · sonnet". */
const roleModel = (r: AgentRunRef) => `${r.role}${r.model ? ` · ${r.model}` : ""}`;
/** Puts `ev` among `evs` by time: before the first line after it. */
function insertByTime(evs: (Ev | MsgEv)[], ev: MsgEv): void {
  const i = evs.findIndex((e) => !!e.at && e.at > ev.at);
  evs.splice(i < 0 ? evs.length : i, 0, ev);
}
/** The step something said at `at` belongs to: the last one started by then, else the first. */
const segAt = (tl: Seg[], at: string): Seg | undefined => [...tl].reverse().find((s) => s.start <= at) ?? tl[0];
/** A move that sends a job back: to a person (intake asking its question is not a failure), or to an earlier lane. */
const sentBack = (from: Stage, to: string) =>
  to === "needs-human" ||
  (to === "needs-info" && from !== "intake") ||
  to === "rejected" ||
  (isActive(from) && isActive(to as Stage) && STAGES.indexOf(to as Stage) < STAGES.indexOf(from));

/** How a wait at Ready ended, as its segment says: the person merged it (here or its PR on GitHub), or the merge check went first. */
const readyEnd = (to: string, j: Job, target: string): string | null =>
  to === "done"
    ? j.mergedBy === "github"
      ? `Its PR merged into ${target} on GitHub`
      : `You merged it into ${target}`
    : to === "regress"
      ? "You said merge: the merge check drives the features it touches first"
      : null;

/** ADR 0045: a message to one agent says how it is read: after its current step, or by the next agent. */
const msgStatus = (m: Message, j: Job, nm?: string) => {
  if (m.kind === "answer") return "Answer sent";
  if (m.kind === "follow-up") return "Sent · reopened for another round";
  if (!m.to) return m.status === "read" ? `Read by the ${m.by}` : "Sent · the next agent reads it";
  const d = deliveryOf(m, j.running);
  return `Saved on the job · ${
    d === "read"
      ? m.via === "live"
        ? `${nm ?? "it"} read it`
        : `read by the ${m.by}`
      : d === "live"
        ? `${nm ?? "it"} reads this after its current step`
        : "the next agent reads this"
  }`;
};

/** ADR 0045: one agent session as its row on the step path, with its own conversation. */
function runOf(dir: string, j: Job, r: AgentRunRef, roots: string[]): Run {
  const lane = r.stage as Lane;
  const t0 = r.key.split("/").pop();
  const file = path.join(dir, r.stream ?? path.join("activity", `m${r.key.split("/")[1]?.slice(1)}-${lane}-${t0}.jsonl`));
  const evs = activityOf(file, roots);
  const working = j.running?.key === r.key && !r.end;
  return {
    key: r.key,
    nm: AGENT_NAMES[lane] ?? r.role,
    who: roleModel(r),
    st: working ? "run" : !r.end ? "stopped" : r.ok === false ? "bad" : "ok",
    start: r.at,
    end: r.end ?? null,
    sum: r.end ? (r.line ?? "") : "",
    live: working && !!j.running?.session?.live && !j.running.session.ended,
    evs: evs.slice(-EVENTS_PER_SEG),
    calls: evs.filter((e) => e.c === "tool").length,
    you: [],
  };
}

/** ADR 0047: a work stream's row with its builder's sessions, and the person's messages to each, as any run's. */
function streamStep(repo: string, x: StreamRow, all: Job[]): StreamStep {
  const k = all.find((y) => y.id === x.id);
  if (!k) return { ...x, runs: [] };
  const dir = jobDirOf(repo, k.id);
  const nm = `Builder ${x.n} · ${x.name}`;
  const runs = k.agentRuns.map((r) => ({ ...runOf(dir, k, r, [k.worktree, repo]), nm, job: k.id }));
  for (const m of readMessages(dir)) {
    const run = m.to ? runs.find((r) => r.key === m.to) : undefined;
    if (!run) continue;
    const status = msgStatus(m, k, nm);
    run.you.push({ t: m.text, status });
    insertByTime(run.evs, { c: "you", t: m.text, at: m.at, kind: m.kind, status, sent: m.status === "sent", to: m.to });
  }
  return { ...x, runs };
}

export async function detail(repo: string, ref: string): Promise<Detail> {
  const j: Job = findJob(repo, ref);
  const dir = jobDirOf(repo, j.id);
  const roots = [j.worktree, repo];
  const moves = readLedger(repo).filter((l): l is LedgerLine & { result: string } => l.job === j.id && l.event === "move" && typeof l.result === "string");
  const tl: Seg[] = [];
  let stage: Stage = "intake";
  let start = j.startedAt;
  /** ADR 0018: catch-ups in a row so far; a catch-up is a normal step (staging moved), never drawn as a failure. */
  let caught = 0;
  // ADR 0026: the job's target (staging.branch unless it names another).
  let target = j.target || "staging";
  let defaultTarget = "staging";
  let cfg: Config | undefined;
  try {
    cfg = loadConfig(repo);
    target = targetOf(cfg, j);
    defaultTarget = cfg.staging.branch;
  } catch {}
  // ADR 0032 §3: a step that failed and left the job with you: the ask below says it, once (its segment says nothing).
  const failed = failureOf(dir, j, cfg);
  const close = (m: number, end: string | null, to: string | null, l?: LedgerLine) => {
    const catchUp = !!l?.detail?.catchUp;
    const runs = j.agentRuns.filter((r) => r.key.includes(`/m${m}/`));
    // ADR 0045: each agent session is its own row with its own conversation; the step keeps what is no one agent's.
    const sessions = runs.map((r) => runOf(dir, j, r, roots));
    const evs = sessions.length ? [] : liveStreams(dir, m).flatMap((f) => activityOf(f.file, roots));
    const waited = stage === "needs-human" || stage === "needs-info" || stage === "paused" || stage === "ready";
    const who = waited ? "you" : [...new Set(runs.map(roleModel))].join(", ");
    const bad = to !== null && !catchUp && sentBack(stage, to);
    const reason = typeof l?.detail?.reason === "string" ? l.detail.reason : "";
    const readyEnded = stage === "ready" && to ? readyEnd(to, j, target) : null;
    tl.push({
      stage,
      nm: STAGE_NAMES[stage],
      st:
        stage === "paused" ? "paused" : end === null ? "run" : catchUp ? "back" : bad ? "bad" : to === "paused" && l?.detail?.who === "person" ? "skip" : "ok",
      round: l?.round ?? j.round,
      who,
      start,
      end,
      sum: (catchUp
        ? `Caught up with ${target} (${caught} of ${CATCH_UP_LIMIT}) · no round spent`
        : readyEnded
          ? readyEnded
          : bad && reason
            ? failed && to === j.stage && l === moves.at(-1)
              ? ""
              : reason
            : (runs.at(-1)?.line ?? reason)
      ).slice(0, 220),
      evs: evs.slice(-EVENTS_PER_SEG),
      calls: sessions.length ? sessions.reduce((a, s) => a + s.calls, 0) : evs.filter((e) => e.c === "tool").length,
      runs: sessions,
    });
  };
  moves.forEach((l, i) => {
    if (l.detail?.catchUp) caught++;
    else if (l.result === "build") caught = 0;
    close(i, l.t, l.result, l);
    stage = l.result as Stage;
    start = l.t;
  });
  if (j.stage !== "done") {
    close(moves.length, null, null);
    const last = tl[tl.length - 1];
    last.stage = j.stage;
    last.nm = STAGE_NAMES[j.stage];
    const state = stateOf(j);
    if (prOpen(j) && j.pr) {
      // ADR 0026 §4: a person merges it on GitHub; Kitchen says what it did, plainly, and asks nothing here.
      last.st = "you";
      last.nm = "PR open";
      last.evs.push(
        { c: "sys", t: `Pushed ${j.branch} and opened PR #${j.pr.number} into ${target}, with the report in its body`, at: last.start },
        { c: "sys", t: "A person merges it on GitHub; Kitchen moves it to Done when it merges", at: last.start },
      );
    } else if (state === "you") {
      last.st = "you";
      const diag = failed;
      last.evs.push({
        c: "ask",
        t: diag?.what ?? questionOf(j, dir) ?? "",
        ...(diag ? { diag } : {}),
        at: j.updatedAt,
        // Held at Ready: Kitchen asks (the lanes passed); else the agent that stopped.
        who: diag || j.stage === "ready" ? "Kitchen" : (agentOf(j.stage === "needs-human" ? (j.escalatedFrom ?? "intake") : "intake") ?? "Kitchen"),
      });
    } else if (state === "paused") {
      last.st = "paused";
      // The card's rule: "by you" only for a pause the person made; stopped only on the exact stop reason.
      last.sum = pausedByYou(j) ? (j.pausedReason === BY_YOU_STOPPED ? "Stopped by you" : "Paused by you") : "Paused";
    } else if (state === "rejected") last.st = "skip";
    // ADR 0029 §3: a job waiting for its lane says why on the panel from the card's line (data.json `waiting`).
  }
  // ADR 0045: a message to one agent goes in its conversation (and under its row); any other in the step it was sent in.
  const byKey = new Map(tl.flatMap((s) => s.runs.map((r) => [r.key, r] as const)));
  for (const m of readMessages(dir)) {
    const run = m.to ? byKey.get(m.to) : undefined;
    const ev: MsgEv = {
      c: "you",
      t: m.text,
      at: m.at,
      kind: m.kind,
      status: msgStatus(m, j, run?.nm),
      sent: m.status === "sent",
      ...(m.to ? { to: m.to } : {}),
    };
    if (run) run.you.push({ t: m.text, status: ev.status });
    const evs = run?.evs ?? segAt(tl, m.at)?.evs;
    if (!evs) continue;
    insertByTime(evs, ev);
  }
  // ADR 0046: Sous-chef's notes, on the step they were written in, by time (its open question stands out).
  const asking = askOf(dir);
  for (const n of readNotes(dir)) {
    const seg = segAt(tl, n.at);
    if (!seg) continue;
    const ev: MsgEv = {
      c: "note",
      t: n.what,
      at: n.at,
      who: n.who,
      ...(n.ask ? { ask: true as const } : {}),
      ...(asking?.id === n.id ? { open: true as const } : {}),
    };
    insertByTime(seg.evs, ev);
  }
  // ADR 0022: the first line says where the job came from.
  tl[0]?.evs.unshift({
    c: "sys",
    t: `${j.from ? `Filed from the Outer loop · ${j.from.label}` : j.check?.filedBy === "schedule" ? `Filed by its schedule (${often(j.check.every)})` : "Filed by you (New ticket)"}${target !== defaultTarget ? ` · into ${target}` : ""}`,
    at: j.startedAt,
  });
  // ADR 0047: the streams nest under the Build step they were built in (the first one: later rounds are one builder's).
  const all = listJobs(repo);
  const streams = streamRows(repo, j, all);
  const build = tl.find((s) => s.stage === "build");
  if (streams && build) build.streams = streams.map((x) => streamStep(repo, x, all));
  const tested = testedLine(j);
  return {
    id: j.id,
    tl,
    ...(isCheck(j) ? checkTab(repo, dir, j) : { crit: critOf(dir, j.round) }),
    ticket: ticketText(dir),
    // The lanes' models are on the Activity segments; the foot says Kitchen's and the tool's versions only.
    tested: tested ? { line: tested, versions: versionsLine(j, { models: false }) } : null,
  };
}
