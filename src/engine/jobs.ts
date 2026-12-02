// `kitchen job …` (ADR 0016 §1): the verbs the orchestrator moves jobs with. Kitchen stays the single writer of job
// state; the orchestrator (`kitchen run`'s scheduler) only calls these, and a lane agent only writes its files.
//
//   next [--json] [--restart-stranded]   the next wave (plan.ts): which lanes to start now, what waits and why
//   start <id> <lane> [--restart]        open a lane: the worktree (build), the brief, the agent's prompt and model
//   finish <id>                          close it: read the lane's files, run what Kitchen proves itself (the checks,
//                                        the merge into the job's target), and move the job, or refuse and say why
//   show <id> [--json]                   one job, as the orchestrator needs it
export { setupLine } from "./jobs/brief.ts";
export { checkWords, refileChecks, retryProposals } from "./jobs/check-jobs.ts";
export { checkRunId, dropCheckCheckout, dropIntakeCheckout } from "./jobs/checkouts.ts";
export { finish } from "./jobs/finish.ts";
export { beat, heartbeatFile, readHeartbeat } from "./jobs/heartbeat.ts";
export { type Finished, MAX_TRIES } from "./jobs/lane-end.ts";
export { worktreeConfigOf, worktreeTampered } from "./jobs/lane-guards.ts";
export { letThrough, mergeHeld } from "./jobs/merge.ts";
export { next } from "./jobs/next.ts";
export { PR_SYNC_SECS, syncPrs } from "./jobs/pr-sync.ts";
export { show } from "./jobs/show.ts";
export { type Started, start } from "./jobs/start.ts";

export type Out = (line: string) => void;
