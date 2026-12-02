// After review: the hold at Ready, the merge gate, the merge check lane (regress), and what a failed merge means.
import fs from "node:fs";
import path from "node:path";
import { type Config, loadConfig, targetOf } from "../../config.ts";
import { commentOnMerge } from "../../inbox/comment.ts";
import { addFindings, reviewFindings } from "../../inbox/findings.ts";
import { namedBy, removals, touchedFeatures } from "../../verify/map.ts";
import { mapOf } from "../../verify/where.ts";
import { diffSize, git, revParse } from "../git.ts";
import { changesOf, matchPath, readFeatureVerdict, readReview, regressDir } from "../lanes.ts";
import {
  CATCH_UP_LIMIT,
  isCatchUp,
  type Job,
  type JobPr,
  type Lane,
  MERGE_CHECK_SAW,
  outOfCatchUps,
  outOfRounds,
  PR_OPEN_WORDS,
  prOpen,
  TICKET_ONLY,
} from "../machine.ts";
import { prReport, writeReport } from "../report.ts";
import { dropTrial, type MergeOutcome, mergeToTarget } from "../staging.ts";
import { checksFile, findJob, jobDirOf, listJobs, roundDir, updateJob, writeAtomic } from "../store.ts";
import { checking } from "./build-checks.ts";
import { closeRun, type Finished, moveOn, refuseLane, type Who } from "./lane-end.ts";
import { diffFiles, fenced, stopApp } from "./shared.ts";

/** Keeps a trial merge waiting for its regress lane alive (the worktree can be made again from it). */
const driveRef = (id: string) => `refs/kitchen/drive/${id}`;

/**
 * ADR 0033: each job held at Ready because its merge check found the app's fixed port in use. While the port still
 * answers it keeps waiting (nothing runs); once it is free, the merge gate runs again. The lines to say.
 */
export async function retryMergeWaits(repo: string, cfg: Config): Promise<string[]> {
  const waiting = listJobs(repo).filter((j) => j.stage === "ready" && j.mergeWait && !j.archived && !j.running);
  if (!waiting.length) return [];
  const { fixedPortBusy } = await import("../../qa/app.ts");
  if (await fixedPortBusy(cfg.app)) return [];
  const said: string[] = [];
  for (const w of waiting) {
    const job = await updateJob(repo, w.id, (j) => {
      delete j.mergeWait;
      delete j.held;
      return j;
    });
    const head = job.reviewed?.head ?? (await revParse(repo, job.branch));
    if (!head) continue;
    const r = await gateMerge(repo, cfg, job, head);
    said.push("refused" in r ? `${job.id}  ${r.refused}` : r.line);
  }
  return said;
}

/** The features a trial merge touches: its changed files against the `Code:` lines of the map it carries. */
async function touchedBy(repo: string, cfg: Config, t: { onto: string; sha: string }): Promise<string[]> {
  const changed = (await git(repo, ["diff", "--name-only", t.onto, t.sha])).stdout.split("\n").filter(Boolean);
  return touchedFeatures((await mapOf(repo, cfg, t.sha)).features, changed).map((f) => f.id);
}

async function dropDrive(repo: string, job: Job) {
  if (job.drive) await dropTrial(repo, job.drive.wt);
  await git(repo, ["update-ref", "-d", driveRef(job.id)], { allowFail: true });
}

/**
 * Review passed: merge into the job's target, or stop at Ready for a person (high risk, a large diff, auto-merge
 * off). ADR 0026 §4: with `staging.merge: pr` nothing is held: the PR itself waits for a person.
 */
export async function mergeOrHold(repo: string, cfg: Config, job: Job, head: string): Promise<Finished | { refused: string }> {
  const size = await diffSize(repo, job.base, head);
  const hot = size.files.map((f) => f.p).filter((p) => cfg.high_paths.some((g) => matchPath(g, p)));
  const hold = !cfg.staging.auto_merge
    ? "auto-merge is off (staging.auto_merge: false)"
    : job.risk === "high"
      ? "high risk: a person merges it"
      : hot.length
        ? `it changes high-risk paths (${hot.slice(0, 3).join(", ")}): a person merges it`
        : size.lines > cfg.staging.max_lines
          ? `${size.lines} changed lines, over ${cfg.staging.max_lines}: a person reviews a change this big`
          : null;
  if (hold && cfg.staging.merge === "kitchen")
    return moveOn(repo, job, "ready", `${job.id}  review PASS → ready (${hold})`, { patch: (j) => Object.assign(j, { held: hold }) });
  return gateMerge(repo, cfg, job, head);
}

/**
 * `kitchen merge <id>`: a person merges a job held at Ready. The same gate as an auto-merge (the map backstop, the
 * trial merge on the target's tip, every check, the merge check lane when features are touched, compare-and-swap, the
 * PR on GitHub, the issue comment), without the hold: the person said yes. A conflict or red checks go back to
 * Build as after a review; what only blocks the move (the target checked out, the branch moved) leaves it at Ready.
 * A job whose PR is open (staging.merge: pr) is merged on GitHub, never here.
 */
export async function mergeHeld(repo: string, id: string): Promise<Finished | { refused: string }> {
  const cfg = loadConfig(repo);
  const job = findJob(repo, id);
  if (job.archived) return { refused: `${job.id} was removed (kitchen restore shows it again)` };
  if (job.stage !== "ready") return { refused: `${job.id} is ${job.stage}: kitchen merge takes a job held at Ready (kitchen status shows it ready(held))` };
  if (prOpen(job))
    return { refused: `${job.id} waits on its PR #${job.pr?.number}${job.pr?.url ? ` (${job.pr.url})` : ""}: merge it on GitHub (staging.merge: pr)` };
  const head = job.reviewed?.head ?? (await revParse(repo, job.branch));
  if (!head) return { refused: `${job.id} has no branch ${job.branch} to merge` };
  return gateMerge(repo, cfg, job, head, "person");
}

/** The PR's body (ADR 0026 §4): the merge check's result, then the Report (screenshots named, not inlined). */
export function prBodyOf(repo: string, cfg: Config, job: Job, c: { onto: string; sha: string }, diff?: { p: string; a: number; d: number }[]): string {
  const target = targetOf(cfg, job);
  const check = `**Merge check:** merged onto \`${target}\` at ${c.onto.slice(0, 12)}, every check passed on the result (${c.sha.slice(0, 12)}). Kitchen re-runs it when \`${target}\` moves and never merges this PR itself.`;
  return `${check}\n\n${prReport(repo, { ...job, stage: "ready", held: PR_OPEN_WORDS, pr: { number: 0, url: "", ...job.pr, state: "open" } }, diff)}`;
}

/** The merge gate after the hold: an auto-merge (the orchestrator) or a person's yes (`kitchen merge`). */
async function gateMerge(repo: string, cfg: Config, job: Job, head: string, who: Who = "orchestrator"): Promise<Finished | { refused: string }> {
  const dir = jobDirOf(repo, job.id);
  const target = targetOf(cfg, job);
  const by = who === "person" ? ({ by: "person" } as const) : {};
  // The backstop for ADR 0017 §4: whatever path a map change took into the branch, it may not weaken an earlier check.
  const changes = changesOf(dir);
  const weak = removals((await mapOf(repo, cfg, job.base)).features, (await mapOf(repo, cfg, head)).features).filter((r) => !namedBy(r, changes));
  if (weak.length)
    return mergeFailed(repo, job, {
      who,
      back: true,
      why: `the branch weakens the verify map without a CHANGES: line naming it (${weak
        .slice(0, 3)
        .map((r) => `${r.item} ${r.kind === "expected" ? "expected result changed" : "removed"}`)
        .join("; ")}): put those recipes back`,
    });
  const log = path.join(roundDir(dir, job.round), "merge.log");
  const diff = await diffFiles(repo, job.base, head);
  // ADR 0043: with qa.scope: ticket the trial merge and its checks run as ever, but no feature is driven: the ones it
  // touches are only named in the line.
  const notDriven: string[] = [];
  const m = await mergeToTarget(repo, cfg, job, head, {
    log,
    // ADR 0035: the person saw the merge check's failure and said merge: no drive again.
    gate:
      who === "person" && job.held?.startsWith(MERGE_CHECK_SAW)
        ? undefined
        : cfg.qa.scope === "ticket"
          ? async (t) => {
              notDriven.push(...(await touchedBy(repo, cfg, t)));
              return [];
            }
          : (t) => touchedBy(repo, cfg, t),
    onCheck: checking(repo, job.id, log),
    prBody: (c) => prBodyOf(repo, cfg, job, c, diff),
  });
  const said = `${who === "person" ? "you said merge" : "review PASS"}${notDriven.length ? `, ${TICKET_ONLY}: ${notDriven.join(", ")}` : ""}`;
  if (m.ok) return m.via === "pr" ? prOpened(repo, cfg, job, m, head, `${said} → `, who) : merged(repo, cfg, job, m, `${said} → `, who);
  if (m.drive) {
    await git(repo, ["update-ref", driveRef(job.id), m.drive.sha]);
    const drive = { ...m.drive, head, ...by };
    return moveOn(repo, job, "regress", `${job.id}  ${said} → regress: drive ${m.drive.features.join(", ")} on ${target} with this job merged`, {
      who,
      patch: (j) => Object.assign(j, { drive }),
    });
  }
  // Nothing to build again (the target checked out, the branch moved): a held job stays held, and the person hears why.
  if (who === "person" && !m.back) return { refused: `${job.id} not merged: ${m.why}` };
  return mergeFailed(repo, job, { ...m, who }, head);
}

async function merged(
  repo: string,
  cfg: Config,
  job: Job,
  m: Extract<MergeOutcome, { ok: true }>,
  extra = "review PASS → ",
  who: Who = "orchestrator",
): Promise<Finished> {
  const target = targetOf(cfg, job);
  const f = await moveOn(repo, job, "done", `${job.id}  ${extra}merged into ${target} (${m.sha.slice(0, 7)}${m.pr ? `, PR #${m.pr}` : ""})`, {
    who,
    patch: (j) => {
      j.merged = { into: target, sha: m.sha, at: new Date().toISOString(), via: m.via === "local" ? "local" : "github" };
      // A person's yes lands now, or after the merge check lane it needed (its trial merge carries the yes).
      if (who === "person" || j.drive?.by === "person") j.mergedBy = "person";
      if (m.pr) j.pr = { number: m.pr, url: m.url ?? "", state: "merged" };
      delete j.drive;
    },
  });
  return { ...f, line: await commentedOnMerge(repo, job.id, f.line) };
}

/** ADR 0022 §5: a job from a GitHub issue says on the issue that it merged (best effort; never closes it). The line, with what was said. */
export async function commentedOnMerge(repo: string, id: string, line: string): Promise<string> {
  const said = await commentOnMerge(repo, findJob(repo, id)).catch(() => []);
  return said.length ? `${line}; ${said.join("; ")}` : line;
}

/**
 * ADR 0026 §4: the merge check passed and the PR into the target is open (or updated): the job waits at Ready for a
 * person to merge it on GitHub. A job already there (its target moved, `syncPrs` re-ran the check) stays.
 */
export async function prOpened(
  repo: string,
  cfg: Config,
  job: Job,
  m: Extract<MergeOutcome, { ok: true }>,
  head: string,
  extra: string,
  who: Who = "orchestrator",
): Promise<Finished> {
  const pr: JobPr = { number: m.pr ?? 0, url: m.url ?? "", state: "open", onto: m.onto ?? "", head };
  const line = `${job.id}  ${extra}PR #${pr.number} into ${targetOf(cfg, job)}${pr.url ? ` (${pr.url})` : ""}, merge check green on ${(pr.onto ?? "").slice(0, 7)}: ${PR_OPEN_WORDS}`;
  if (job.stage === "ready") {
    const j = await updateJob(repo, job.id, (x) => ({ ...x, pr, held: PR_OPEN_WORDS, drive: undefined }));
    writeReport(repo, j, { diff: await diffFiles(repo, j.base, j.branch) });
    return { id: job.id, from: "ready" as Lane, to: null, line };
  }
  return moveOn(repo, job, "ready", line, {
    who,
    patch: (j) => {
      j.pr = pr;
      j.held = PR_OPEN_WORDS;
      delete j.drive;
    },
  });
}

/** The round's checks were green on the job branch alone (Build's `job finish` ran them). */
function greenAlone(dir: string, round: number): boolean {
  try {
    return (JSON.parse(fs.readFileSync(checksFile(dir, round), "utf8")) as { ok: boolean }[]).every((c) => c.ok);
  } catch {
    return false;
  }
}

/**
 * Not merged: back to Build when the work needs it, else Ready for a person. ADR 0018: when only the target moving
 * caused it (a conflict, or checks red on the merged result that were green on the branch), it is a catch-up that
 * costs no round; three in a row go to a person. Anything else back to Build is a round.
 */
export async function mergeFailed(
  repo: string,
  job: Job,
  m: { why: string; back: boolean; cause?: "conflict" | "checks"; onto?: string; tail?: string; mergeOnly?: boolean; who?: Who; wait?: string },
  head?: string,
): Promise<Finished> {
  const who = m.who ?? "orchestrator";
  // ADR 0033: the merge check's app found its fixed port in use (another job's app, or the person's): not the
  // change. Held at Ready, tried again by `job next` once the port is free; no round, no catch-up spent.
  if (m.wait) {
    const wait = { why: m.wait, at: new Date().toISOString() };
    const line = `${job.id}  ${m.why} → ready (tried again on the next wave once the port is free; no round spent)`;
    if (job.stage === "ready") {
      await updateJob(repo, job.id, (j) => Object.assign(j, { held: m.why, mergeWait: wait }));
      return { id: job.id, from: "review", to: "ready", line };
    }
    return moveOn(repo, job, "ready", line, {
      who,
      patch: (j) => {
        j.held = m.why;
        j.mergeWait = wait;
        delete j.drive;
      },
    });
  }
  const dir = jobDirOf(repo, job.id);
  const cfg = loadConfig(repo);
  const target = targetOf(cfg, job);
  // The red check's last lines go with it: the next builder reads them (an e2e suite's failure says what broke).
  writeAtomic(path.join(roundDir(dir, job.round), "merge.txt"), `${m.why}\n${m.tail ? `${fenced(m.tail)}\n` : ""}`);
  const targetAhead = !!(m.onto && head) && (await git(repo, ["merge-base", "--is-ancestor", m.onto, head], { allowFail: true })).code !== 0;
  if (m.back && isCatchUp({ cause: m.cause, greenAlone: greenAlone(dir, job.round), stagingAhead: targetAhead, mergeOnly: m.mergeOnly })) {
    if (outOfCatchUps(job))
      return moveOn(repo, job, "needs-human", `${job.id}  merge into ${target} failed: ${m.why}, ${CATCH_UP_LIMIT} catch-ups already → needs-human`, {
        who,
        reason: `${target} keeps moving under it (${CATCH_UP_LIMIT} catch-ups)`,
        patch: (j) => delete j.drive,
      });
    return moveOn(
      repo,
      job,
      "build",
      `${job.id}  merge into ${target} failed: ${m.why} → build (catch-up ${(job.catchUps ?? 0) + 1} of ${CATCH_UP_LIMIT}, no round spent)`,
      { who, catchUp: true, patch: (j) => delete j.drive },
    );
  }
  // From Ready (a person's merge) the round starts a fresh budget, as a follow-up does.
  if (m.back && (job.stage === "ready" || !outOfRounds(job)))
    return moveOn(repo, job, "build", `${job.id}  merge into ${target} failed: ${m.why} → build (round ${job.round + 1})`, {
      who,
      patch: (j) => delete j.drive,
    });
  return moveOn(repo, job, "ready", `${job.id}  review PASS, not merged: ${m.why} → ready`, {
    who,
    patch: (j) => {
      j.held = `not merged: ${m.why}`;
      delete j.drive;
    },
  });
}

/**
 * ADR 0017 §3: the regress lane drove the touched features on the trial merge. Red holds the job at Ready for a
 * person (ADR 0035); green lands that exact merge if the target hasn't moved, else Kitchen merges again and, when the
 * new merge touches features too, the lane drives them again. With `staging.merge: pr`, the PR opens instead.
 */
export async function finishRegress(repo: string, cfg: Config, job: Job): Promise<Finished> {
  const dir = jobDirOf(repo, job.id);
  const d = job.drive;
  await stopApp(repo, job.id);
  if (!d) return refuseLane(repo, job, "no trial merge recorded for this job (it passes review first)");
  const v = readFeatureVerdict(regressDir(dir, job.round), d.features);
  if ("refused" in v) return refuseLane(repo, job, `regress: ${v.refused}`);
  // ADR 0035: a feature that fails on the trial merge is reported, never Build work: the job holds at Ready (with
  // staging.merge: pr, its PR opens and says so) and the person merges it or asks for changes.
  const saw =
    v.verdict === "FAIL"
      ? `${MERGE_CHECK_SAW}${v.features
          .filter((f) => f.result === "FAIL")
          .map((f) => `${f.id} fail${f.note ? `: ${f.note}` : ""}`)
          .join("; ")}`
      : null;
  if (saw && cfg.staging.merge !== "pr") {
    await dropDrive(repo, job);
    return moveOn(repo, job, "ready", `${job.id}  regress FAIL: ${saw} → ready (Merge it, or Ask for changes)`, {
      patch: (j) => {
        j.held = saw;
        delete j.drive;
      },
    });
  }
  const log = path.join(roundDir(dir, job.round), "merge.log");
  const diff = await diffFiles(repo, job.base, d.head);
  const m = await mergeToTarget(repo, cfg, job, d.head, {
    log,
    // ADR 0043: qa.scope set to ticket while this lane drove: the new merge isn't driven again.
    gate: cfg.qa.scope === "ticket" ? undefined : (t) => touchedBy(repo, cfg, t),
    drove: { onto: d.onto, sha: d.sha },
    onCheck: checking(repo, job.id, log),
    prBody: (c) => `${saw ? `**${saw[0].toUpperCase()}${saw.slice(1)}.** Merge it, or ask for changes.\n\n` : ""}${prBodyOf(repo, cfg, job, c, diff)}`,
  });
  if (m.ok) {
    await dropDrive(repo, job);
    const said = saw ? `regress FAIL: ${saw} → ` : `regress PASS (${d.features.join(", ")}) → `;
    return m.via === "pr" ? prOpened(repo, cfg, job, m, d.head, said) : merged(repo, cfg, job, m, said);
  }
  if (m.drive) {
    // The target moved while the features were driven: this is the new merge, drive it again (no new round).
    await git(repo, ["update-ref", driveRef(job.id), m.drive.sha]);
    const line = `${job.id}  regress PASS, but ${targetOf(cfg, job)} moved meanwhile: drive ${m.drive.features.join(", ")} again on the new merge`;
    await closeRun(repo, job, true, line);
    await updateJob(repo, job.id, (j) => ({
      ...j,
      running: null,
      drive: { ...(m.drive as NonNullable<typeof m.drive>), head: d.head, ...(d.by ? { by: d.by } : {}) },
    }));
    return { id: job.id, from: "regress", to: null, line };
  }
  await dropDrive(repo, job);
  // A person's yes carried by the trial merge stays theirs.
  return mergeFailed(repo, job, { ...m, who: d.by === "person" ? "person" : "orchestrator" }, d.head);
}

/**
 * ADR 0046 §4: the person overruled every finding this round's review blocked on (`kitchen job overrule`), and the job
 * is back at review with no lane open: it goes on as if that review had passed. Its notes that didn't block go to the
 * inbox, and the merge or the hold follows, as after a passing review.
 */
export async function letThrough(repo: string, id: string): Promise<Finished | { refused: string }> {
  const cfg = loadConfig(repo);
  const job = findJob(repo, id);
  if (job.stage !== "review" || job.running) return { refused: `${job.id} is ${job.stage}${job.running ? " with a lane open" : ""}: nothing to let through` };
  const head = await revParse(repo, job.branch);
  if (!head) return { refused: `${job.id} has no branch ${job.branch}` };
  const rv = readReview(jobDirOf(repo, job.id), job.round);
  if ("findings" in rv)
    await addFindings(
      repo,
      reviewFindings(
        job.id,
        job.round,
        rv.findings.filter((f) => !f.blocks),
      ),
    );
  await updateJob(repo, job.id, (j) => ({ ...j, reviewed: { head, round: j.round } }));
  return mergeOrHold(repo, cfg, findJob(repo, job.id), head);
}
