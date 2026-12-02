// The person's verbs (ADR 0009, ADR 0016): ticket, steer, pause, stop, resume, feedback, reject. One function each,
// shared by the CLI and the dashboard; the orchestrator never calls them.
//
// - steer: a message on the job's thread. The orchestrator hands it to the next lane agent (`kitchen job start`
//   quotes unread messages into the brief and marks them read by that lane).
// - pause: a job between lanes parks now; one whose lane agent works parks when that lane finishes.
// - stop: parks the job now. A lane agent still working finds its `kitchen job finish` refused, so its result is dropped.
// - resume: back to the stage it paused in.
// - feedback: answers a job that needs you, or sends a ready or done job back to Build with your words.
// - approve: a job intake.confirm holds after intake (ADR 0020 §3) goes to Build on intake's criteria.
// - remove: off the dashboard, any stage: a working lane is stopped (its agent's next tool call is refused by the
//   guard hook, its result dropped), an unfinished job is rejected, its worktree removed; a merged job is only hidden.
//   The folder and the branch stay: restore shows it again. Intake's checkout of the base goes too (ADR 0025 §1).
// - ADR 0046, Sous-chef's verbs: sous.ts, re-exported here.
//
// A job moves only through moveJob (move.ts); new jobs come from tickets.ts. Both are re-exported here too.
import fs from "node:fs";
import { loadConfig } from "../config.ts";
import { appendLedger } from "../ledger/append.ts";
import { PromptSource } from "../sources/prompt.ts";
import { recordAnswers } from "./clarify.ts";
import { git } from "./git.ts";
import { readIntake } from "./intake.ts";
import { BY_YOU, BY_YOU_STOPPED, isActive, isCheck, type Job, pausedByYou, promotable, QA_BLOCKED, STAGES, type Stage } from "./machine.ts";
import { addMessage, checkText, deliveryOf, type Message, type MessageKind } from "./messages.ts";
import { moveJob, stopJobApp } from "./move.ts";
import { dropTrial, realGh } from "./staging.ts";
import { findJob, intakeCheckoutOf, jobDirOf, numOf, streamsOf, updateJob, worktreeOf } from "./store.ts";
import { fileSlices } from "./tickets.ts";
import { actor, clearControl, endLane, type Out, readControl, sousNote, speaker, stateWords, writeControl } from "./verbs.ts";

export { moveJob } from "./move.ts";
export { handBack, heardIn, note, overrule, RESTART_LIMIT, restart, tellSousChef, wordsOf } from "./sous.ts";
export { fileSlices, fileTicket, TargetRefused, ticket } from "./tickets.ts";
export { bySousChef, clearControl, type Out, readControl } from "./verbs.ts";

/**
 * ADR 0047: a job's work streams follow it when the person pauses, stops, resumes, removes or rejects it: the same verb
 * on each stream `which` picks, its lines kept quiet. How many it reached, for the job's line.
 */
async function forStreams(
  repo: string,
  id: string,
  which: (k: Job) => boolean,
  verb: (repo: string, ref: string, out: Out) => Promise<number>,
): Promise<string> {
  let n = 0;
  for (const k of streamsOf(repo, id).filter(which)) if ((await verb(repo, k.id, () => {}).catch(() => 1)) === 0) n++;
  return n ? ` (and ${n === 1 ? "its work stream" : `its ${n} work streams`})` : "";
}

/**
 * ADR 0047: a work stream is rejected or removed only with its job: alone, its job would wait for it forever (or go to
 * you again each time you answer). The person acts on the job.
 */
function actOnJob(job: Job, verb: "reject" | "remove", out: Out): number {
  out(`${job.id}  is a work stream of ${job.stream?.parent}: act on its job: kitchen ${verb} ${numOf(job.stream?.parent ?? "")}`);
  return 1;
}

export async function pause(repo: string, ref: string, out: Out): Promise<number> {
  const job = findJob(repo, ref);
  if (!isActive(job.stage)) {
    out(job.stage === "paused" ? `${job.id}  is already ${stateWords(job)}; kitchen resume wakes it` : `${job.id}  is ${job.stage}: nothing running to pause`);
    return 1;
  }
  const also = await forStreams(repo, job.id, (k) => isActive(k.stage), pause);
  if (job.running) {
    await writeControl(jobDirOf(repo, job.id), { pause: new Date().toISOString() });
    out(`${job.id}  pausing after the current step (${job.stage})${also}`);
    return 0;
  }
  await moveJob(repo, job.id, "paused", { reason: BY_YOU, who: actor() });
  out(`${job.id}  paused${also}`);
  return 0;
}

export async function stop(repo: string, ref: string, out: Out): Promise<number> {
  const job = findJob(repo, ref);
  if (!isActive(job.stage)) {
    out(job.stage === "paused" ? `${job.id}  is already ${stateWords(job)}; kitchen resume wakes it` : `${job.id}  is ${job.stage}: nothing running to stop`);
    return 1;
  }
  await clearControl(repo, job.id);
  const was = job.running?.lane;
  await moveJob(repo, job.id, "paused", { reason: BY_YOU_STOPPED, who: actor() });
  await endLane(job, out);
  const also = await forStreams(repo, job.id, (k) => isActive(k.stage), stop);
  out(`${job.id}  stopped${was ? ` (the ${was} agent's result will be dropped)` : ""}${also}`);
  return 0;
}

export async function resume(repo: string, ref: string, out: Out): Promise<number> {
  const job = findJob(repo, ref);
  // ADR 0029 §2: QA couldn't test it twice; the person fixed the environment, so QA runs again.
  if (job.stage === "needs-human" && job.escalatedFrom === "qa" && QA_BLOCKED.test(job.pausedReason ?? "")) {
    await moveJob(repo, job.id, "qa", { who: actor() });
    out(`${job.id}  resumed → qa`);
    return 0;
  }
  // ADR 0047: its work streams the person paused or stopped with it wake with it.
  const streamsToo = () => forStreams(repo, job.id, (k) => pausedByYou(k) || !!readControl(jobDirOf(repo, k.id)).pause, resume);
  if (job.stage !== "paused") {
    if (readControl(jobDirOf(repo, job.id)).pause) {
      await clearControl(repo, job.id);
      out(`${job.id}  pause cancelled${await streamsToo()}`);
      return 0;
    }
    out(
      `${job.id}  is ${job.stage}: ${job.stage === "needs-info" || job.stage === "needs-human" ? `it needs your answer: kitchen feedback ${job.id} "…"` : "nothing to resume"}`,
    );
    return 1;
  }
  const to = job.pausedFrom ?? "intake";
  await moveJob(repo, job.id, to, { who: actor() });
  out(`${job.id}  resumed → ${to}${await streamsToo()}`);
  return 0;
}

/**
 * `kitchen steer <id> "<text>" [--to <session>]`: a message the next lane agent reads. ADR 0045: `to`, one of the
 * job's lane sessions (its key, or the open lane's name): a running Claude lane reads it after its current step; one
 * that ended (or a Codex lane) leaves it to the next agent, as without `to`.
 */
export async function steer(
  repo: string,
  ref: string,
  text: string,
  out: Out,
  o: { to?: string; note?: string } = {},
): Promise<{ code: number; message?: Message }> {
  const job = findJob(repo, ref);
  const to = o.to === undefined ? undefined : o.to === job.running?.lane ? job.running.key : o.to;
  if (to !== undefined && !job.agentRuns.some((r) => r.key === to)) {
    out(`${job.id}  not sent: ${o.to} is none of its agents (${job.running ? `the ${job.running.lane} agent works now` : "none works now"})`);
    return { code: 1 };
  }
  const t = checkText(text);
  if ("refused" in t) {
    out(`${job.id}  not sent: ${t.refused}`);
    return { code: 1 };
  }
  if (job.stage === "needs-info" || job.stage === "needs-human") {
    out(`${job.id}  needs you: answer with kitchen feedback ${job.id} "…"`);
    return { code: 1 };
  }
  if (!isActive(job.stage) && job.stage !== "paused") {
    out(`${job.id}  is ${job.stage}: ${job.stage === "done" || job.stage === "ready" ? `follow up with kitchen feedback ${job.id} "…"` : "nothing to steer"}`);
    return { code: 1 };
  }
  // ADR 0046: Sous-chef's directions are its own (who), and leave a note on the job.
  const who = speaker();
  const message = await addMessage(jobDirOf(repo, job.id), { kind: "steer", text: t.text, stage: job.stage, to, who });
  appendLedger(repo, { job: job.id, stage: job.stage, round: job.round, event: "steer", key: `${job.id}/steer/${message.id}`, detail: { who } });
  if (who === "sous-chef")
    await sousNote(repo, job.id, o.note ?? `Told the ${job.running && to === job.running.key ? `${job.running.lane} agent` : "next agent"}: "${t.text}"`);
  out(
    `${job.id}  ${message.id} sent: ${
      job.stage === "paused"
        ? "it is read when you resume"
        : job.running && deliveryOf(message, findJob(repo, job.id).running) === "live"
          ? `the ${job.running.lane} agent reads it after its current step`
          : job.running
            ? `the next agent reads it (the ${job.running.lane} agent works now)`
            : "the next agent reads it"
    }`,
  );
  return { code: 0, message };
}

const STAGE_LIST = STAGES as readonly string[];

/**
 * `kitchen feedback <id> ["<text>"] [--to <stage>]`: answer a job that needs you (needs-info → intake; needs-human →
 * the stage it stopped in, or `--to`), or send a ready or done job back to Build with your words.
 */
export async function feedback(repo: string, ref: string, text: string, out: Out, o: { to?: string } = {}): Promise<number> {
  const job = findJob(repo, ref);
  const dir = jobDirOf(repo, job.id);
  const t = text.trim() ? checkText(text) : null;
  if (t && "refused" in t) {
    out(`${job.id}  not sent: ${t.refused}`);
    return 1;
  }
  // ADR 0046: filed from Sous-chef's session, it is Sous-chef's (the person's words it carries are in the text).
  const say = async (kind: MessageKind) => (t ? addMessage(dir, { kind, text: t.text, stage: job.stage, who: speaker() }) : null);
  if (job.stage === "needs-info") {
    if (!t) {
      out(`${job.id}  needs an answer: kitchen feedback ${job.id} "<your answer>"`);
      return 1;
    }
    new PromptSource(repo).reply(job, t.text);
    recordAnswers(dir, [t.text]);
    await say("answer");
    // ADR 0020: a refinement is recorded with its reason, so intake doesn't send the job back for the same one.
    const w = job.waits;
    await moveJob(repo, job.id, "intake", {
      who: actor(),
      patch: (j) => {
        if (w?.for === "refine") j.refined = [...(j.refined ?? []), { reason: w.reason, at: new Date().toISOString() }];
      },
    });
    out(`${job.id}  ${w?.for === "refine" ? "refined" : w?.for === "confirm" ? "changes sent" : "answered"} → intake`);
    return 0;
  }
  if (job.stage === "needs-human") {
    const to = (o.to ?? job.escalatedFrom ?? "build") as Stage;
    // ADR 0047: its work streams aren't joined yet: anywhere past Build would skip the join.
    if (job.streams?.phase === "build" && to !== "build") {
      out(`${job.id}  its work streams aren't joined yet: it goes back to build (leave --to out)`);
      return 1;
    }
    if (!STAGE_LIST.includes(to) || !["intake", "build", "qa", "review", "regress"].includes(to)) {
      out(`${job.id}  --to takes intake, build, qa, review or regress`);
      return 1;
    }
    await say("answer");
    await moveJob(repo, job.id, to, { who: actor() });
    out(`${job.id}  → ${to}`);
    return 0;
  }
  if (job.stage === "done" || job.stage === "ready") {
    if (!t) {
      out(`${job.id}  is ${job.stage}: say what to change, kitchen feedback ${job.id} "<what>"`);
      return 1;
    }
    await say("follow-up");
    // ADR 0028: a check is run again (QA on the target's tip as it is now), never built.
    const to = isCheck(job) ? "qa" : "build";
    await moveJob(repo, job.id, to, { who: actor() });
    out(`${job.id}  follow-up → ${to === "qa" ? "qa: the check runs again" : "build"} (round ${job.round + 1})`);
    return 0;
  }
  out(`${job.id}  is ${stateWords(job)}: ${isActive(job.stage) || job.stage === "paused" ? `use kitchen steer ${job.id} "…"` : "nothing to answer"}`);
  return 1;
}

/**
 * ADR 0028 amendment, `kitchen promote <id>`: a job verified and not merged (KEEP: no) takes the rest of the way:
 * Review → merge check → merge into its target (or its PR, with staging.merge: pr). The branch QA verified is what
 * the review reads; a fresh round budget.
 */
export async function promote(repo: string, ref: string, out: Out): Promise<number> {
  const job = findJob(repo, ref);
  if (job.archived) {
    out(`${job.id}  was removed (kitchen restore shows it again)`);
    return 1;
  }
  if (!promotable(job)) {
    out(`${job.id}  is ${job.merged ? "merged already" : stateWords(job)}: promote takes a job verified and not merged (KEEP: no)`);
    return 1;
  }
  await moveJob(repo, job.id, "review", {
    who: actor(),
    reason: "promoted by you",
    check: (j) => (promotable(j) ? null : `${j.id} is no longer verified and waiting`),
    patch: (j) => {
      delete j.keep;
      j.promoted = new Date().toISOString();
    },
  });
  out(`${job.id}  promoted → review (then the merge check and the merge into ${job.target ?? loadConfig(repo).staging.branch})`);
  return 0;
}

/** `kitchen approve <id>`: the person approves intake's criteria for a job intake.confirm holds; it goes to Build. */
export async function approve(repo: string, ref: string, out: Out): Promise<number> {
  const job = findJob(repo, ref);
  const waiting = (j: Job) => j.stage === "needs-info" && j.waits?.for === "confirm";
  if (!waiting(job)) {
    out(
      `${job.id}  isn't waiting for your approval (it is ${job.waits?.for === "refine" ? "waiting to be refined with you: kitchen refine" : stateWords(job)}): approve is for a job held after intake (intake.confirm)`,
    );
    return 1;
  }
  const dir = jobDirOf(repo, job.id);
  const check = isCheck(job);
  await moveJob(repo, job.id, check ? "qa" : "build", {
    who: actor(),
    reason: "approved by you",
    check: (j) => (waiting(j) ? null : `${j.id} is no longer waiting for your approval`),
    patch: (j) => {
      j.approved = new Date().toISOString();
    },
  });
  recordAnswers(dir, ["Approved as written."]);
  // ADR 0020: the split the person just approved, from intake.md as it stands now.
  const i = readIntake(dir);
  const filed = i?.decision === "ACCEPT" && !check ? await fileSlices(repo, job, i.slices) : "";
  out(`${job.id}  approved → ${check ? "qa (a check)" : "build"}${filed}`);
  return 0;
}

/**
 * `kitchen remove <id>`: take a job off the dashboard, whatever its stage. A lane working on it is closed now (its
 * agent is refused from its next tool call; its `job finish` is refused quietly); a job not merged is rejected; its
 * worktree and trial merge go (the branch and the job folder stay). A merged job is only hidden: staging is never
 * touched.
 */
export async function remove(repo: string, ref: string, out: Out, o: { withJob?: boolean } = {}): Promise<number> {
  const job = findJob(repo, ref);
  if (job.stream && !o.withJob) return actOnJob(job, "remove", out);
  if (job.archived) {
    out(`${job.id}  is removed already (kitchen restore ${numOf(job.id)} shows it again)`);
    return 1;
  }
  const now = new Date().toISOString();
  const lane = job.running?.lane;
  await clearControl(repo, job.id);
  if (job.running) {
    // The lane's app (QA, regress) is a process of Kitchen's: stop it now.
    await stopJobApp(repo, job.id);
  }
  const key = job.running?.key;
  const archive = (j: Job) => {
    const r = key ? j.agentRuns.find((x) => x.key === key) : undefined;
    if (r && !r.end) Object.assign(r, { end: now, ok: false, line: "removed by you" });
    j.running = null;
    j.archived = { at: now, by: "person" };
  };
  // Only a job that really merged stays: a work stream (ADR 0047), a check or a job verified and not merged (ADR 0028)
  // is done without being merged, and its worktree goes like any unmerged job's.
  const merged = !!job.merged;
  if (job.stage === "done" || job.stage === "rejected")
    await updateJob(repo, job.id, (j) => {
      archive(j);
      return j;
    });
  else await moveJob(repo, job.id, "rejected", { reason: "removed by you", who: actor(), patch: archive });
  await endLane(job, out);
  appendLedger(repo, { job: job.id, stage: job.stage, round: job.round, event: "remove", key: `${job.id}/remove/${now}`, detail: { who: actor() } });
  let gone = "";
  if (!merged) {
    for (const wt of [job.worktree || worktreeOf(repo, job.id), job.drive?.wt, intakeCheckoutOf(repo, job.id)].filter((x): x is string => !!x && x !== repo)) {
      if (!fs.existsSync(wt)) continue;
      await dropTrial(repo, wt);
      gone = ", its worktree removed";
    }
    await git(repo, ["worktree", "prune"], { allowFail: true });
    if (job.drive) await git(repo, ["update-ref", "-d", `refs/kitchen/drive/${job.id}`], { allowFail: true });
  }
  const closed = merged ? "" : await closePr(repo, job.id, "removed");
  const also = await forStreams(
    repo,
    job.id,
    (k) => !k.archived,
    (r, id, q) => remove(r, id, q, { withJob: true }),
  );
  out(
    `${job.id}  removed${lane ? ` (the ${lane} agent was stopped)` : ""}${merged ? ` from view (it stays merged into ${job.merged?.into ?? "staging"})` : job.stage === "rejected" || job.stage === "done" ? "" : ", rejected"}${gone}${closed}${also}; kitchen restore ${numOf(job.id)} shows it again`,
  );
  return 0;
}

/** `kitchen restore <id>`: a removed job back in view, as it was left (rejected, or merged). Its worktree comes back when a lane needs it. */
export async function restore(repo: string, ref: string, out: Out): Promise<number> {
  const job = findJob(repo, ref);
  if (!job.archived) {
    out(`${job.id}  isn't removed`);
    return 1;
  }
  await updateJob(repo, job.id, (j) => {
    delete j.archived;
    return j;
  });
  appendLedger(repo, { job: job.id, stage: job.stage, round: job.round, event: "restore", key: `${job.id}/restore/${new Date().toISOString()}` });
  const pr = job.pr?.closedBy === "kitchen" ? `; its PR #${job.pr.number} stays closed (reopen it on GitHub to take it up again)` : "";
  const also = await forStreams(repo, job.id, (k) => !!k.archived, restore);
  out(`${job.id}  back in view (${job.stage})${pr}${also}`);
  return 0;
}

export async function reject(repo: string, ref: string, out: Out, o: { withJob?: boolean } = {}): Promise<number> {
  const job = findJob(repo, ref);
  if (job.stream && !o.withJob) return actOnJob(job, "reject", out);
  if (job.stage === "rejected" || job.stage === "done") {
    out(`${job.id}  is ${job.stage}: nothing to reject`);
    return 1;
  }
  await moveJob(repo, job.id, "rejected", { reason: "rejected by you", who: actor() });
  await forStreams(
    repo,
    job.id,
    (k) => k.stage !== "done" && k.stage !== "rejected",
    (r, id, q) => reject(r, id, q, { withJob: true }),
  );
  // A check's checkout (its QA reads it) goes with it.
  if (isCheck(job)) await (await import("./jobs.ts")).dropCheckCheckout(repo, job.id).catch(() => {});
  out(`${job.id}  rejected${await closePr(repo, job.id, "rejected")}`);
  return 0;
}

/**
 * ADR 0026: a job whose PR is still open was rejected or removed by the person: Kitchen closes the PR on GitHub, with
 * a comment saying why. Best effort, once (the job's `filed` keys). Returns the line's tail.
 */
async function closePr(repo: string, id: string, why: "rejected" | "removed"): Promise<string> {
  const job = findJob(repo, id);
  const pr = job.pr;
  if (pr?.state !== "open") return "";
  const key = `pr-close:${pr.number}`;
  if (job.filed.includes(key)) return "";
  const comment = `Kitchen: job ${job.id} was ${why} by the person, so this PR is closed without merging.`;
  const r = await realGh(["pr", "close", String(pr.number), "--comment", comment], repo).catch((e) => ({ code: 1, stdout: "", stderr: (e as Error).message }));
  await updateJob(repo, job.id, (j) => ({
    ...j,
    filed: [...j.filed, key],
    ...(r.code ? {} : { pr: { ...pr, state: "closed" as const, closedBy: "kitchen" as const } }),
  }));
  return r.code ? `; couldn't close PR #${pr.number}: ${r.stderr.trim().split("\n").pop()}` : `; PR #${pr.number} closed on GitHub`;
}
