// A lane ends: its run closed and the job moved on (or parked), or the lane's result refused.
import path from "node:path";
import { appendLedger } from "../../ledger/append.ts";
import { clearControl, moveJob, readControl } from "../control.ts";
import { diffSize, revParse } from "../git.ts";
import { BY_YOU, isLane, JOIN_LIMIT, type Job, type Lane, type Stage } from "../machine.ts";
import { writeReport } from "../report.ts";
import { findJob, jobDirOf, streamsOf, updateJob, worktreeOf, writeAtomic } from "../store.ts";
import { type JoinState, readJoin, unjoined, writeJoin } from "../streams.ts";

/** Refused lane results in one stage before a person is asked. */
export const MAX_TRIES = 3;

export type Finished = { id: string; from: Lane; to: Stage | null; line: string };
/** Who moves a job: the orchestrator after a lane, or the person (`kitchen merge`). */
export type Who = "orchestrator" | "person";

export async function refuseLane(repo: string, job: Job, why: string, o: { checks?: JoinState["checks"] } = {}): Promise<Finished> {
  const dir = jobDirOf(repo, job.id);
  const lane = job.running?.lane ?? (job.stage as Lane);
  const tries = (job.tries ?? 0) + 1;
  writeAtomic(path.join(dir, "refused.txt"), `${why}\n`);
  await closeRun(repo, job, false, why);
  // ADR 0047 §4: a join lane has JOIN_LIMIT in all, whatever ended the ones before, and the next one's brief says
  // what the join is now (the merge Kitchen left concluded or not, the checks).
  const joins = job.streams?.phase === "join" ? (job.streams.joins ?? 0) : 0;
  if (job.streams?.phase === "join") await rewriteJoin(repo, job, o.checks);
  if (tries >= MAX_TRIES || joins >= JOIN_LIMIT) {
    const what = joins >= JOIN_LIMIT ? `the join lane failed ${joins} times` : `the ${lane} lane failed ${tries} times`;
    await moveJob(repo, job.id, "needs-human", { reason: `${what}: ${why}`, who: "orchestrator" });
    if (!job.stream) writeReport(repo, findJob(repo, job.id));
    return {
      id: job.id,
      from: lane,
      to: "needs-human",
      line: `${job.id}  ${joins >= JOIN_LIMIT ? `join lane refused (${joins} of ${JOIN_LIMIT})` : `${lane} refused ${tries} times`} → needs-human: ${why}`,
    };
  }
  await updateJob(repo, job.id, (j) => ({ ...j, running: null, tries }));
  return {
    id: job.id,
    from: lane,
    to: null,
    line: joins
      ? `${job.id}  another join lane (${joins + 1} of ${JOIN_LIMIT}, not a round): ${why}`
      : `${job.id}  ${lane} again (try ${tries + 1} of ${MAX_TRIES}): ${why}`,
  };
}

/**
 * ADR 0047 §4: join.json after a refused join lane: a merge is in progress only while the worktree still has one, the
 * streams still to merge are the ones the branch lacks, and the checks are this lane's (none when they didn't run).
 */
async function rewriteJoin(repo: string, job: Job, checks: JoinState["checks"] = null): Promise<void> {
  const dir = jobDirOf(repo, job.id);
  const was = readJoin(dir, job.round);
  const wt = job.worktree || worktreeOf(repo, job.id);
  const merging = !!(await revParse(wt, "MERGE_HEAD"));
  const left = await unjoined(repo, job, streamsOf(repo, job.id)).catch(() => [] as Job[]);
  const n = (k: Job) => k.stream?.n ?? 0;
  writeJoin(dir, job.round, {
    at: new Date().toISOString(),
    merged: was?.merged ?? [],
    conflict: merging ? (was?.conflict ?? null) : null,
    pending: left.map(n).filter((x) => !(merging && was?.conflict?.n === x)),
    checks,
  });
}

export async function closeRun(repo: string, job: Job, ok: boolean, line: string) {
  const key = job.running?.key;
  if (!key) return;
  const run = job.agentRuns.find((r) => r.key === key);
  const secs = run ? (Date.now() - Date.parse(run.at)) / 1000 : undefined;
  await updateJob(repo, job.id, (j) => {
    const r = j.agentRuns.find((x) => x.key === key);
    if (r)
      Object.assign(r, { end: new Date().toISOString(), ok, line: line.replace(`${job.id}  `, "").slice(0, 300), ...(secs !== undefined ? { secs } : {}) });
    return j;
  });
  appendLedger(repo, {
    job: job.id,
    stage: job.stage,
    round: job.round,
    event: "agent",
    key: `${key}/end`,
    role: run?.role,
    result: ok ? "ok" : "refused",
    secs,
  });
}

/** After a lane: move the job on, then park it if the person asked for a pause meanwhile. */
export async function moveOn(
  repo: string,
  job: Job,
  to: Stage,
  line: string,
  o: { reason?: string; patch?: (j: Job) => void; catchUp?: boolean; who?: Who } = {},
): Promise<Finished> {
  const from = job.running?.lane ?? (job.stage as Lane);
  await closeRun(repo, job, true, line);
  let moved = await moveJob(repo, job.id, to, { reason: o.reason, who: o.who ?? "orchestrator", patch: o.patch, catchUp: o.catchUp });
  if (isLane(to) && readControl(jobDirOf(repo, job.id)).pause) {
    await clearControl(repo, job.id);
    moved = await moveJob(repo, job.id, "paused", { reason: BY_YOU, who: "person" });
    line += " (then paused, as you asked)";
  } else await clearControl(repo, job.id);
  // ADR 0047: a work stream has no Report of its own: its job's says what it did.
  if (["ready", "done", "needs-human", "rejected"].includes(moved.stage) && !moved.stream) {
    const diff = moved.base ? await diffSize(repo, moved.base, moved.branch).catch(() => null) : null;
    writeReport(repo, moved, { diff: diff?.files });
  }
  return { id: job.id, from, to: moved.stage, line };
}
