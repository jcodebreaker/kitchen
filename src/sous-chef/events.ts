// ADR 0046 §2: Kitchen code detects trouble; the model decides. Every 30 s Sous-chef's host looks at each repo on the
// dashboard's list (`look`, from .kitchen/ and the processes it names) and compares with what it saw before (`detect`,
// pure): each new event is appended to ~/.kitchen/events.jsonl and wakes the session. It needs no `kitchen run`.
//
// - quiet: a lane's activity file has had no new line for 10 minutes while its process is alive;
// - crashed: a lane's process ended without a result (and nothing finished its lane);
// - run-stopped: no `kitchen run` lives while jobs could still move (a lost API, crashes in a row, a run never started);
// - round: a job went back to build; needs-human; needs-info (intake wants answers); merged;
// - answer: the person answered on the dashboard (to Sous-chef, or a job that waited on them).
import fs from "node:fs";
import path from "node:path";
import { finalLine } from "../agents/session.ts";
import { loadConfig, targetOf } from "../config.ts";
import type { Job, Lane } from "../engine/machine.ts";
import { readMessages, SOUS_CHEF } from "../engine/messages.ts";
import { planWave } from "../engine/plan.ts";
import { numOf } from "../engine/refine.ts";
import { jobDirOf, listJobs } from "../engine/store.ts";
import { ownerAlive } from "../lock.ts";
import { liveRun, runLog } from "../run/orchestrator.ts";
import { askOf } from "./notify.ts";
import { eventsFile } from "./status.ts";

/** A lane with no new activity line for this long, while its process lives, is quiet. */
export const QUIET_MS = 10 * 60_000;

export const EVENT_KINDS = ["quiet", "crashed", "run-stopped", "round", "needs-human", "needs-info", "merged", "answer"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
export type KitchenEvent = { at: string; repo: string; job?: string; kind: EventKind; lane?: Lane; key?: string; text: string; msg?: string };

/**
 * A lane's health. working: its process lives and wrote lately; quiet: it lives and wrote nothing for QUIET_MS;
 * crashed: its process is gone, its stream ends without a result; ended: gone after its result (finish not yet run);
 * pending: `kitchen run` claimed it, its session not started; no-session: opened by hand (`kitchen job start`).
 */
export type LaneHealth = { state: "working" | "quiet" | "crashed" | "ended" | "pending" | "no-session"; lane: Lane; key: string; quietMs: number };

/** The last non-empty line of a file (its last 16 KB), or "". */
function lastLine(file: string): string {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return "";
  }
  try {
    const size = fs.fstatSync(fd).size;
    const n = Math.min(size, 16_384);
    const b = Buffer.alloc(n);
    fs.readSync(fd, b, 0, n, size - n);
    return (
      b
        .toString("utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .pop() ?? ""
    );
  } finally {
    fs.closeSync(fd);
  }
}

export function laneHealth(repo: string, j: Job, now = Date.now(), alive = ownerAlive): LaneHealth | null {
  const r = j.running;
  if (!r) return null;
  const stream = r.stream ? path.join(jobDirOf(repo, j.id), r.stream) : null;
  let last = Date.parse(r.at);
  try {
    if (stream) last = Math.max(last, fs.statSync(stream).mtimeMs);
  } catch {}
  const quietMs = Math.max(0, now - last);
  const h = (state: LaneHealth["state"]): LaneHealth => ({ state, lane: r.lane, key: r.key, quietMs });
  const s = r.session;
  if (!s) return h("no-session");
  if (s.pending) return h("pending");
  if (s.ended) return h("ended");
  if (alive(s)) return h(quietMs >= QUIET_MS ? "quiet" : "working");
  return h(stream && finalLine(lastLine(stream)) ? "ended" : "crashed");
}

export type JobLook = Pick<Job, "id" | "title" | "stage" | "round" | "roundLimit" | "moves"> & {
  merged: boolean;
  reason?: string;
  lane: LaneHealth | null;
  /** The person's answers: to Sous-chef and not handed to it yet, and every answer on the thread (by id). */
  toSousChef: { id: string; text: string; at: string }[];
  answers: string[];
  /** Sous-chef's question still open on it. */
  ask?: string;
};
export type RepoLook = { repo: string; runLive: boolean; couldMove: boolean; runSaid: string[]; jobs: JobLook[] };

/** What a repo looks like now, read from its .kitchen/ and the processes its jobs name. */
export function look(repo: string, now = Date.now()): RepoLook {
  const jobs = listJobs(repo).filter((j) => !j.archived);
  let parallel = 4;
  let target = (_j: Job) => "staging";
  try {
    const cfg = loadConfig(repo);
    parallel = cfg.parallel;
    target = (j) => targetOf(cfg, j);
  } catch {}
  const health = new Map(jobs.map((j) => [j.id, laneHealth(repo, j, now)]));
  // Could a run start something now: a lane to start, counting every lane whose session is gone as one to restart.
  const plan = planWave(jobs, {
    parallel,
    target,
    restartStranded: (j) => {
      const h = health.get(j.id);
      return !h || h.state === "crashed" || h.state === "no-session" || h.state === "ended" || h.state === "pending";
    },
  });
  let runSaid: string[] = [];
  try {
    runSaid = fs.readFileSync(runLog(repo), "utf8").trimEnd().split("\n").slice(-4);
  } catch {}
  return {
    repo,
    runLive: !!liveRun(repo),
    couldMove: plan.start.length > 0,
    runSaid,
    jobs: jobs.map((j) => {
      const dir = jobDirOf(repo, j.id);
      const ms = readMessages(dir);
      const ask = askOf(dir);
      return {
        id: j.id,
        title: j.title,
        stage: j.stage,
        round: j.round,
        roundLimit: j.roundLimit,
        moves: j.moves,
        merged: !!j.merged,
        ...(j.pausedReason ? { reason: j.pausedReason } : {}),
        lane: health.get(j.id) ?? null,
        toSousChef: ms.filter((m) => m.to === SOUS_CHEF && m.status === "sent").map((m) => ({ id: m.id, text: m.text, at: m.at })),
        answers: ms.filter((m) => m.kind === "answer" && m.who !== "sous-chef" && m.to !== SOUS_CHEF).map((m) => m.id),
        ...(ask ? { ask: ask.what } : {}),
      };
    }),
  };
}

/** What Sous-chef's host saw at its last look, so each event is said once (kept across restarts). */
export type Seen = {
  jobs: Record<string, { stage: string; round: number; merged: boolean; answers: string[]; quiet?: string; crashed?: string }>;
  stopped: Record<string, boolean>;
};
export const NOTHING_SEEN: Seen = { jobs: {}, stopped: {} };

const mins = (ms: number) => Math.round(ms / 60_000);

/**
 * Pure: the events since `prev`, and what is seen now. `first`: the first look ever (no seen file): what changed
 * before it isn't news, so only the conditions that hold now (quiet, crashed, run-stopped) are said.
 */
export function detect(prev: Seen, looks: RepoLook[], now = new Date(), first = false): { events: KitchenEvent[]; seen: Seen } {
  const at = now.toISOString();
  const events: KitchenEvent[] = [];
  const seen: Seen = { jobs: {}, stopped: {} };
  for (const r of looks) {
    const name = path.basename(r.repo);
    const say = (kind: EventKind, j: JobLook | null, text: string, o: Partial<KitchenEvent> = {}) =>
      events.push({ at, repo: r.repo, ...(j ? { job: j.id } : {}), kind, text: `${name}${j ? ` · ${numOf(j.id)} "${j.title}"` : ""}: ${text}`, ...o });
    for (const j of r.jobs) {
      const k = `${r.repo}|${j.id}`;
      const was = prev.jobs[k] ?? (first ? undefined : { stage: "intake", round: 1, merged: false, answers: [] });
      const s: Seen["jobs"][string] = { stage: j.stage, round: j.round, merged: j.merged, answers: j.answers };
      if (was) {
        if (j.stage !== was.stage && j.stage === "needs-human") say("needs-human", j, `needs the person: ${j.reason ?? "no reason given"}`);
        if (j.stage !== was.stage && j.stage === "needs-info")
          say("needs-info", j, `intake wants answers before it can be built: ${j.reason ?? "see its question"}`);
        if (j.round > was.round && j.stage === "build") say("round", j, `went back to build: round ${j.round} (limit ${j.roundLimit})`);
        if (j.merged && !was.merged) say("merged", j, "merged");
        for (const id of j.answers.filter((x) => !was.answers.includes(x)))
          say("answer", j, `the person answered (message ${id}): kitchen job show ${numOf(j.id)} --json`);
      }
      // The person's answers to Sous-chef: said each time until the host marks them read.
      for (const m of j.toSousChef) say("answer", j, `the person answered you on the dashboard: "${m.text}"`, { msg: m.id });
      const h = j.lane;
      if (h?.state === "quiet") {
        const mark = `${h.key}@${Math.floor((Date.parse(at) - h.quietMs) / 1000)}`;
        s.quiet = mark;
        if (prev.jobs[k]?.quiet !== mark)
          say("quiet", j, `the ${h.lane} agent made no new step for ${mins(h.quietMs)} min while its process lives`, { lane: h.lane, key: h.key });
      }
      if (h?.state === "crashed") {
        s.crashed = h.key;
        if (prev.jobs[k]?.crashed !== h.key) say("crashed", j, `the ${h.lane} agent's process ended without a result`, { lane: h.lane, key: h.key });
      }
      seen.jobs[k] = s;
    }
    const stopped = !r.runLive && r.couldMove;
    seen.stopped[r.repo] = stopped;
    if (stopped && !prev.stopped[r.repo])
      say("run-stopped", null, `no kitchen run works the queue while jobs could move${r.runSaid.length ? `. run.log ends: ${r.runSaid.join(" / ")}` : ""}`);
  }
  return { events, seen };
}

/** The events kept, one per line. */
export function appendEvents(es: KitchenEvent[]): void {
  if (!es.length) return;
  fs.mkdirSync(path.dirname(eventsFile()), { recursive: true });
  fs.appendFileSync(eventsFile(), es.map((e) => `${JSON.stringify(e)}\n`).join(""));
}

/** The last `n` events. */
export function lastEvents(n = 50): KitchenEvent[] {
  let text = "";
  try {
    text = fs.readFileSync(eventsFile(), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((l) => l.trim())
    .slice(-n)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as KitchenEvent];
      } catch {
        return [];
      }
    });
}

/** Every job waiting on the person, and every open question of Sous-chef's, across the repos: for a fresh session. */
export function openQuestions(looks: RepoLook[]): string[] {
  return looks.flatMap((r) =>
    r.jobs.flatMap((j) => {
      const at = `${path.basename(r.repo)} · ${numOf(j.id)} "${j.title}"`;
      if (j.ask) return [`${at}: you asked the person: ${j.ask}`];
      if (j.stage === "needs-info" || j.stage === "needs-human") return [`${at}: ${j.stage}: ${j.reason ?? ""}`.trim()];
      return [];
    }),
  );
}
