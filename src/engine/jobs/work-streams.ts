// ADR 0047: a job split into work streams before its first Build, its streams watched, then joined.
import fs from "node:fs";
import path from "node:path";
import { type Config, targetOf } from "../../config.ts";
import { appendLedger } from "../../ledger/append.ts";
import { tryFileLock } from "../../lock.ts";
import { readControl } from "../control.ts";
import { branchExists, git } from "../git.ts";
import { intakeFile } from "../lanes.ts";
import { isCheck, JOIN_LIMIT, type Job, streamsBuilding } from "../machine.ts";
import { waitsFor } from "../plan.ts";
import { findJob, jobDirOf, listJobs, streamsOf, updateJob } from "../store.ts";
import { createStreams, dropStreams, type JoinState, joinProblem, joinWorktree, mergeStreams, parseStreams, writeJoin } from "../streams.ts";
import { buildChecks } from "./build-checks.ts";
import { baseCommit } from "./checkouts.ts";
import { closeRun, type Finished, moveOn } from "./lane-end.ts";
import { firstLine } from "./shared.ts";

/**
 * ADR 0047: a job intake split into work streams, before its first Build, when it may be split now: streams on, not a
 * check or a stream itself, nothing on its AFTER: line unfinished, no pause asked.
 */
export function splittable(repo: string, cfg: Config, j: Job, jobs: Job[]): boolean {
  return (
    cfg.build.streams === "on" &&
    j.stage === "build" &&
    !j.base &&
    !j.streams &&
    !j.streamsNote &&
    !j.stream &&
    !j.running &&
    !j.archived &&
    !isCheck(j) &&
    !readControl(jobDirOf(repo, j.id)).pause &&
    !jobs.some((a) => waitsFor(j, a, (x) => targetOf(cfg, x)))
  );
}

/**
 * ADR 0047 §1-§2: a job's work streams, from its intake.md. A valid split makes each stream a child job from the base
 * its Build would start from (the job branch starts there too), and the job waits for them in Build. A split that
 * breaks a rule leaves it one stream, with a note. The line to say, or null (no `## Work streams`: one stream).
 */
export async function split(repo: string, cfg: Config, job: Job): Promise<string | null> {
  let text: string;
  try {
    text = fs.readFileSync(intakeFile(jobDirOf(repo, job.id)), "utf8");
  } catch {
    return null;
  }
  const ws = parseStreams(text);
  if (!ws) return null;
  const key = `${job.id}/m${job.moves}/streams`;
  if ("invalid" in ws) {
    await updateJob(repo, job.id, (j) => ({ ...j, streamsNote: `intake's work streams weren't used: ${ws.invalid}` }));
    appendLedger(repo, { job: job.id, stage: "build", round: job.round, event: "streams", key, result: "one", detail: { why: ws.invalid } });
    return `${job.id}  one stream: Kitchen refused intake's work streams (${ws.invalid})`;
  }
  const base = await baseCommit(repo, cfg, job);
  if (!(await branchExists(repo, job.branch))) await git(repo, ["branch", job.branch, base]);
  const kids = createStreams(repo, job, ws, base);
  await updateJob(repo, job.id, (j) => ({ ...j, base, streams: { ids: kids.map((k) => k.id), phase: "build" } }));
  appendLedger(repo, {
    job: job.id,
    stage: "build",
    round: job.round,
    event: "streams",
    key,
    result: String(kids.length),
    detail: { streams: kids.map((k) => k.id) },
  });
  return `${job.id}  split into ${kids.length} work streams, built at once: ${ws.streams.map((s, i) => `s${i + 1} ${s.name}`).join(", ")}`;
}

/**
 * ADR 0047, between waves: a job split before its first Build; a job whose stream stopped outside a lane's finish (its
 * start found a blocker) goes to a person; a join that didn't happen yet (a run stopped between the last stream and
 * it). The lines to say. (A stopped stream builds again when the person answers its job: control.ts moveJob.)
 */
export async function settleStreams(repo: string, cfg: Config): Promise<string[]> {
  const said: string[] = [];
  const jobs = listJobs(repo).filter((j) => !j.archived);
  for (const j of jobs) {
    try {
      if (splittable(repo, cfg, j, jobs)) {
        const l = await split(repo, cfg, j);
        if (l) said.push(l);
      } else if (streamsBuilding(j) && !j.running) said.push(...(await afterStreams(repo, cfg, j.id)));
    } catch (e) {
      said.push(`${j.id}  work streams: ${firstLine(e)}`);
    }
  }
  return said;
}

/** A stream not made yet, or not done. */
const streamsLeft = (job: Job, kids: Job[]) => kids.length < (job.streams?.ids.length ?? 0) || kids.some((k) => k.stage !== "done");

/**
 * ADR 0047 §2, §4: after a stream's lane. A stream that stopped (BLOCKED, or refused MAX_TRIES times) or was rejected
 * sends its job to a person; once every stream is done, the join. The lines to say.
 */
export async function afterStreams(repo: string, cfg: Config, id: string): Promise<string[]> {
  const job = findJob(repo, id);
  if (!streamsBuilding(job) || job.running || job.archived) return [];
  const kids = streamsOf(repo, id);
  const stuck = kids.find((k) => k.stage === "needs-human" || k.stage === "rejected");
  if (stuck) {
    const why = `work stream s${stuck.stream?.n} "${stuck.stream?.name}" ${stuck.stage === "rejected" ? "was rejected" : `stopped: ${stuck.pausedReason ?? "it needs a person"}`}`;
    return [(await moveOn(repo, job, "needs-human", `${id}  ${why} → needs-human`, { reason: why })).line];
  }
  if (streamsLeft(job, kids)) return [];
  const l = await joinStreams(repo, cfg, id);
  return l ? [l] : [];
}

/**
 * ADR 0047 §4: every stream is done. Kitchen merges them onto the job branch and runs the checks there: clean and
 * green goes to QA; a conflict or red checks start a join lane. Once per job at a time (two streams ending together
 * join once). The line to say, or "" when there was nothing to join.
 */
async function joinStreams(repo: string, cfg: Config, id: string): Promise<string> {
  const lock = tryFileLock(path.join(jobDirOf(repo, id), "join.lock"));
  if ("heldBy" in lock) return "";
  try {
    const job = findJob(repo, id);
    const kids = streamsOf(repo, id);
    if (!streamsBuilding(job) || job.running || job.archived || streamsLeft(job, kids)) return "";
    try {
      const s = await joinOnce(repo, cfg, job, kids);
      const problem = joinProblem(s);
      if (!problem) {
        const f = await moveOn(repo, findJob(repo, id), "qa", `${id}  joined its ${kids.length} work streams, checks pass → qa`, {
          patch: (j) => {
            if (j.streams) j.streams.phase = "joined";
          },
        });
        return `${f.line}${await dropStreams(repo, findJob(repo, id))}`;
      }
      return (await joinLane(repo, findJob(repo, id), problem)).line;
    } catch (e) {
      const why = `the join of its work streams failed: ${firstLine(e)}`;
      return (await moveOn(repo, findJob(repo, id), "needs-human", `${id}  ${why} → needs-human`, { reason: why })).line;
    }
  } finally {
    lock.release();
  }
}

/** ADR 0047 §4: merge the streams the job branch doesn't hold yet, run the checks when nothing conflicts; join.json keeps it. */
async function joinOnce(repo: string, cfg: Config, job: Job, kids: Job[]): Promise<JoinState> {
  const m = await mergeStreams(repo, job, kids);
  const c = m.conflict ? null : await buildChecks(repo, cfg, job, await joinWorktree(repo, job));
  const s: JoinState = { at: new Date().toISOString(), ...m, checks: c ? { ok: c.ok, ...(c.bad ? { name: c.bad.name, exit: c.bad.exit } : {}) } : null };
  writeJoin(jobDirOf(repo, job.id), job.round, s);
  appendLedger(repo, {
    job: job.id,
    stage: "build",
    round: job.round,
    event: "join",
    key: `${job.id}/m${job.moves}/join/${Date.now()}`,
    result: m.conflict ? "conflict" : c?.ok ? "pass" : "fail",
    detail: { merged: m.merged, pending: m.pending, ...(m.conflict ? { conflict: m.conflict } : {}) },
  });
  return s;
}

/**
 * ADR 0047 §4: a join that needs a builder: a join lane on the job branch (no round), or a person once JOIN_LIMIT join
 * lanes were spent. The job stays in Build, its lane (a join lane that just ended) closed.
 */
export async function joinLane(repo: string, job: Job, problem: string): Promise<Finished> {
  const joins = job.streams?.joins ?? 0;
  if (joins >= JOIN_LIMIT)
    return moveOn(repo, job, "needs-human", `${job.id}  ${problem} after ${joins} join lanes → needs-human`, {
      reason: `the join of its work streams still fails after ${joins} join lanes: ${problem}`,
    });
  const line = `${job.id}  ${problem} → a join lane (${joins + 1} of ${JOIN_LIMIT}, not a round)`;
  await closeRun(repo, job, true, line);
  await updateJob(repo, job.id, (j) => ({ ...j, running: null, ...(j.streams ? { streams: { ...j.streams, phase: "join" as const } } : {}) }));
  return { id: job.id, from: "build", to: null, line };
}
