// ADR 0026 §4: what became of the PRs Kitchen opened, and the merge check run again when an open PR's target moves.
import fs from "node:fs";
import path from "node:path";
import { type Config, loadConfig, targetOf } from "../../config.ts";
import { commentOnMerge } from "../../inbox/comment.ts";
import { moveJob } from "../control.ts";
import { diffSize } from "../git.ts";
import { type Job, type JobPr, prOpen } from "../machine.ts";
import { writeReport } from "../report.ts";
import { mergeToTarget, realGh, targetTip } from "../staging.ts";
import { findJob, jobDirOf, kitchenDir, listJobs, roundDir, writeAtomic } from "../store.ts";
import { checking } from "./build-checks.ts";
import { mergeFailed, prBodyOf, prOpened } from "./merge.ts";

/** How often `syncPrs` asks GitHub about open PRs, per repo (`kitchen job next` and the dashboard both call it). */
export const PR_SYNC_SECS = 60;
const prSyncFile = (repo: string) => path.join(kitchenDir(repo), "pr-sync.json");

/**
 * ADR 0026 §4: what became of the PRs Kitchen opened (`staging.merge: pr`). For each job with an open PR, whatever
 * its stage: merged on GitHub → Done (merged, mergedBy github, the issue comment); closed → Rejected. A lane working
 * on it then (a catch-up round) is closed, and the guard hook stops its agent as it stops a removed job's. Waiting at
 * Ready with its PR still open and its target moved since the last merge check → the check re-runs on the new tip
 * (green: the PR is updated; a conflict or a red the target caused: a catch-up; its own red: back to Build). At most
 * once per PR_SYNC_SECS per repo unless `force`.
 */
export async function syncPrs(repo: string, o: { force?: boolean; now?: number } = {}): Promise<string[]> {
  const now = o.now ?? Date.now();
  let cfg: Config;
  try {
    cfg = loadConfig(repo);
  } catch {
    return [];
  }
  const waiting = listJobs(repo).filter((j) => !j.archived && j.pr?.state === "open" && j.stage !== "done" && j.stage !== "rejected");
  if (!waiting.length) return [];
  if (!o.force) {
    try {
      const last = (JSON.parse(fs.readFileSync(prSyncFile(repo), "utf8")) as { at: number }).at;
      if (now - last < PR_SYNC_SECS * 1000) return [];
    } catch {}
  }
  fs.mkdirSync(kitchenDir(repo), { recursive: true });
  writeAtomic(prSyncFile(repo), JSON.stringify({ at: now }));
  const lines: string[] = [];
  for (const job of waiting) lines.push(...(await syncPr(repo, cfg, job).catch((e) => [`${job.id}  PR #${job.pr?.number}: ${(e as Error).message}`])));
  return lines;
}

async function syncPr(repo: string, cfg: Config, job: Job): Promise<string[]> {
  const pr = job.pr as JobPr;
  const target = targetOf(cfg, job);
  const v = await realGh(["pr", "view", String(pr.number), "--json", "state,mergedAt,mergeCommit"], repo);
  if (v.code) return [`${job.id}  couldn't read PR #${pr.number}: ${v.stderr.trim().split("\n").pop()}`];
  const s = JSON.parse(v.stdout) as { state?: string; mergedAt?: string | null; mergeCommit?: { oid?: string } | null };
  const stillOpen = (j: Job) => (j.pr?.state === "open" && j.stage !== "done" && j.stage !== "rejected" ? null : `${j.id} is no longer waiting on its PR`);
  /** A lane working on it now is over: its run closed, its app stopped; the guard hook stops its agent (the job is finished). */
  const lane = job.running?.lane;
  const key = job.running?.key;
  const endLane = (j: Job, line: string) => {
    // move() has already cleared `running`: the run is the one open when this sync read the job.
    const r = key ? j.agentRuns.find((x) => x.key === key) : undefined;
    if (r && !r.end) Object.assign(r, { end: new Date().toISOString(), ok: false, line });
    j.running = null;
    delete j.drive;
  };
  const stopped = lane ? ` (the ${lane} agent was stopped)` : "";
  if ((s.state === "MERGED" || s.state === "CLOSED") && lane) await (await import("../../qa/app.ts")).appDown(repo, job.id).catch(() => {});
  if (s.state === "MERGED") {
    const sha = s.mergeCommit?.oid ?? "";
    const line = `${job.id}  PR #${pr.number} merged on GitHub into ${target} (${sha.slice(0, 7)})${job.stage === "ready" ? "" : ` while it was in ${job.stage}`}${stopped}`;
    const moved = await moveJob(repo, job.id, "done", {
      who: "person",
      mergedOnGitHub: true,
      check: stillOpen,
      patch: (j) => {
        endLane(j, "its PR merged on GitHub");
        j.merged = { into: target, sha, at: s.mergedAt ?? new Date().toISOString(), via: "github" };
        j.mergedBy = "github";
        j.pr = { ...pr, state: "merged" };
        delete j.held;
      },
    });
    writeReport(repo, moved, { diff: (await diffSize(repo, moved.base, moved.branch).catch(() => null))?.files });
    const said = await commentOnMerge(repo, findJob(repo, job.id)).catch(() => []);
    return [said.length ? `${line}; ${said.join("; ")}` : line];
  }
  if (s.state === "CLOSED") {
    const moved = await moveJob(repo, job.id, "rejected", {
      who: "person",
      reason: `PR #${pr.number} closed on GitHub without merging`,
      check: stillOpen,
      patch: (j) => {
        endLane(j, "its PR closed on GitHub");
        j.pr = { ...pr, state: "closed" };
        delete j.held;
      },
    });
    writeReport(repo, moved);
    return [`${job.id}  PR #${pr.number} closed on GitHub without merging → rejected${stopped}`];
  }
  // Still open: re-run the merge check when the target moved since the last one (only while it waits at Ready: a
  // job back in a lane gets the target's tip at its next Build).
  if (!prOpen(job)) return [];
  const tip = await targetTip(repo, cfg, target);
  if (!tip || tip === pr.onto || !pr.head) return [];
  const dir = jobDirOf(repo, job.id);
  const log = path.join(roundDir(dir, job.round), "merge.log");
  const diff = (await diffSize(repo, job.base, pr.head).catch(() => null))?.files;
  const m = await mergeToTarget(repo, cfg, job, pr.head, { log, onCheck: checking(repo, job.id, log), prBody: (c) => prBodyOf(repo, cfg, job, c, diff) });
  const why = `${target} moved (${(pr.onto ?? "").slice(0, 7)} → ${tip.slice(0, 7)}) while PR #${pr.number} was open`;
  if (m.ok && m.via === "pr") return [(await prOpened(repo, cfg, job, m, pr.head, `${why}: merge check re-run → `)).line];
  if (m.ok) return [];
  if (!m.back) return [`${job.id}  ${why}: merge check not re-run: ${m.why}`];
  return [(await mergeFailed(repo, job, m, pr.head)).line];
}
