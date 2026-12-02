// The checkouts a lane works in: a job's worktree, intake's and a check's detached checkouts, and the base they
// start from.
import fs from "node:fs";
import path from "node:path";
import { type Config, targetOf } from "../../config.ts";
import { runDir, runWorktree } from "../../verify/paths.ts";
import { branchExists, git, gitOut, revParse } from "../git.ts";
import type { Job } from "../machine.ts";
import { dropTrial, targetTip } from "../staging.ts";
import { intakeCheckoutOf, worktreeOf, writeAtomic } from "../store.ts";

/** The worktree of a job's first Build: kitchen/<id> from its target's tip (or the base when there is no staging yet). */
export async function ensureWorktree(repo: string, cfg: Config, job: Job): Promise<{ wt: string; base: string }> {
  const wt = worktreeOf(repo, job.id);
  if (fs.existsSync(path.join(wt, ".git"))) return { wt, base: job.base || (await gitOut(wt, ["rev-parse", "HEAD"])) };
  if (await branchExists(repo, job.branch)) {
    await git(repo, ["worktree", "add", "-q", wt, job.branch]);
    return { wt, base: job.base || (await gitOut(repo, ["merge-base", job.branch, targetOf(cfg, job)]).catch(() => "")) };
  }
  // ADR 0047: a work stream starts from its job's base, the same for every stream.
  const base = job.stream && job.base ? job.base : await baseCommit(repo, cfg, job);
  await git(repo, ["worktree", "add", "-q", "-b", job.branch, wt, base]);
  return { wt, base };
}

/**
 * What a job's first Build starts from: its target's tip (ADR 0026 §2). For staging, before there is one,
 * `staging.base`, else HEAD; a named target that is gone is an error (Kitchen never creates one).
 */
export async function baseCommit(repo: string, cfg: Config, job: Pick<Job, "target">): Promise<string> {
  const target = targetOf(cfg, job);
  const tip = await targetTip(repo, cfg, target);
  if (!tip && target !== cfg.staging.branch) throw new Error(`there is no branch ${target} (the job's target) to start from`);
  const base = tip ?? (await revParse(repo, cfg.staging.base)) ?? (await revParse(repo, "HEAD"));
  if (!base) throw new Error("the repo has no commit to branch from");
  return base;
}

/**
 * ADR 0025 §1: intake reads the base Build would start from, never the person's checkout (it may be on another
 * branch): a detached checkout of it under .kitchen/intake/<id>, made fresh for each intake lane.
 */
export async function intakeCheckout(repo: string, cfg: Config, job: Job): Promise<{ wt: string; base: string }> {
  const wt = intakeCheckoutOf(repo, job.id);
  const base = await baseCommit(repo, cfg, job);
  await dropTrial(repo, wt);
  await git(repo, ["worktree", "add", "-q", "--detach", wt, base]);
  return { wt, base };
}

/** Intake's checkout gone (its lane finished or was refused; the job removed). */
export const dropIntakeCheckout = (repo: string, id: string) => dropTrial(repo, intakeCheckoutOf(repo, id));

/** ADR 0028: a check's verify run (`.kitchen/verify/check-<job>/`), as a sweep's: its checkout of the target's tip. */
export const checkRunId = (id: string) => `check-${id}`;

/**
 * ADR 0028 §2: a check's QA drives its target's tip (staging, unless the ticket named another), never a branch: a
 * detached checkout under `.kitchen/verify/check-<job>/wt`, made fresh for each QA round, with its run.json as a
 * sweep's. `kitchen qa … <job>` drives the app from it; the evidence stays in the job's QA folder.
 */
export async function checkCheckout(repo: string, cfg: Config, job: Job): Promise<{ wt: string; base: string; run: string }> {
  const run = checkRunId(job.id);
  const wt = runWorktree(repo, run);
  const onto = await baseCommit(repo, cfg, job);
  await dropTrial(repo, wt);
  fs.mkdirSync(runDir(repo, run), { recursive: true });
  await git(repo, ["worktree", "add", "-q", "--detach", wt, onto]);
  writeAtomic(
    path.join(runDir(repo, run), "run.json"),
    `${JSON.stringify({ kind: "check", id: run, job: job.id, at: new Date().toISOString(), onto, features: [] }, null, 2)}\n`,
  );
  return { wt, base: onto, run };
}

/** A check's checkout gone (the check finished; the job removed). Its run folder (run.json) stays. */
export const dropCheckCheckout = (repo: string, id: string) => dropTrial(repo, runWorktree(repo, checkRunId(id)));
