// `kitchen job finish`: close a lane: read its files, run what Kitchen proves itself, and move the job, or refuse.
import fs from "node:fs";
import path from "node:path";
import { type Config, loadConfig, targetOf } from "../../config.ts";
import { addFindings, qaFindings, reviewFindings } from "../../inbox/findings.ts";
import { PromptSource } from "../../sources/prompt.ts";
import { type Admitted, admitMap, builderMapEdits, writeMapChanges } from "../../verify/admit.ts";
import { skippedLine } from "../../verify/where.ts";
import { CONFIRM_KEY, questionsAsked, readRounds, recordQuestion } from "../clarify.ts";
import { fileSlices } from "../control.ts";
import { git, gitOut, revParse } from "../git.ts";
import { blockedOf, changesOf, criteriaOf, intakeFile, leftOutOf, parseIntake, type QaVerdict, qaDir, readQa, readReview } from "../lanes.ts";
import { isCheck, type Job, outOfRounds, VERIFIED_WORDS } from "../machine.ts";
import { confirmQuestion, refineQuestion } from "../refine.ts";
import { findJob, jobDirOf, shortTitle, streamsOf, updateJob, worktreeOf } from "../store.ts";
import { dropStreams, type JoinState, joinProblem, mergeStreams, unjoined, writeJoin } from "../streams.ts";
import { buildChecks } from "./build-checks.ts";
import { closeCheck, retryProposals } from "./check-jobs.ts";
import { dropCheckCheckout, dropIntakeCheckout } from "./checkouts.ts";
import { type Finished, moveOn, refuseLane } from "./lane-end.ts";
import { movedOthers, worktreeTampered } from "./lane-guards.ts";
import { finishRegress, mergeOrHold } from "./merge.ts";
import { firstLine, stopApp } from "./shared.ts";
import { afterStreams, joinLane } from "./work-streams.ts";

/**
 * `key`: the lane run the caller started (`kitchen job start`'s `key`); a lane another start opened since is refused
 * untouched (ADR 0030 §3: two orchestrators never finish each other's lanes).
 */
export async function finish(repo: string, id: string, o: { key?: string } = {}): Promise<Finished | { refused: string }> {
  // ADR 0029 §6: a check's findings that failed to be proposed, proposed again; said on this finish's line.
  const again = await retryProposals(repo).catch((e) => [`proposing again failed: ${firstLine(e)}`]);
  const parent = findJob(repo, id).stream?.parent;
  const f = await finishLane(repo, id, o.key);
  // ADR 0047: a work stream's lane ended: its job goes to a person when the stream stopped, or joins once all are done.
  const more = parent && "line" in f ? await afterStreams(repo, loadConfig(repo), parent).catch((e) => [`${parent}  work streams: ${firstLine(e)}`]) : [];
  return "line" in f && (again.length || more.length) ? { ...f, line: [f.line, ...more, ...again].join("\n") } : f;
}

async function finishLane(repo: string, id: string, key?: string): Promise<Finished | { refused: string }> {
  const cfg = loadConfig(repo);
  const job = findJob(repo, id);
  if (key && job.running && job.running.key !== key)
    return { refused: `${job.id}: the open ${job.running.lane} lane is another run's (${job.running.key}), not ${key}: nothing finished` };
  if (job.archived) return { refused: `${job.id} was removed by the person: this lane's result is dropped` };
  if (!job.running) {
    if (job.stage === "done" && job.mergedBy === "github")
      return { refused: `${job.id}'s PR #${job.pr?.number} was merged on GitHub: this lane's result is dropped` };
    if (job.stage === "rejected" && job.pr?.state === "closed")
      return { refused: `${job.id}'s PR #${job.pr?.number} was closed: this lane's result is dropped` };
    if (job.stage === "paused")
      return { refused: `${job.id} was ${job.pausedReason === "by-you: stopped" ? "stopped" : "paused"} by the person: this lane's result is dropped` };
    return { refused: `${job.id} has no lane open (it is ${job.stage}): nothing to finish` };
  }
  const lane = job.running.lane;
  // ADR 0030 §2: what a lane may not touch: its worktree's git plumbing, another job's branch.
  const tampered =
    (job.worktree && job.worktree !== repo ? await worktreeTampered(repo, job.worktree, job.running.wtConfig) : null) ?? (await movedOthers(repo, job));
  if (tampered) return refuseLane(repo, job, tampered);
  if (lane === "intake") return finishIntake(repo, cfg, job);
  const wt = job.worktree || worktreeOf(repo, job.id);
  if (lane === "build") return finishBuild(repo, cfg, job, wt);
  if (lane === "qa" && isCheck(job)) return finishCheck(repo, cfg, job);
  if (lane === "qa") return finishQa(repo, cfg, job, wt);
  if (lane === "regress") return finishRegress(repo, cfg, job);
  return finishReview(repo, cfg, job);
}

/**
 * Intake's intake.md: rejected, a question for the person, or accepted: to Build, or to QA for a check (held for the
 * person's approval with intake.confirm).
 */
async function finishIntake(repo: string, cfg: Config, job: Job): Promise<Finished> {
  const dir = jobDirOf(repo, job.id);
  await dropIntakeCheckout(repo, job.id);
  const f = intakeFile(dir);
  if (!fs.existsSync(f)) return refuseLane(repo, job, `no ${path.relative(repo, f)}`);
  const i = parseIntake(fs.readFileSync(f, "utf8"), { strict: true });
  if ("refused" in i) return refuseLane(repo, job, `intake.md: ${i.refused}`);
  if (i.decision === "REJECT") return moveOn(repo, job, "rejected", `${job.id}  rejected by intake: ${i.reason}`, { reason: i.reason });
  if (i.decision === "NEEDS-INFO" || i.decision === "REFINE") {
    const what = i.decision === "REFINE" ? `refine (${i.reason})` : i.question;
    if (questionsAsked(readRounds(dir)) >= 2)
      return moveOn(repo, job, "needs-human", `${job.id}  intake asked a third question → needs-human`, {
        reason: `intake still can't decide after 2 answers: ${what}`,
      });
    // ADR 0020: a reply that doesn't settle the readings may be sent back to refine; the two-question limit above
    // ends it at a person, never at intake guessing.
    const key = `${job.id}/m${job.moves}`;
    const question = i.decision === "REFINE" ? refineQuestion(job, i.reason, i.items) : i.question;
    recordQuestion(dir, { key, question });
    await new PromptSource(repo).ask(job, { key, text: question });
    if (i.decision === "NEEDS-INFO") return moveOn(repo, job, "needs-info", `${job.id}  needs-info: ${i.question}`, { reason: i.question });
    return moveOn(repo, job, "needs-info", `${job.id}  needs-info: refine with you (${i.reason})`, {
      reason: `refine: ${i.reason}`,
      patch: (j) => {
        if (i.title) j.title = shortTitle(i.title) ?? j.title;
        j.waits = { for: "refine", reason: i.reason, at: new Date().toISOString() };
      },
    });
  }
  // ADR 0028 §5: `kitchen ticket --check` forces the kind.
  if (job.check?.forced && i.kind !== "check")
    return refuseLane(repo, job, `intake.md: the person filed this as a check (kitchen ticket --check): KIND: check, not ${i.kind}`);
  const check = i.kind === "check";
  const title = shortTitle(i.title ?? undefined);
  const accepted = (j: Job) => {
    if (title) j.title = title;
    j.kind = i.kind;
    j.risk = i.risk;
    j.surfaces = i.surfaces;
    j.files = i.files;
    j.after = i.after;
    if (check) j.check = { ...j.check, ...(i.explore ? { explore: i.explore } : {}) };
    // ADR 0028 amendment: KEEP: no is built and verified, never merged unless promoted.
    if (!i.keep) j.keep = false;
    else delete j.keep;
  };
  const what = check ? `check${i.explore ? ` (explore ${i.explore} min)` : ""}` : `${i.kind} ${i.risk}${i.keep ? "" : " (KEEP: no)"}`;
  // ADR 0020 §3: intake.confirm holds every accepted job for the person's approval (`kitchen approve`).
  if (cfg.intake.confirm) {
    const key = `${job.id}/m${job.moves}${CONFIRM_KEY}`;
    const question = confirmQuestion(job, i.criteria, leftOutOf(dir));
    recordQuestion(dir, { key, question });
    await new PromptSource(repo).ask(job, { key, text: question });
    return moveOn(repo, job, "needs-info", `${job.id}  intake ACCEPT ${what}: ${i.criteria.length} criteria → waits for your approval`, {
      reason: "confirm: approve the criteria",
      patch: (j) => {
        accepted(j);
        j.waits = { for: "confirm", at: new Date().toISOString() };
      },
    });
  }
  // ADR 0028 §2: a check goes straight to QA on its target's tip; it has no slices to file.
  if (check)
    return moveOn(repo, job, "qa", `${job.id}  intake ACCEPT ${what}: ${i.criteria.length} criteria → qa on ${targetOf(cfg, job)}`, { patch: accepted });
  // ADR 0020: the later slices are filed when the job goes to Build (with the gate, on approve: the split may change).
  const filed = await fileSlices(repo, job, i.slices);
  return moveOn(repo, job, "build", `${job.id}  intake ACCEPT ${what}: ${i.criteria.length} criteria → build${filed}`, { patch: accepted });
}

/** A Build lane (a work stream's, a join lane's): the worktree clean, the branch ahead of its base, the checks green. */
async function finishBuild(repo: string, cfg: Config, job: Job, wt: string): Promise<Finished> {
  const dir = jobDirOf(repo, job.id);
  // ADR 0047 §4: a join lane that stopped is the person's, whatever it left in the worktree.
  const joining = job.streams?.phase === "join";
  const stopped = joining && job.running?.stream ? blockedOf(path.join(dir, job.running.stream)) : null;
  if (stopped)
    return moveOn(repo, job, "needs-human", `${job.id}  the join lane stopped: ${stopped} → needs-human`, { reason: `the join lane stopped: ${stopped}` });
  const dirty = (await git(wt, ["status", "--porcelain"])).stdout.trim();
  if (dirty) return refuseLane(repo, job, `the worktree has uncommitted changes (commit them): ${dirty.split("\n").slice(0, 5).join("; ")}`);
  if ((await git(repo, ["merge-base", "--is-ancestor", job.base, job.branch], { allowFail: true })).code)
    return refuseLane(
      repo,
      job,
      `${job.branch} doesn't contain ${targetOf(cfg, job)}'s ${job.base.slice(0, 7)}: conclude the merge Kitchen started (resolve, git add, git commit)`,
    );
  // ADR 0047 §4: the join lane concluded the merge Kitchen left; the streams still to merge go in now (another
  // conflict: another join lane). The checks below then run on the whole.
  if (joining) {
    let left: Job[];
    try {
      const m = await mergeStreams(repo, job, streamsOf(repo, job.id));
      if (m.conflict) {
        const s: JoinState = { at: new Date().toISOString(), ...m, checks: null };
        writeJoin(dir, job.round, s);
        return joinLane(repo, job, joinProblem(s));
      }
      left = await unjoined(repo, job, streamsOf(repo, job.id));
    } catch (e) {
      return refuseLane(repo, job, firstLine(e));
    }
    if (left.length) return refuseLane(repo, job, `${job.branch} lacks ${left.map((k) => k.branch).join(", ")}: every work stream is joined`);
  }
  const ahead = Number(await gitOut(repo, ["rev-list", "--count", `${job.base}..${job.branch}`]));
  if (!ahead) {
    // ADR 0038: a builder that stopped (`BLOCKED: <why>`) is the person's to decide: no try spent, no retry.
    const blocked = job.running?.stream ? blockedOf(path.join(dir, job.running.stream)) : null;
    if (blocked)
      return moveOn(repo, job, "needs-human", `${job.id}  the builder stopped: ${blocked} → needs-human`, { reason: `the builder stopped: ${blocked}` });
    return refuseLane(repo, job, `${job.branch} has no commit since ${job.base.slice(0, 7)}: nothing was built`);
  }
  const edits = await builderMapEdits(repo, job.base, job.branch, job.mapCommits ?? []);
  if (edits.length)
    return refuseLane(
      repo,
      job,
      `the build changed the verify skill (${edits.slice(0, 3).join(", ")}): builders never edit verify-*/, QA keeps the map. Put those files back as they were on ${targetOf(cfg, job)} and commit`,
    );
  // ADR 0047 §4: a work stream is done here; the checks run once on the join (its part alone may not pass them).
  if (job.stream)
    return moveOn(
      repo,
      job,
      "done",
      `${job.id}  built (${ahead} commit${ahead === 1 ? "" : "s"}) → done: work stream s${job.stream.n} of ${job.stream.parent} (the checks run on the join)`,
    );
  const c = await buildChecks(repo, cfg, job, wt);
  if (!c.ok)
    return refuseLane(repo, job, `the checks failed: ${c.bad?.name} (exit ${c.bad?.exit ?? "timeout"}); the log is ${path.relative(repo, c.log)}`, {
      checks: { ok: false, name: c.bad?.name, exit: c.bad?.exit },
    });
  const built = await moveOn(
    repo,
    job,
    "qa",
    `${job.id}  ${joining ? `joined its work streams (${ahead} commits)` : `built (${ahead} commit${ahead === 1 ? "" : "s"})`}, checks pass → qa`,
    {
      patch: (j) => {
        if (j.streams) j.streams.phase = "joined";
      },
    },
  );
  // ADR 0047: joined, the streams' worktrees and branches go.
  return joining ? { ...built, line: `${built.line}${await dropStreams(repo, job)}` } : built;
}

/** QA's verdict on a job (a check's is finishCheck): PASS to review (or done, KEEP: no), FAIL back to Build. */
async function finishQa(repo: string, cfg: Config, job: Job, wt: string): Promise<Finished> {
  const dir = jobDirOf(repo, job.id);
  await stopApp(repo, job.id);
  const qa = readQa(dir, job.round, criteriaOf(dir), { strict: true });
  if ("refused" in qa) return refuseLane(repo, job, `QA: ${qa.refused}`);
  if (qa.verdict === "INCOMPLETE") return qaIncomplete(repo, job, qa);
  // ADR 0022: what QA saw beyond the criteria goes to the outer loop's inbox (Kitchen findings).
  await addFindings(repo, qaFindings(job.id, job.round, qaDir(dir, job.round)));
  if (qa.verdict === "PASS") {
    // ADR 0027 §3: a map update never blocks a tested change: whatever fails writing it is said, and the job moves on.
    const ad = await admitMap(repo, wt, qaDir(dir, job.round), {
      base: job.base,
      changes: changesOf(dir),
      message: `Map updates from QA (job ${job.id}, round ${job.round})`,
      cfg,
    }).catch((e) => ({ files: [], sha: null, changes: [], skipped: firstLine(e) }) as Admitted);
    if ("refused" in ad) return refuseLane(repo, job, `QA's map update: ${ad.refused}`);
    if (ad.files.length && !ad.skipped) writeMapChanges(dir, ad.changes);
    // ADR 0028 amendment: KEEP: no ends here, verified and not merged; the branch stays for `kitchen promote`.
    if (job.keep === false) {
      const head = (await revParse(repo, job.branch)) ?? "";
      return moveOn(repo, job, "done", `${job.id}  QA PASS (${passCount(qa)}) → done: ${VERIFIED_WORDS} (KEEP: no; kitchen promote ${job.id} merges it)`, {
        patch: (j) => {
          if (ad.sha) j.mapCommits = [...(j.mapCommits ?? []), ad.sha];
          if (ad.skipped) j.mapSkipped = ad.skipped;
          j.verified = { words: VERIFIED_WORDS, head, at: new Date().toISOString() };
        },
      });
    }
    const kept = [
      ad.sha ? `map ${ad.files.join(", ")} committed (${ad.sha.slice(0, 7)})` : "",
      ad.note ?? "",
      ad.skipped ? skippedLine(ad.skipped) : "",
    ].filter(Boolean);
    return moveOn(repo, job, "review", `${job.id}  QA PASS (${passCount(qa)})${kept.map((k) => ` · ${k}`).join("")} → review`, {
      patch: (j) => {
        if (ad.sha) j.mapCommits = [...(j.mapCommits ?? []), ad.sha];
        if (ad.skipped) j.mapSkipped = ad.skipped;
        else if (ad.files.length) delete j.mapSkipped;
      },
    });
  }
  const bad = qa.criteria.filter((c) => c.result === "FAIL" && !c.id.startsWith("R-")).map((c) => c.id);
  if (outOfRounds(job))
    return moveOn(repo, job, "needs-human", `${job.id}  QA FAIL ${bad.join(", ")}, out of rounds → needs-human`, {
      reason: `QA failed ${bad.join(", ")} after ${job.roundLimit} rounds`,
    });
  return moveOn(repo, job, "build", `${job.id}  QA FAIL ${bad.join(", ")} → build (round ${job.round + 1})`);
}

/** The review: the branch unmoved, BLOCKING back to Build, PASS to the merge or the hold. */
async function finishReview(repo: string, cfg: Config, job: Job): Promise<Finished | { refused: string }> {
  const dir = jobDirOf(repo, job.id);
  const head = await revParse(repo, job.branch);
  if (job.running?.head && head !== job.running.head)
    return refuseLane(repo, job, `${job.branch} moved during review (${job.running.head.slice(0, 7)} → ${head?.slice(0, 7)}): a reviewer never commits`);
  const rv = readReview(dir, job.round);
  if ("refused" in rv) return refuseLane(repo, job, `review: ${rv.refused}`);
  if (rv.verdict === "BLOCKING") {
    const ids = rv.findings.filter((f) => f.blocks).map((f) => f.id);
    if (outOfRounds(job))
      return moveOn(repo, job, "needs-human", `${job.id}  review BLOCKING ${ids.join(", ")}, out of rounds → needs-human`, {
        reason: `the review still blocks (${ids.join(", ")}) after ${job.roundLimit} rounds`,
      });
    return moveOn(repo, job, "build", `${job.id}  review BLOCKING ${ids.join(", ")} → build (round ${job.round + 1})`);
  }
  // The branch went and no head was recorded at the start: nothing to merge.
  if (!head) return refuseLane(repo, job, `${job.branch} is gone: nothing to merge`);
  // ADR 0022: the notes that didn't block go to the outer loop's inbox (Kitchen findings).
  await addFindings(repo, reviewFindings(job.id, job.round, rv.findings));
  // ADR 0018: a catch-up's review reads only what changed since this head.
  await updateJob(repo, job.id, (j) => ({ ...j, reviewed: { head, round: j.round } }));
  return mergeOrHold(repo, cfg, job, head);
}

/** What a QA PASS checked: the criteria, and the earlier review findings (ADR 0044) when there are any. Pure. */
function passCount(qa: QaVerdict): string {
  const c = qa.criteria.filter((r) => /^C\d+$/.test(r.id)).length;
  const rv = qa.criteria.filter((r) => r.id.startsWith("RV")).length;
  return `${c} criteria${rv ? `, ${rv} review finding${rv === 1 ? "" : "s"}` : ""}`;
}

/** ADR 0029 §2: the criteria QA couldn't test, and why for each ("C2: the seed has no members; C4: …"). */
function notRunOf(qa: QaVerdict): { ids: string[]; why: string } {
  const rows = qa.criteria.filter((r) => r.result === "NOT_RUN");
  const whys = [...new Set(rows.map((r) => r.why ?? ""))];
  return { ids: rows.map((r) => r.id), why: qa.blocked ?? (whys.length === 1 ? whys[0] : rows.map((r) => `${r.id}: ${r.why}`).join("; ")) };
}

/**
 * ADR 0029 §2, ADR 0036: QA's round is INCOMPLETE: rows NOT_RUN (the seed, a service down, the app won't start: not
 * the change), none FAILED. The first time, all of QA runs again in a new round on fresh seed data (the lane's first
 * `kitchen qa up` resets the app), with no Build round counted; still not run then, a person fixes the environment
 * and resumes QA. A check (ADR 0028) runs again the same way, on its own checkout, and its round limit applies.
 */
async function qaIncomplete(repo: string, job: Job, qa: QaVerdict): Promise<Finished> {
  const check = isCheck(job);
  const { ids, why } = notRunOf(qa);
  // No criteria to name (an exploring check, BLOCKED): QA couldn't run at all.
  const what = ids.length ? `test ${ids.join(", ")}` : "run";
  if (check) await dropCheckCheckout(repo, job.id);
  if (job.qaRetry || (check && outOfRounds(job)))
    return moveOn(repo, job, "needs-human", `${job.id}  QA still couldn't ${what} (${why}) → needs-human`, { reason: `QA couldn't ${what}: ${why}` });
  const from = job.round;
  // The app is down (finish stopped it); the next lane's first `kitchen qa up` starts it on fresh seed data. Kitchen
  // starts nothing here: `job finish` returns at once.
  return moveOn(
    repo,
    job,
    "qa",
    `${job.id}  QA couldn't ${what} (${why}) → qa again on everything, on fresh seed data (round ${from + 1}${check ? "" : ", no Build round"})`,
    {
      patch: (j) => {
        j.qaRetry = { from, ids, reset: true };
      },
    },
  );
}

/**
 * ADR 0028 §3-§6: a check's QA finished. INCOMPLETE (ADR 0029 §2: rows QA couldn't test) runs QA again on them in a
 * new round, then goes to a person. Otherwise it is done: all pass, or each finding proposed in the Inbox
 * (Kitchen findings, linked to this job); recipes QA kept go to the verify map, and a map that can't be written never
 * fails the check. Never Build, Review or a merge.
 */
async function finishCheck(repo: string, cfg: Config, job: Job): Promise<Finished> {
  const dir = jobDirOf(repo, job.id);
  await stopApp(repo, job.id);
  const criteria = criteriaOf(dir);
  const qa = readQa(dir, job.round, criteria, { check: true, strict: true });
  if ("refused" in qa) return refuseLane(repo, job, `QA: ${qa.refused}`);
  if (qa.verdict === "INCOMPLETE") return qaIncomplete(repo, job, qa);
  return closeCheck(repo, cfg, job, qa);
}
