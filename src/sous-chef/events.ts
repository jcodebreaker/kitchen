// ADR 0046 §2: Kitchen code detects trouble; the model decides. Every 30 s Sous-chef's host looks at each repo on the
// dashboard's list (`look`, from .kitchen/ and the processes it names) and compares with what it saw before (`detect`,
// pure): each new event is appended to ~/.kitchen/events.jsonl and wakes the session. It needs no `kitchen run`.
//
// - quiet: a lane's activity file has had no new line for 10 minutes while its process is alive;
// - crashed: a lane's process ended without a result (and nothing finished its lane);
// - run-stopped: no `kitchen run` lives while jobs could still move (a lost API, crashes in a row, a run never started);
// - round: a job went back to build; needs-human; needs-info (intake wants answers); merged;
// - held: a job passed and waits at Ready for the person (a large diff, a merge that failed, its PR open: heldFor);
// - answer: the person answered on the dashboard (to Sous-chef, or a job that waited on them).
import fs from "node:fs";
import path from "node:path";
import { finalLine } from "../agents/session.ts";
import { loadConfig, targetOf } from "../config.ts";
import { heldFor, type Job, type Lane } from "../engine/machine.ts";
import { readMessages, SOUS_CHEF } from "../engine/messages.ts";
import { planWave } from "../engine/plan.ts";
import { numOf } from "../engine/refine.ts";
import { jobDirOf, listJobs } from "../engine/store.ts";
import { ownerAlive } from "../lock.ts";
import { liveRun, readStopped, runLog, type Stopped } from "../run/orchestrator.ts";
import { askOf } from "./notify.ts";
import { eventsFile } from "./status.ts";

/** A lane with no new activity line for this long, while its process lives, is quiet. */
export const QUIET_MS = 10 * 60_000;

export const EVENT_KINDS = ["quiet", "crashed", "run-stopped", "round", "needs-human", "needs-info", "held", "merged", "answer"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
/** `job`: the job whose lane it is (a work stream's own id, `<id>.s<n>`, for restart); `parent`: a stream's job. */
export type KitchenEvent = { at: string; repo: string; job?: string; parent?: string; kind: EventKind; lane?: Lane; key?: string; text: string; msg?: string };

/**
 * A lane's health. working: its process lives and wrote lately; quiet: it lives and wrote nothing for QUIET_MS;
 * crashed: its process is gone, its stream ends without a result; ended: gone after its result (finish not yet run);
 * stopped: the person stopped the run it was in (`kitchen run --stop`, Ctrl-C); pending: `kitchen run` claimed it,
 * its session not started; no-session: opened by hand (`kitchen job start`). `lastAt`: its last activity (ms).
 */
export type LaneHealth = {
  state: "working" | "quiet" | "crashed" | "ended" | "stopped" | "pending" | "no-session";
  lane: Lane;
  key: string;
  quietMs: number;
  lastAt: number;
};

/**
 * ADR 0030 §3: the lane's session (one `kitchen run` started) is over, and the lane not finished yet. The dashboard's
 * Finishing and Sous-chef's lane health read it the same way.
 */
export const finishing = (j: Pick<Job, "running">, alive: (o: { pid: number; start: string | null }) => boolean = ownerAlive): boolean => {
  const s = j.running?.session;
  return !!s && !s.pending && (!!s.ended || !alive(s));
};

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

export function laneHealth(repo: string, j: Job, now = Date.now(), alive = ownerAlive, stopped: Stopped | null = readStopped(repo)): LaneHealth | null {
  const r = j.running;
  if (!r) return null;
  const stream = r.stream ? path.join(jobDirOf(repo, j.id), r.stream) : null;
  let last = Date.parse(r.at);
  try {
    if (stream) last = Math.max(last, fs.statSync(stream).mtimeMs);
  } catch {}
  const quietMs = Math.max(0, now - last);
  const h = (state: LaneHealth["state"]): LaneHealth => ({ state, lane: r.lane, key: r.key, quietMs, lastAt: last });
  const s = r.session;
  if (!s) return h("no-session");
  if (s.pending) return h("pending");
  if (!finishing(j, alive)) return h(quietMs >= QUIET_MS ? "quiet" : "working");
  if (s.ended || (stream && finalLine(lastLine(stream)))) return h("ended");
  return h(stopped?.lanes.includes(r.key) ? "stopped" : "crashed");
}

export type JobLook = Pick<Job, "id" | "title" | "stage" | "round" | "roundLimit" | "moves"> & {
  /** ADR 0047: a work stream: its job (id and title), its number and name. Only its lane is news; its job says the rest. */
  stream?: { parent: string; title: string; n: number; name: string };
  merged: boolean;
  reason?: string;
  /** Why it waits at Ready for the person (heldFor). */
  held?: string;
  lane: LaneHealth | null;
  /** The person's answers: to Sous-chef and not handed to it yet, and every answer on the thread (by id). */
  toSousChef: { id: string; text: string; at: string }[];
  answers: string[];
  /** Sous-chef's question still open on it. */
  ask?: string;
};
/** `stoppedByPerson`: the person stopped its run (ADR 0046: never reported, never undone by Sous-chef). */
export type RepoLook = { repo: string; runLive: boolean; couldMove: boolean; stoppedByPerson: boolean; runSaid: string[]; jobs: JobLook[] };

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
  const stopped = readStopped(repo);
  const health = new Map(jobs.map((j) => [j.id, laneHealth(repo, j, now, ownerAlive, stopped)]));
  // Could a run start something now: a lane to start, counting every lane whose session is gone as one to restart.
  const plan = planWave(jobs, {
    parallel,
    target,
    restartStranded: (j) => {
      const h = health.get(j.id);
      return !h || h.state === "crashed" || h.state === "stopped" || h.state === "no-session" || h.state === "ended" || h.state === "pending";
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
    stoppedByPerson: !!stopped,
    runSaid,
    jobs: jobs.map((j) => {
      const dir = jobDirOf(repo, j.id);
      const ms = readMessages(dir);
      const ask = askOf(dir);
      const parent = j.stream ? jobs.find((x) => x.id === j.stream?.parent) : undefined;
      return {
        id: j.id,
        title: j.title,
        ...(j.stream ? { stream: { parent: j.stream.parent, title: parent?.title ?? j.title, n: j.stream.n, name: j.stream.name } } : {}),
        stage: j.stage,
        round: j.round,
        roundLimit: j.roundLimit,
        moves: j.moves,
        merged: !!j.merged,
        ...(j.pausedReason ? { reason: j.pausedReason } : {}),
        ...(heldFor(j) ? { held: heldFor(j) as string } : {}),
        lane: health.get(j.id) ?? null,
        toSousChef: ms.filter((m) => m.to === SOUS_CHEF && m.status === "sent").map((m) => ({ id: m.id, text: m.text, at: m.at })),
        answers: ms.filter((m) => m.kind === "answer" && m.who !== "sous-chef" && m.to !== SOUS_CHEF).map((m) => m.id),
        ...(ask ? { ask: ask.what } : {}),
      };
    }),
  };
}

/**
 * What Sous-chef's host saw at its last look, so each event is said once (kept across restarts). `stopped`: per repo,
 * whether its queue was stopped; `said`: when run-stopped was last said for it, and the jobs as they were then.
 */
export type Seen = {
  jobs: Record<string, { stage: string; round: number; merged: boolean; answers: string[]; held?: string; quiet?: string; crashed?: string }>;
  stopped: Record<string, boolean>;
  said?: Record<string, { at: string; sig: string }>;
};
export const NOTHING_SEEN: Seen = { jobs: {}, stopped: {} };
/** run-stopped is said again for a repo no sooner than this, unless its jobs changed (an API outage can't loop turns). */
export const STOPPED_COOLDOWN_MS = 10 * 60_000;

const mins = (ms: number) => Math.round(ms / 60_000);

/**
 * Pure: the events since `prev`, and what is seen now. `first`: the first look ever (no seen file): what changed
 * before it isn't news, so only the conditions that hold now (quiet, crashed, run-stopped) are said; a repo `prev`
 * never saw is a first look too. A repo missing from `looks` (its look failed) keeps what `prev` saw of it.
 */
export function detect(prev: Seen, looks: RepoLook[], now = new Date(), first = false): { events: KitchenEvent[]; seen: Seen } {
  const at = now.toISOString();
  const events: KitchenEvent[] = [];
  const looked = new Set(looks.map((r) => r.repo));
  const keep = (k: string) => !looked.has(k.split("|")[0]);
  const seen: Seen = {
    jobs: Object.fromEntries(Object.entries(prev.jobs).filter(([k]) => keep(k))),
    stopped: Object.fromEntries(Object.entries(prev.stopped).filter(([k]) => keep(k))),
    said: Object.fromEntries(Object.entries(prev.said ?? {}).filter(([k]) => keep(k))),
  };
  for (const r of looks) {
    const firstHere = first || !Object.hasOwn(prev.stopped, r.repo);
    const name = path.basename(r.repo);
    // A work stream's event names its job first (ADR 0047): "004 "Title" · work stream s2 "api"".
    const who = (j: JobLook) =>
      j.stream ? `${numOf(j.stream.parent)} "${j.stream.title}" · work stream s${j.stream.n} "${j.stream.name}"` : `${numOf(j.id)} "${j.title}"`;
    const say = (kind: EventKind, j: JobLook | null, text: string, o: Partial<KitchenEvent> = {}) =>
      events.push({
        at,
        repo: r.repo,
        ...(j ? { job: j.id, ...(j.stream ? { parent: j.stream.parent } : {}) } : {}),
        kind,
        text: `${name}${j ? ` · ${who(j)}` : ""}: ${text}`,
        ...o,
      });
    for (const j of r.jobs) {
      const k = `${r.repo}|${j.id}`;
      const was = prev.jobs[k] ?? (firstHere ? undefined : { stage: "intake", round: 1, merged: false, answers: [] });
      const s: Seen["jobs"][string] = { stage: j.stage, round: j.round, merged: j.merged, answers: j.answers, ...(j.held ? { held: j.held } : {}) };
      // A stream's moves are its job's to say (it goes to the person, it joins); only its lane is news here.
      if (was && !j.stream) {
        if (j.stage !== was.stage && j.stage === "needs-human") say("needs-human", j, `needs the person: ${j.reason ?? "no reason given"}`);
        if (j.stage !== was.stage && j.stage === "needs-info")
          say("needs-info", j, `intake wants answers before it can be built: ${j.reason ?? "see its question"}`);
        if (j.held && j.held !== was.held) say("held", j, `passed and waits at Ready for the person: ${j.held}`);
        if (j.round > was.round && j.stage === "build") say("round", j, `went back to build: round ${j.round} (limit ${j.roundLimit})`);
        if (j.merged && !was.merged) say("merged", j, "merged");
        for (const id of j.answers.filter((x) => !was.answers.includes(x)))
          say("answer", j, `the person answered (message ${id}): kitchen job show ${numOf(j.id)} --json`);
      }
      // The person's answers to Sous-chef: said each time until the host marks them read.
      for (const m of j.toSousChef) say("answer", j, `the person answered you on the dashboard: "${m.text}"`, { msg: m.id });
      const h = j.lane;
      if (h?.state === "quiet") {
        // The quiet stretch is known by when the lane last did something: the same stretch is the same mark.
        const mark = `${h.key}@${Math.floor(h.lastAt / 1000)}`;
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
    // ADR 0046: the person's own stop is theirs: no event. Said once per stop, then at most every 10 minutes unless
    // the jobs changed (an API outage, a run that dies at once).
    const stopped = !r.runLive && r.couldMove && !r.stoppedByPerson;
    const sig = r.jobs.map((j) => `${j.id}:${j.stage}:${j.round}`).join(",");
    const last = prev.said?.[r.repo];
    const cooled = !last || last.sig !== sig || Date.parse(at) - Date.parse(last.at) >= STOPPED_COOLDOWN_MS;
    const tell = stopped && !prev.stopped[r.repo] && cooled;
    if (tell) {
      say("run-stopped", null, `no kitchen run works the queue while jobs could move${r.runSaid.length ? `. run.log ends: ${r.runSaid.join(" / ")}` : ""}`);
      seen.said = { ...seen.said, [r.repo]: { at, sig } };
    }
    // Held back by the cooldown, it stays unsaid: a later look says it once the cooldown is over.
    seen.stopped[r.repo] = stopped && (tell || !!prev.stopped[r.repo]);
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
      if (j.held) return [`${at}: held at Ready: ${j.held}`];
      return [];
    }),
  );
}
