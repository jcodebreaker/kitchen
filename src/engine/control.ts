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
// - ADR 0046, Sous-chef's verbs (its session sets KITCHEN_SOUS_CHEF, and each leaves a note on the job): note, restart
//   (a quiet or crashed lane), overrule and hand-back (both only with the person's own words, --person).
import fs from "node:fs";
import path from "node:path";
import { endGroup } from "../agents/session.ts";
import { loadConfig } from "../config.ts";
import { appendLedger, readLedger } from "../ledger/append.ts";
import { unconfirmed, withFileLock } from "../lock.ts";
import { PromptSource } from "../sources/prompt.ts";
import { recordAnswers } from "./clarify.ts";
import { readIntake } from "./lanes.ts";
import {
  BY_YOU,
  BY_YOU_STOPPED,
  isActive,
  isCheck,
  type Job,
  type JobFrom,
  MoveRefused,
  move,
  pausedByYou,
  promotable,
  QA_BLOCKED,
  STAGES,
  type Stage,
} from "./machine.ts";
import { addMessage, checkText, deliveryOf, type Message, type MessageKind, readMessages, SOUS_CHEF } from "./messages.ts";
import { addNote, type Note, readNotes } from "./notes.ts";
import { numOf } from "./refine.ts";
import { realGh, refuseTarget } from "./staging.ts";
import { createJob, findJob, intakeCheckoutOf, jobDirOf, shortTitle, streamsOf, updateJob, worktreeOf, writeAtomic } from "./store.ts";

export type Out = (line: string) => void;

/**
 * The one way a job moves: under the job lock, through the stage table (machine.ts), logged in the ledger.
 * `check` sees the job as it is on disk and may refuse (a string) before the move is made.
 */
export async function moveJob(
  repo: string,
  id: string,
  to: Stage,
  o: {
    reason?: string;
    who: "orchestrator" | "person" | "sous-chef";
    check?: (j: Job) => string | null;
    patch?: (j: Job) => void;
    catchUp?: boolean;
    mergedOnGitHub?: boolean;
  } = {
    who: "orchestrator",
  },
): Promise<Job> {
  let from: Stage = "intake";
  let round = 1;
  const j = await updateJob(repo, id, (disk) => {
    const why = o.check?.(disk);
    if (why) throw new MoveRefused(why);
    from = disk.stage;
    round = disk.round;
    const n = move(disk, to, { reason: o.reason, catchUp: o.catchUp, mergedOnGitHub: o.mergedOnGitHub });
    o.patch?.(n);
    return n;
  });
  appendLedger(repo, {
    job: id,
    stage: from,
    round,
    event: "move",
    key: `${id}/m${j.moves}`,
    result: to,
    detail: { who: o.who, ...(o.reason ? { reason: o.reason } : {}), ...(o.catchUp ? { catchUp: true } : {}) },
  });
  // ADR 0029 §5: every way out of a lane stops the job's app (done, rejected, needs-human, paused or stopped).
  if (LEFT_LANES.includes(to)) await (await import("../qa/app.ts")).appDown(repo, id).catch(() => {});
  // ADR 0047: a job a stopped work stream sent to a person is back in Build: that stream builds again.
  if ((from as Stage) === "needs-human" && to === "build" && j.streams?.phase === "build")
    for (const k of streamsOf(repo, id).filter((x) => x.stage === "needs-human")) await moveJob(repo, k.id, "build", { who: o.who });
  // ADR 0046 §6: the person hears of a job that waits on them from Kitchen itself, Sous-chef running or not: one
  // that needs them, or one held at Ready for them (tellPerson says nothing of a Ready job that isn't held).
  // A work stream (ADR 0047) is its parent's: the parent is what waits on the person.
  if ((to === "needs-human" || to === "needs-info" || to === "ready") && !j.stream) (await import("../sous-chef/notify.ts")).tellPerson(repo, j);
  return j;
}
const LEFT_LANES: readonly Stage[] = ["done", "rejected", "needs-human", "paused"];

export async function ticket(repo: string, text: string, out: Out, o: { into?: string; check?: boolean; schedule?: string } = {}): Promise<number> {
  let job: Job;
  try {
    job = await fileTicket(repo, text, { target: o.into, check: o.check, schedule: o.schedule });
  } catch (e) {
    if (!(e instanceof TargetRefused)) throw e;
    out(`kitchen ticket: ${e.message}. Nothing filed.`);
    return 1;
  }
  out(`${o.check ? "check" : "ticket"} ${job.id}  "${job.title}"${job.target ? `  ${o.check ? "on" : "into"} ${job.target}` : ""}  → intake`);
  return 0;
}

/** A ticket's target (`--into`) that doesn't exist or that Kitchen never merges into (ADR 0026 §3). */
export class TargetRefused extends Error {}

/**
 * A new job from a person's ticket text: what `kitchen ticket` does, Kitchen for an intake's later slices, and
 * `kitchen inbox run` for a proposal the person chose (ADR 0022: its title and where it came from). `target`: the
 * branch it merges into (ADR 0026), checked here; staging's own name is the default and isn't stored.
 */
export async function fileTicket(
  repo: string,
  text: string,
  o: { title?: string; from?: JobFrom; target?: string; check?: boolean; schedule?: string; refiledFrom?: string } = {},
): Promise<Job> {
  const cfg = loadConfig(repo);
  const target = o.target?.trim() && o.target.trim() !== cfg.staging.branch ? o.target.trim() : undefined;
  if (target) {
    const why = await refuseTarget(repo, cfg, target);
    if (why) throw new TargetRefused(why);
  }
  const t = PromptSource.ticket(text);
  const title = (o.title && shortTitle(o.title)) || t.title;
  const job = await createJob(repo, {
    title,
    ticket: t.ref,
    body: t.body,
    roundLimit: cfg.round_limit,
    from: o.from,
    target,
    check: o.check,
    schedule: o.schedule,
    refiledFrom: o.refiledFrom,
  });
  appendLedger(repo, { job: job.id, stage: "intake", round: 1, event: "ticket", key: `${job.id}/ticket` });
  return job;
}

/**
 * ADR 0020: the later slices of a ticket split with its author (intake's `## Later slices`), filed when the job goes
 * to Build: each as its own ticket, in order, each after the one before it (the first after this job). Each is
 * recorded on the job as it is filed, so a re-run files only what isn't yet. Returns the line's tail:
 * "; filed 007, 008", "; already filed 007, 008", or "".
 */
export async function fileSlices(repo: string, job: Job, texts: string[]): Promise<string> {
  const before = findJob(repo, job.id).slices ?? [];
  let done = before;
  for (const text of texts.slice(done.length)) {
    const after = done.at(-1)?.id ?? job.id;
    // A slice goes where its job goes (ADR 0026).
    const t = await fileTicket(repo, `${text.replace(/[\s.]+$/, "")}. Comes after job ${numOf(after)}.`, { target: job.target });
    const filed = { text, id: t.id };
    done = (await updateJob(repo, job.id, (j) => ({ ...j, slices: [...(j.slices ?? []), filed] }))).slices ?? [];
  }
  const nums = (xs: { id: string }[]) => xs.map((x) => numOf(x.id)).join(", ");
  return (
    (done.length > before.length ? `; filed ${nums(done.slice(before.length))}` : "") + (before.length && texts.length ? `; already filed ${nums(before)}` : "")
  );
}

type Control = { pause?: string };
const controlFile = (jobDir: string) => path.join(jobDir, "control.json");
export function readControl(jobDir: string): Control {
  try {
    return JSON.parse(fs.readFileSync(controlFile(jobDir), "utf8")) as Control;
  } catch {
    return {};
  }
}
const writeControl = (jobDir: string, c: Control | null) =>
  withFileLock(path.join(jobDir, "control.lock"), async () => {
    if (c) writeAtomic(controlFile(jobDir), JSON.stringify(c));
    else fs.rmSync(controlFile(jobDir), { force: true });
  });
export const clearControl = (repo: string, id: string) => writeControl(jobDirOf(repo, id), null);

/** A job's state in a person's words, for a refusal. */
function stateWords(j: Job): string {
  if (pausedByYou(j)) return j.pausedReason === BY_YOU_STOPPED ? "stopped by you" : "paused by you";
  return j.stage;
}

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

/**
 * ADR 0030: the lane session `kitchen run` started for this job ends now. Called after the lane is closed, so the
 * run's finish finds no lane open and drops the result.
 */
async function endLane(job: Job, out: Out) {
  const s = job.running?.session;
  if (s && !s.ended && (await endGroup(s)) === "unconfirmed") out(`${job.id}  ${unconfirmed(s.pid, `its ${job.running?.lane} agent`)}`);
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
  const who = bySousChef() ? "sous-chef" : "you";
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
  const say = async (kind: MessageKind) => (t ? addMessage(dir, { kind, text: t.text, stage: job.stage, who: bySousChef() ? "sous-chef" : "you" }) : null);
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
    await (await import("../qa/app.ts")).appDown(repo, job.id).catch(() => {});
  }
  const key = job.running?.key;
  const archive = (j: Job) => {
    const r = key ? j.agentRuns.find((x) => x.key === key) : undefined;
    if (r && !r.end) Object.assign(r, { end: now, ok: false, line: "removed by you" });
    j.running = null;
    j.archived = { at: now, by: "person" };
  };
  // ADR 0047: a work stream is done without being merged: its worktree goes like any unmerged job's.
  const merged = job.stage === "done" && !job.stream;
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
    const { git } = await import("./git.ts");
    for (const wt of [job.worktree || worktreeOf(repo, job.id), job.drive?.wt, intakeCheckoutOf(repo, job.id)].filter((x): x is string => !!x && x !== repo)) {
      if (!fs.existsSync(wt)) continue;
      await git(repo, ["worktree", "remove", "--force", wt], { allowFail: true });
      fs.rmSync(wt, { recursive: true, force: true });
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

/** ADR 0046: restarts of one lane in one round before the job goes to the person. */
export const RESTART_LIMIT = 2;

/** ADR 0046: Sous-chef's session runs Kitchen's verbs with KITCHEN_SOUS_CHEF set: what they do is Sous-chef's. */
export const bySousChef = () => process.env.KITCHEN_SOUS_CHEF === "1";
/** Who a verb's move is recorded as: the person, or Sous-chef when its session runs it (approve, feedback, …). */
const actor = (): "person" | "sous-chef" => (bySousChef() ? "sous-chef" : "person");

/** ADR 0047: the job a note or a person's call is about: a work stream's is its parent's. */
const jobOf = (repo: string, ref: string): Job => {
  const j = findJob(repo, ref);
  return j.stream ? findJob(repo, j.stream.parent) : j;
};

/** ADR 0046: a note of Sous-chef's on the job (each of its actions leaves one; a work stream's lands on its job). */
async function sousNote(repo: string, id: string, what: string, ask = false): Promise<Note> {
  return addNote(jobDirOf(repo, jobOf(repo, id).id), { who: "sous-chef", what, ask });
}

/**
 * `kitchen note <id> "<text>" [--ask]`: a note on the job, Sous-chef's when its session writes it (else the person's).
 * `--ask`: Sous-chef's question for the person: the job shows in Needs you with it, and the person is notified.
 */
export async function note(repo: string, ref: string, text: string, out: Out, o: { ask?: boolean } = {}): Promise<number> {
  const job = jobOf(repo, ref);
  const who = bySousChef() ? "sous-chef" : "you";
  if (o.ask && who !== "sous-chef") {
    out(`${job.id}  not noted: --ask is Sous-chef's question for you (its session asks with it)`);
    return 1;
  }
  let n: Note;
  try {
    n = await addNote(jobDirOf(repo, job.id), { who, what: text, ask: o.ask });
  } catch (e) {
    out(`${job.id}  not noted: ${(e as Error).message}`);
    return 1;
  }
  if (o.ask) (await import("../sous-chef/notify.ts")).tellPerson(repo, findJob(repo, job.id));
  out(`${job.id}  ${o.ask ? "asked the person" : "note"} ${n.id}: ${n.what.split("\n")[0].slice(0, 120)}`);
  return 0;
}

/**
 * `kitchen job restart <id>` (ADR 0046 §3): a lane that went quiet (its process lives, no new step for 10 minutes) or
 * crashed (its process is gone with no result), or one opened by hand and left: its lane is closed without a try spent
 * and its session ended; the next wave starts it again from its checkout (a builder's commits and files stay). A lane
 * still working, or one whose agent finished and waits for its finish, is refused.
 */
export async function restart(repo: string, ref: string, out: Out, o: { note?: string; now?: number } = {}): Promise<number> {
  const job = findJob(repo, ref);
  const { laneHealth } = await import("../sous-chef/events.ts");
  const h = laneHealth(repo, job, o.now ?? Date.now());
  if (!h) {
    out(`${job.id}  has no lane open (${stateWords(job)})${isActive(job.stage) ? ": kitchen run --wake starts the queue" : ""}`);
    return 1;
  }
  const min = Math.round(h.quietMs / 60_000);
  if (h.state === "working" || h.state === "pending" || h.state === "ended" || h.state === "stopped") {
    out(
      `${job.id}  not restarted: the ${h.lane} agent ${
        h.state === "working"
          ? `is working (its last step ${min} min ago)`
          : h.state === "pending"
            ? "is starting"
            : h.state === "stopped"
              ? "was stopped by the person (kitchen run --stop): it starts again when they run kitchen run"
              : "finished; kitchen run finishes its lane (kitchen run --wake when none runs)"
      }`,
    );
    return 1;
  }
  // ADR 0046: Sous-chef restarts a lane at most RESTART_LIMIT times in a round, counted since the person last answered
  // the job (it left needs-human); then the person decides. The person's own restarts are never capped.
  const ledger = readLedger(repo).filter((l) => l.job === job.id);
  const answered = ledger.filter((l) => l.event === "move" && l.stage === "needs-human").at(-1)?.t ?? "";
  const before = ledger.filter(
    (l) => l.event === "restart" && l.round === job.round && l.t > answered && (l.detail as { lane?: string } | undefined)?.lane === h.lane,
  ).length;
  if (bySousChef() && before >= RESTART_LIMIT) {
    const reason = `the ${h.lane} agent got stuck again after ${before} restarts in round ${job.round}: look at what it does (its activity), then answer`;
    await moveJob(repo, job.id, "needs-human", { who: actor(), reason });
    // ADR 0047: a stuck work stream stops its job: the job waits for the person (its other streams keep building).
    const parent = job.stream ? findJob(repo, job.stream.parent) : null;
    if (parent?.stage === "build" && !parent.running)
      await moveJob(repo, parent.id, "needs-human", { who: actor(), reason: `work stream s${job.stream?.n} "${job.stream?.name}": ${reason}` });
    await (await import("../qa/app.ts")).appDown(repo, job.id).catch(() => {});
    await endLane(job, out);
    if (bySousChef())
      await sousNote(repo, job.id, `The ${h.lane} agent got stuck again after ${before} restarts in this round. I stopped it and handed the job to you.`);
    out(`${job.id}  not restarted: ${before} restarts in round ${job.round} already → needs-human (${reason})`);
    return 1;
  }
  const why =
    h.state === "quiet" ? `no new step for ${min} min` : h.state === "crashed" ? "its process ended without a result" : "no session of Kitchen's works it";
  const now = new Date().toISOString();
  let closed = false;
  await updateJob(repo, job.id, (j) => {
    if (j.running?.key !== h.key) return undefined;
    const r = j.agentRuns.find((x) => x.key === h.key);
    if (r && !r.end) Object.assign(r, { end: now, ok: false, line: `restarted: ${why}` });
    j.running = null;
    closed = true;
    return j;
  });
  if (!closed) {
    out(`${job.id}  not restarted: its lane changed meanwhile`);
    return 1;
  }
  // The lane's app (QA, the merge check) and its session go; `kitchen run` drops what that session says.
  await (await import("../qa/app.ts")).appDown(repo, job.id).catch(() => {});
  await endLane(job, out);
  appendLedger(repo, {
    job: job.id,
    stage: job.stage,
    round: job.round,
    event: "restart",
    key: `${job.id}/restart/${now}`,
    detail: { lane: h.lane, why, who: bySousChef() ? "sous-chef" : "you" },
  });
  if (bySousChef())
    await sousNote(
      repo,
      job.id,
      o.note ??
        `The ${h.lane} agent made ${h.state === "quiet" ? `no new step for ${min} minutes` : "no result before its process ended"}. I restarted it; it picks up from its checkout.`,
    );
  out(`${job.id}  ${h.lane} agent restarted (${why}): the next wave starts it again from its checkout`);
  return 0;
}

/**
 * ADR 0046: from Sous-chef's session, `--person` must be the person's own words: something they typed in its terminal
 * (the host logs each line) or wrote on the job's thread (the dashboard). A person running the verb themselves is heard.
 */
async function heard(repo: string, id: string, words: string): Promise<boolean> {
  if (!bySousChef()) return true;
  const { readSaid } = await import("../sous-chef/status.ts");
  const dir = jobDirOf(repo, id);
  const since = [...readNotes(dir)].reverse().find((n) => n.ask && n.who === "sous-chef")?.at ?? "";
  const said = readSaid().filter((x) => x.at >= since);
  const wrote = readMessages(dir).filter((m) => m.who !== "sous-chef" && m.at >= since);
  return heardIn(words, said, wrote);
}

/** Pure: a text as words, lower case, without punctuation, quotes, dashes or ellipses. */
export const wordsOf = (t: string): string[] =>
  t
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
/** Answers too short to stand for a person's call on their own, unless they were the answer to the question. */
const BARE = /^(y|yes|yeah|yep|ok|okay|sure|no|n|\d+)$/;

/**
 * Pure, ADR 0046: `words` are the person's: their word sequence appears in what they typed in Sous-chef's terminal
 * since the question (`said`, consecutive lines read as one text) or in one of their messages on the job since then.
 * A bare "yes" or a digit counts only when it was their whole first answer after the question.
 */
export function heardIn(words: string, said: { at: string; text: string }[], wrote: { at: string; text: string }[]): boolean {
  const w = wordsOf(words);
  if (!w.length) return false;
  const has = (hay: string[]) => hay.some((_, i) => w.every((x, k) => hay[i + k] === x));
  if (w.length === 1 && BARE.test(w[0])) {
    const first = [...said, ...wrote].sort((a, b) => a.at.localeCompare(b.at))[0];
    return !!first && wordsOf(first.text).join(" ") === w[0];
  }
  return has(said.flatMap((x) => wordsOf(x.text))) || wrote.some((m) => has(wordsOf(m.text)));
}
/** The review findings a job's reviews blocked on so far, by their RV id (ADR 0044), the one in the last review too. */
async function blockedFindings(repo: string, job: Job): Promise<string[]> {
  const { reviewChecks } = await import("./lanes.ts");
  return reviewChecks(jobDirOf(repo, job.id), job.round + 1).map((c) => c.id);
}

/**
 * `kitchen job overrule <id> --finding <RV id> --person "<their words>"` (ADR 0046 §4): the person lets through work
 * review blocked on that finding. Refused without the person's words. Recorded on the job (QA stops checking it, and
 * the build, QA and review briefs quote the person's words as a steer). A job waiting for the person after its review
 * blocked, with every finding of that review now overruled, goes on as if the review had passed.
 */
export async function overrule(repo: string, ref: string, finding: string | undefined, person: string | undefined, out: Out): Promise<number> {
  const job = jobOf(repo, ref);
  const words = person?.trim() ?? "";
  if (!words) {
    out(`${job.id}  not overruled: overruling review is the person's call. Ask them, then pass their own words: --person "<what they said>"`);
    return 1;
  }
  if (!(await heard(repo, job.id, words))) {
    out(`${job.id}  not overruled: --person "${words}" is nothing the person said (in Sous-chef's terminal or on the job). Ask them, and quote them`);
    return 1;
  }
  if (!finding?.trim()) {
    out(`${job.id}  not overruled: say which finding, --finding <RV id> (kitchen job show ${numOf(job.id)} --json)`);
    return 1;
  }
  const want = finding.trim().toUpperCase();
  const ids = await blockedFindings(repo, job);
  if (!ids.includes(want)) {
    out(`${job.id}  not overruled: ${want} is none of its open review findings (${ids.join(", ") || "none"})`);
    return 1;
  }
  const at = new Date().toISOString();
  await updateJob(repo, job.id, (j) => ({ ...j, overruled: [...(j.overruled ?? []), { finding: want, person: words, at }] }));
  // The person's words reach build, QA and review (personSaid), and the agent working now if it takes live input.
  const live = job.running?.session?.live && !job.running.session.ended ? job.running.key : undefined;
  await addMessage(jobDirOf(repo, job.id), {
    kind: "steer",
    text: `Review finding ${want} is overruled by the person: "${words}". Don't work on it, don't check for it, don't block on it.`,
    stage: job.stage,
    to: live,
  });
  appendLedger(repo, {
    job: job.id,
    stage: job.stage,
    round: job.round,
    event: "overrule",
    key: `${job.id}/overrule/${want}/${at}`,
    detail: { person: words },
  });
  if (bySousChef()) await sousNote(repo, job.id, `You let ${want} through: "${words}".`);
  // Waiting for the person after the review that blocked: once nothing it blocked on is left, it goes on.
  const left = (await blockedFindings(repo, findJob(repo, job.id))).length;
  if (job.stage === "needs-human" && job.escalatedFrom === "review" && !left) {
    await moveJob(repo, job.id, "review", { who: actor(), reason: "review overruled by the person" });
    const f = await (await import("./jobs.ts")).letThrough(repo, job.id);
    out(`${job.id}  ${want} overruled ("${words}"): ${"refused" in f ? `review runs again (${f.refused})` : f.line.replace(`${job.id}  `, "")}`);
    return 0;
  }
  out(`${job.id}  ${want} overruled ("${words}"): QA no longer checks it and review won't block on it again${left ? ` (still open: ${left})` : ""}`);
  return 0;
}

/**
 * `kitchen job hand-back <id> --person "<their words>"` (ADR 0046 §4): Kitchen gives up on the job and hands it to the
 * person: a lane working on it is stopped, and the job waits in Needs you with their words. Refused without them.
 */
export async function handBack(repo: string, ref: string, person: string | undefined, out: Out): Promise<number> {
  const job = jobOf(repo, ref);
  const words = person?.trim() ?? "";
  if (!words) {
    out(`${job.id}  not handed back: giving up on a job is the person's call. Ask them, then pass their own words: --person "<what they said>"`);
    return 1;
  }
  if (!(await heard(repo, job.id, words))) {
    out(`${job.id}  not handed back: --person "${words}" is nothing the person said (in Sous-chef's terminal or on the job). Ask them, and quote them`);
    return 1;
  }
  if (job.stage === "done" || job.stage === "rejected" || job.stage === "needs-info" || job.stage === "paused") {
    out(`${job.id}  is ${stateWords(job)}: ${job.stage === "done" || job.stage === "rejected" ? "nothing to hand back" : "it waits for the person already"}`);
    return 1;
  }
  if (job.stage !== "needs-human") {
    await clearControl(repo, job.id);
    await moveJob(repo, job.id, "needs-human", { who: actor(), reason: `handed back to you: "${words}"` });
    await endLane(job, out);
  }
  appendLedger(repo, {
    job: job.id,
    stage: job.stage,
    round: job.round,
    event: "hand-back",
    key: `${job.id}/hand-back/${new Date().toISOString()}`,
    detail: { person: words },
  });
  if (bySousChef()) await sousNote(repo, job.id, `Handed ${numOf(job.id)} back to you: "${words}".`);
  out(`${job.id}  handed back to the person${job.running ? ` (the ${job.running.lane} agent was stopped)` : ""}: it waits in Needs you`);
  return 0;
}

/**
 * ADR 0046 §6: the person's answer to Sous-chef from the dashboard (its question on the job, or a ticket it refines with
 * them): on the job's thread, `to: "sous-chef"`; Sous-chef's host hands it over as an event. No lane reads it.
 */
export async function tellSousChef(repo: string, ref: string, text: string, out: Out): Promise<number> {
  const job = findJob(repo, ref);
  const t = checkText(text);
  if ("refused" in t) {
    out(`${job.id}  not sent: ${t.refused}`);
    return 1;
  }
  const m = await addMessage(jobDirOf(repo, job.id), { kind: "answer", text: t.text, stage: job.stage, to: SOUS_CHEF });
  const { sousChefStatus } = await import("../sous-chef/status.ts");
  out(`${job.id}  ${m.id} sent to Sous-chef: ${sousChefStatus().responding ? "it reads it now" : "it reads it when it starts (kitchen sous-chef)"}`);
  return 0;
}
