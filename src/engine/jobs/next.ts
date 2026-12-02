// `kitchen job next`: what happens between waves (PRs, proposals, merge waits, checks, streams), then the next wave.
import path from "node:path";
import { loadConfig, targetOf } from "../../config.ts";
import { lockOwner, ownerAlive } from "../../lock.ts";
import { readControl } from "../control.ts";
import type { Job } from "../machine.ts";
import { type Plan, planWave } from "../plan.ts";
import { jobDirOf, kitchenDir, listJobs } from "../store.ts";
import { refileChecks, retryProposals } from "./check-jobs.ts";
import { beat } from "./heartbeat.ts";
import { retryMergeWaits } from "./merge.ts";
import { syncPrs } from "./pr-sync.ts";
import { settleStreams } from "./work-streams.ts";

/**
 * The next wave. `restartStranded`: lanes left open are started again, but never one whose session (`kitchen run`
 * started it) still lives (ADR 0030 §3). ADR 0046 §10: in-session orchestrators are retired, so a lane open with no
 * session of Kitchen's (opened by hand) is stranded too. `by: "run"`: `kitchen run`'s scheduler plans it.
 */
export async function next(
  repo: string,
  o: { restartStranded?: boolean; by?: "run" } = {},
): Promise<Plan & { prs: string[]; proposals: string[]; refiled: string[]; merges: string[] }> {
  const cfg = loadConfig(repo);
  // ADR 0026 §4: what became of the PRs waiting on a person (at most once a minute).
  const prs = await syncPrs(repo);
  // ADR 0029 §6: a check's findings that failed to be proposed, proposed again (a tooling one then waits by its id).
  const proposals = await retryProposals(repo).catch((e: Error) => [`proposing again failed: ${e.message.split("\n")[0]}`]);
  // ADR 0033: a merge check that waited for a fixed port in use is tried again once the port is free.
  const waited = await retryMergeWaits(repo, cfg).catch((e: Error) => [`merge check retry failed: ${e.message.split("\n")[0]}`]);
  // ADR 0033 §4: a check whose tooling merged is filed again, so this wave can start it.
  const refiled = await refileChecks(repo).catch((e: Error) => [`filing checks again failed: ${e.message.split("\n")[0]}`]);
  // ADR 0047: jobs split into work streams before their first Build, and streams joined (said with the merges).
  const streamed = await settleStreams(repo, cfg);
  // A job the person removed is never picked (kitchen remove).
  const jobs = listJobs(repo).filter((j) => !j.archived);
  const paused = new Set(jobs.filter((j) => !j.running && readControl(jobDirOf(repo, j.id)).pause).map((j) => j.id));
  const stranded = (j: Job) => {
    const ses = j.running?.session;
    if (!o.restartStranded) return false;
    // A run's claim before its session started: stranded once that run is gone.
    if (ses?.pending) return !lockOwner(path.join(kitchenDir(repo), "run.lock"));
    return ses ? !ses.ended && !ownerAlive(ses) : true;
  };
  const plan = {
    ...planWave(jobs, { parallel: cfg.parallel, restartStranded: stranded, paused, target: (j) => targetOf(cfg, j) }),
    prs,
    proposals,
    refiled,
    merges: [...waited, ...streamed],
  };
  beat(repo, { drained: plan.drained, by: o.by });
  // ADR 0029 §5: a drained queue leaves no app running.
  if (plan.drained) await (await import("../../qa/app.ts")).sweepApps(repo).catch(() => []);
  return plan;
}
