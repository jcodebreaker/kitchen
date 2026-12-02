// Build's checks in a worktree, and the job's `checking` while a check runs (ADR 0025 §4).
import path from "node:path";
import { type CheckRun, type OnCheck, prepareOf, runChecks } from "../../checks/run-checks.ts";
import { type Config, checksFor } from "../../config.ts";
import { appendLedger } from "../../ledger/append.ts";
import type { Job } from "../machine.ts";
import { jobDirOf, roundDir, updateJob, writeAtomic } from "../store.ts";

/** Build's checks (kitchen.yaml, `when: build`) in `wt`, kept in the round folder (checks.json, checks.log) and the ledger. */
export async function buildChecks(repo: string, cfg: Config, job: Job, wt: string): Promise<{ ok: boolean; bad?: CheckRun; log: string }> {
  const dir = jobDirOf(repo, job.id);
  const rd = roundDir(dir, job.round);
  // ADR 0021: `when: merge` checks (an e2e suite) wait for the trial merge.
  const log = path.join(rd, "checks.log");
  const r = await runChecks({ dir: wt, checks: checksFor(cfg, "build"), prepare: prepareOf(cfg), stateDir: dir, log, onCheck: checking(repo, job.id, log) });
  writeAtomic(path.join(rd, "checks.json"), `${JSON.stringify(r.results, null, 2)}\n`);
  appendLedger(repo, {
    job: job.id,
    stage: "build",
    round: job.round,
    event: "checks",
    key: `${job.id}/m${job.moves}/checks/${Date.now()}`,
    result: r.ok ? "pass" : "fail",
  });
  return { ok: r.ok, bad: r.results.find((x) => !x.ok), log };
}

/** ADR 0025 §4: the job says which check runs now (`checking`), for the dashboard; cleared when the checks end. */
export const checking =
  (repo: string, id: string, log: string): OnCheck =>
  async (cmd) => {
    await updateJob(repo, id, (j) => {
      if (cmd) j.checking = { cmd, at: new Date().toISOString(), log: path.relative(jobDirOf(repo, id), log) };
      else delete j.checking;
      return j;
    });
  };
