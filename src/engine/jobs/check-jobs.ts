// ADR 0028, ADR 0029 §6, ADR 0033 §4: a check is done: its findings proposed (again when that failed), its recipes
// kept, and the check filed again once the tooling it waits for merged.
import fs from "node:fs";
import path from "node:path";
import { type Config, loadConfig, targetOf } from "../../config.ts";
import { addFindings, findingProposal, proposeCheckFindings, qaFindings } from "../../inbox/findings.ts";
import { appendLedger } from "../../ledger/append.ts";
import { withFileLock } from "../../lock.ts";
import { admitMap, mapUpdates } from "../../verify/admit.ts";
import { runWorktree } from "../../verify/paths.ts";
import { mapMode, skippedLine } from "../../verify/where.ts";
import { fileTicket } from "../control.ts";
import { git } from "../git.ts";
import { criteriaOf, type QaFinding, type QaVerdict, qaDir, readQa } from "../lanes.ts";
import type { Job, JobCheck } from "../machine.ts";
import { numOf } from "../refine.ts";
import { writeReport } from "../report.ts";
import { mergeToTarget } from "../staging.ts";
import { findJob, jobDirOf, kitchenDir, listJobs, roundDir, updateJob } from "../store.ts";
import { checkRunId, dropCheckCheckout } from "./checkouts.ts";
import { type Finished, moveOn } from "./lane-end.ts";
import { firstLine } from "./shared.ts";

/**
 * ADR 0033 §4: each done check waiting for tooling whose every tooling proposal was run and whose job merged into the
 * check's target is filed again (same text, same target, a check), linked both ways, and the old check's Report is
 * written again. One check's failure is recorded on it (its card and Report say it) and never stops the others. A
 * check already filed again (a job with its `refiledFrom`, written with that job) is only linked, never filed twice.
 * The lines to say.
 */
export async function refileChecks(repo: string): Promise<string[]> {
  const jobs = listJobs(repo);
  const waiting = jobs.filter((j) => j.stage === "done" && j.check?.tooling?.length && !j.check.refiled && !j.archived);
  if (!waiting.length) return [];
  const cfg = loadConfig(repo);
  const { listProposals } = await import("../../inbox/store.ts");
  const ps = listProposals(repo);
  const merged = (pid: string, into: string) => {
    const p = ps.find((x) => x.id === pid);
    const built = p?.state === "run" && p.job ? jobs.find((j) => j.id === p.job) : undefined;
    return !!built && built.stage === "done" && built.merged?.into === into;
  };
  const said: string[] = [];
  for (const old of waiting) {
    const target = targetOf(cfg, old);
    if (!(old.check?.tooling ?? []).every((p) => merged(p, target))) continue;
    try {
      const done = await updateJob(repo, old.id, async (j) => {
        if (!j.check || j.check.refiled) return j;
        const had = listJobs(repo).find((x) => x.check?.refiledFrom === j.id);
        const fresh =
          had ??
          (await fileTicket(
            repo,
            fs
              .readFileSync(path.join(jobDirOf(repo, j.id), "ticket.md"), "utf8")
              .replace(/^# .*\n+/, "")
              .trim(),
            { title: j.title, target: j.target, check: true, refiledFrom: j.id },
          ));
        appendLedger(repo, {
          job: fresh.id,
          stage: "intake",
          round: 1,
          event: "refiled",
          key: `${j.id}/refiled`,
          detail: { from: j.id, tooling: j.check.tooling },
        });
        const tooling = (j.check.tooling ?? []).join(", ");
        j.check = { ...j.check, refiled: fresh.id, result: `Tooling merged (${tooling}): filed again as ${numOf(fresh.id)}` };
        delete j.check.refileError;
        said.push(`${j.id}  tooling merged (${tooling}) → filed again as ${fresh.id}`);
        return j;
      });
      writeReport(repo, done);
    } catch (e) {
      const error = firstLine(e);
      said.push(`${old.id}  filing it again failed: ${error} (tried again on the next wave)`);
      await updateJob(repo, old.id, (j) => {
        if (j.check) j.check.refileError = error;
        return j;
      }).catch(() => {});
    }
  }
  return said;
}

/**
 * Pure: a check's result words (ADR 0028 §4), as its card and Report say them. ADR 0033 §4: the tooling it waits for.
 * ADR 0026: `target`, the branch it checked when not staging.
 */
export function checkWords(o: { pass: number; total: number; findings: number; explore?: number; tooling?: string[]; target?: string }): string {
  const wait = o.tooling?.length ? ` · Waiting for tooling: ${o.tooling.join(", ")}` : "";
  if (o.findings) return `Found ${o.findings} problem${o.findings === 1 ? "" : "s"}${wait}`;
  if (wait) return wait.slice(3);
  const on = o.target ?? "staging";
  if (!o.total) return `Checked on ${on} · explored ${o.explore ?? 0} min, no problems`;
  return `Checked on ${on} · ${o.pass} of ${o.total} pass`;
}

/** The target a check's words name: the branch when it isn't staging. */
const wordsTarget = (cfg: Config, job: Job) => (targetOf(cfg, job) === cfg.staging.branch ? {} : { target: targetOf(cfg, job) });

/** ADR 0033 §4: for a check filed again after its tooling merged, the earlier attempt, said in a repeat proposal. */
function earlierTooling(repo: string, job: Job): string | undefined {
  const from = job.check?.refiledFrom;
  if (!from) return undefined;
  try {
    const old = findJob(repo, from);
    return `Tried before: check ${numOf(old.id)} proposed ${(old.check?.tooling ?? []).join(", ") || "its tooling"}, which merged, and this check (${numOf(job.id)}) still couldn't run. Look at what that change added before adding it again.`;
  } catch {
    return undefined;
  }
}

/**
 * ADR 0033 §4: the tooling proposals that hold the check until they merge, found by each tooling finding's inbox item
 * (so a chore several findings share is one id), and the problems: the other findings. `words` names the tooling for
 * the result: "not proposed yet" while the proposals haven't saved (ADR 0029 §6).
 */
function toolingOf(repo: string, job: string, round: number, findings: QaFinding[]): { tooling: string[]; problems: number; words: string[] } {
  const at = findings.flatMap((f, i) => (f.kind === "tooling" ? [i + 1] : []));
  const tooling = [...new Set(at.map((n) => findingProposal(repo, job, round, n)).filter((x): x is string => !!x))];
  return { tooling, problems: findings.length - at.length, words: at.length && !tooling.length ? ["not proposed yet"] : tooling };
}

/** ADR 0028 §4: a check is done: its findings proposed, its recipes kept. */
export async function closeCheck(repo: string, cfg: Config, job: Job, qa: QaVerdict): Promise<Finished> {
  const dir = jobDirOf(repo, job.id);
  const qd = qaDir(dir, job.round);
  const criteria = criteriaOf(dir);
  const onto = job.check?.onto ?? "";
  const target = targetOf(cfg, job);
  await addFindings(repo, qaFindings(job.id, job.round, qd));
  // ADR 0029 §6: a proposal that fails to save is recorded and retried, never dropped.
  let failed: string | null = null;
  const proposals = await proposeCheckFindings(repo, {
    job: job.id,
    title: job.title,
    earlier: earlierTooling(repo, job),
    round: job.round,
    onto,
    target,
    qaFolder: qd,
    findings: qa.findings,
  }).catch((e) => {
    failed = firstLine(e);
    return [] as string[];
  });
  const { tooling, problems, words } = toolingOf(repo, job.id, job.round, qa.findings);
  const map = await keepRecipes(repo, cfg, job, qd).catch((e) => skippedLine(firstLine(e)));
  await dropCheckCheckout(repo, job.id);
  const ids = new Set(criteria.map((c) => c.id));
  const pass = qa.criteria.filter((r) => ids.has(r.id) && r.result === "PASS").length;
  const result = checkWords({
    pass,
    total: criteria.length,
    findings: problems,
    explore: job.check?.explore,
    tooling: words,
    ...wordsTarget(cfg, job),
  });
  const outcome: JobCheck = {
    result,
    pass,
    total: criteria.length,
    findings: problems,
    proposals,
    ...(map ? { map } : {}),
    ...(tooling.length ? { tooling } : {}),
    ...(failed ? { proposalsFailed: { error: failed, round: job.round } } : {}),
  };
  const tail = [
    proposals.length ? `proposed ${[...new Set(proposals)].join(", ")} in the inbox` : "",
    failed ? `proposals failed: ${failed} (retried on the next wave)` : "",
    map,
  ].filter(Boolean);
  return moveOn(repo, job, "done", `${job.id}  check on ${target} ${onto.slice(0, 7)}: ${result}${tail.map((t) => ` · ${t}`).join("")} → done`, {
    patch: (j) => {
      j.check = { ...j.check, ...outcome };
      if (!failed) delete j.check.proposalsFailed;
    },
  });
}

/**
 * ADR 0029 §6: propose again the findings of each done check whose proposing failed. Idempotent per finding: each is
 * an inbox item keyed on job, round and its index, and a finding whose item already has a proposal gets that one back.
 * The lines to say.
 */
export async function retryProposals(repo: string): Promise<string[]> {
  if (!listJobs(repo).some((x) => x.check?.proposalsFailed && !x.archived)) return [];
  // One at a time: `job finish` and `job next` may both get here.
  return withFileLock(path.join(kitchenDir(repo), "proposals.lock"), () => proposeAgain(repo));
}

async function proposeAgain(repo: string): Promise<string[]> {
  const said: string[] = [];
  for (const j of listJobs(repo).filter((x) => x.check?.proposalsFailed && !x.archived)) {
    const pf = j.check?.proposalsFailed as { error: string; round: number };
    const dir = jobDirOf(repo, j.id);
    const qa = readQa(dir, pf.round, criteriaOf(dir), { check: true });
    if (!("criteria" in qa)) continue;
    const cfg = loadConfig(repo);
    const r = await proposeCheckFindings(repo, {
      job: j.id,
      title: j.title,
      earlier: earlierTooling(repo, j),
      round: pf.round,
      onto: j.check?.onto ?? "",
      target: targetOf(cfg, j),
      qaFolder: qaDir(dir, pf.round),
      findings: qa.findings,
    }).then(
      (ids) => ({ ids }),
      (e) => ({ error: firstLine(e) }),
    );
    const moved = await updateJob(repo, j.id, (x) => {
      if (!x.check) return x;
      if ("ids" in r) {
        x.check.proposals = r.ids;
        delete x.check.proposalsFailed;
        // ADR 0033 §4: the tooling proposals now exist: the check waits for them by id (`job next` files it again).
        const { tooling, problems } = toolingOf(repo, j.id, pf.round, qa.findings);
        if (tooling.length) {
          x.check.tooling = tooling;
          const c = x.check;
          x.check.result = checkWords({
            pass: c.pass ?? 0,
            total: c.total ?? 0,
            findings: problems,
            explore: c.explore,
            tooling,
          });
        }
      } else x.check.proposalsFailed = { ...pf, error: r.error };
      return x;
    });
    if ("ids" in r) writeReport(repo, moved);
    said.push("ids" in r ? `${j.id}  proposed ${[...new Set(r.ids)].join(", ")} in the inbox (retried)` : `${j.id}  proposals failed again: ${r.error}`);
  }
  return said;
}

/**
 * ADR 0028 §4: the recipes a check used, worth repeating (QA's `map/` files), added to the verify map: admitted as a
 * job's are (the contract, nothing weakened), then saved on this machine (verify.map: local) or committed on a
 * branch of the target's tip and merged into it as map upkeep is. The line to say, or "" when QA kept none. Never
 * throws for a map problem: it is the line, and the check is done anyway.
 */
async function keepRecipes(repo: string, cfg: Config, job: Job, qd: string): Promise<string> {
  if (!mapUpdates(qd).length) return "";
  const wt = runWorktree(repo, checkRunId(job.id));
  const onto = job.check?.onto ?? "";
  const ad = await admitMap(repo, wt, qd, { base: onto, changes: [], message: `Map updates from check ${job.id}`, cfg });
  if ("refused" in ad) return skippedLine(ad.refused);
  if (ad.skipped) return skippedLine(ad.skipped);
  if (mapMode(cfg) === "local" || !ad.sha) return ad.note ?? (ad.sha ? "" : "map unchanged");
  // Repo map: the commit is on the detached checkout; it lands on the target through the merge gate, as upkeep's.
  const branch = `kitchen/${checkRunId(job.id)}-map`;
  await git(repo, ["branch", "-f", branch, ad.sha]);
  if (!cfg.staging.auto_merge) return `map ${ad.files.join(", ")} left on ${branch} (staging.auto_merge is off: a person merges it)`;
  const pseudo = { ...job, branch, pr: null, title: `Map updates from check ${job.id}` } as Job;
  const m = await mergeToTarget(repo, cfg, pseudo, ad.sha, { log: path.join(roundDir(jobDirOf(repo, job.id), job.round), "map-merge.log"), merge: "kitchen" });
  if (!m.ok) return skippedLine(`not merged into ${targetOf(cfg, job)}: ${m.why} (the branch ${branch} stays)`);
  await git(repo, ["branch", "-D", branch], { allowFail: true });
  return `map ${ad.files.join(", ")} merged into ${targetOf(cfg, job)} (${m.sha.slice(0, 7)})`;
}
