// `kitchen job start`: open a lane: its checkout, its brief, the agent's prompt and model.
import fs from "node:fs";
import path from "node:path";
import { type Config, type LaneRole, loadConfig, modelFor, targetOf } from "../../config.ts";
import { appendLedger } from "../../ledger/append.ts";
import { liveRun } from "../../run/orchestrator.ts";
import { skillsForLane } from "../../skills/forjob.ts";
import { intakeMapSection, qaMapSection, regressSection } from "../../verify/brief.ts";
import { mapIn, mapOf, seedCheckout, skillIn, skillNameOf } from "../../verify/where.ts";
import { KITCHEN_VERSION } from "../../version.ts";
import { retested } from "../checked.ts";
import { clearControl, moveJob, readControl } from "../control.ts";
import { branchExists, git, revParse } from "../git.ts";
import { changesOf, criteriaOf, qaDir, qaVerdictFile, regressDir } from "../lanes.ts";
import { BY_YOU, isCheck, isLane, type Job, type Lane, streamsBuilding } from "../machine.ts";
import { markRead, operatorNotes, personSaid, readMessages, unreadMessages } from "../messages.ts";
import { afterSection, queueSection } from "../others.ts";
import { type CatchUp, catchUpWithTarget, dropTrial } from "../staging.ts";
import { findJob, jobDirOf, listJobs, roundDir, updateJob, worktreeOf, writeAtomic } from "../store.ts";
import { joinBrief, readJoin, streamPart, streamsIn } from "../streams.ts";
import { brief, criteriaSnapshot } from "./brief.ts";
import { checkCheckout, ensureWorktree, intakeCheckout } from "./checkouts.ts";
import { otherTips, worktreeConfigOf } from "./lane-guards.ts";
import { split, splittable } from "./work-streams.ts";

/** The model each lane runs on (a regress lane is a short QA pass). */
const ROLE_OF: Record<Lane, LaneRole> = { intake: "intake", build: "builder", qa: "qa", review: "reviewer", regress: "qa" };

/** `key`: the lane's run, which `finish --key` names (ADR 0030 §3). */
export type Started = { id: string; lane: Lane; brief: string; cwd: string; model: string; prompt: string; key: string };

/** Why `start` refuses, or null. */
function refuseStart(job: Job, lane: Lane, restart: boolean): string | null {
  if (job.stage !== lane) return `${job.id} is in ${job.stage}, not ${lane}`;
  if (job.running && !restart) return `${job.id}: the ${job.running.lane} agent works since ${job.running.at} (--restart if that session is gone)`;
  if (streamsBuilding(job)) return `${job.id}: its work streams are building (${job.streams?.ids.join(", ")}); Kitchen joins them once all are done`;
  return null;
}

export async function start(
  repo: string,
  id: string,
  lane: string,
  o: { restart?: boolean; by?: "run" } = {},
): Promise<Started | { parked: string } | { refused: string }> {
  if (!isLane(lane)) return { refused: `no lane ${lane} (intake, build, qa, review, regress)` };
  const cfg = loadConfig(repo);
  let job = findJob(repo, id);
  const dir = jobDirOf(repo, job.id);
  if (job.archived) return { refused: `${job.id} was removed by the person` };
  const why = refuseStart(job, lane, !!o.restart);
  if (why) return { refused: why };
  if (readControl(dir).pause) {
    await clearControl(repo, job.id);
    await moveJob(repo, job.id, "paused", { reason: BY_YOU, who: "person" });
    return { parked: `${job.id} paused (you asked for it) before its ${lane} lane` };
  }
  const sk = skillsForLane(repo, cfg, job, lane);
  if (sk.blocker) {
    await moveJob(repo, job.id, "needs-human", { reason: sk.blocker, who: "orchestrator" });
    return { refused: `${job.id} → needs-human: ${sk.blocker}` };
  }
  // ADR 0028 §2: a check is never built.
  if (lane === "build" && isCheck(job)) return { refused: `${job.id} is a check: it never builds (its QA drives ${targetOf(cfg, job)}'s tip)` };
  // ADR 0047: a job intake split, started before a wave split it (`kitchen job start` by hand): split it now.
  if (lane === "build" && splittable(repo, cfg, job, listJobs(repo))) {
    const said = await split(repo, cfg, job);
    job = findJob(repo, job.id);
    if (said && job.streams) return { parked: said };
  }
  const co = await laneCheckout(repo, cfg, job, lane);
  if ("refused" in co) return co;
  const { wt, base, caught, checkRun } = co;
  // ADR 0027: a map kept on this machine is copied into the checkout the lane works in.
  await seedCheckout(repo, cfg, wt);
  const head = lane === "review" ? ((await revParse(repo, job.branch)) ?? undefined) : undefined;
  const tested = lane === "qa" ? await testedNow(repo, cfg, job, base, isCheck(job)) : undefined;
  const unread = unreadMessages(dir);
  const t0 = Date.now();
  const key = `${job.id}/m${job.moves}/${lane}/${t0}`;
  const stream = path.join("activity", `m${job.moves}-${lane}-${t0}.jsonl`);
  fs.mkdirSync(path.join(dir, "activity"), { recursive: true });
  fs.writeFileSync(path.join(dir, stream), "");
  if (lane === "qa") {
    fs.mkdirSync(qaDir(dir, job.round), { recursive: true });
    // ADR 0029 §2: QA again in a round folder it used before (Resume from Needs you) starts clean: no old verdict.
    fs.rmSync(qaVerdictFile(dir, job.round), { force: true });
    writeAtomic(criteriaSnapshot(dir, job.round), JSON.stringify(criteriaOf(dir)));
  }
  if (lane === "regress") fs.mkdirSync(regressDir(dir, job.round), { recursive: true });
  const map =
    lane === "intake"
      ? intakeMapSection(await mapOf(repo, cfg, base))
      : lane === "qa"
        ? qaMapSection(
            mapIn(repo, cfg, wt),
            await jobFiles(repo, job),
            qaDir(dir, job.round),
            changesOf(dir),
            skillIn(repo, cfg, wt, skillNameOf(repo, cfg)),
            isCheck(job),
            cfg.qa.scope === "ticket" && !isCheck(job),
          )
        : lane === "regress" && job.drive
          ? regressSection(mapIn(repo, cfg, wt), job.drive.features)
          : "";
  // ADR 0047 §3-§4: a work stream's brief carries its part and the shared contract; a join lane's, what the join found.
  const joinNo = Math.max(1, (job.streams?.joins ?? 0) + (o.restart ? 0 : 1));
  const ws = job.streams?.phase === "join" ? streamsIn(dir) : null;
  const joinState = ws ? readJoin(dir, job.round) : null;
  const others =
    lane === "intake"
      ? queueSection(repo, job, listJobs(repo))
      : lane === "build"
        ? job.stream
          ? streamPart(dir)
          : [afterSection(repo, job, listJobs(repo)), ws && joinState && job.streams ? joinBrief(ws, job.streams.ids, joinState, joinNo) : ""].join("")
        : "";
  // ADR 0045 §4: build, QA and review read every steer the person sent the job (live or not) as instructions to
  // respect within the ticket; the unread rest (answers, follow-ups) stays operator notes.
  const said = lane === "build" || lane === "qa" || lane === "review";
  const notesOf = (d: string, un: typeof unread) =>
    said ? `${operatorNotes(un.filter((m) => m.kind !== "steer"))}${personSaid(readMessages(d))}` : operatorNotes(un);
  // ADR 0047: what the person said on the job while its streams build reaches each stream (the job's lanes read it too).
  const parentDir = job.stream ? jobDirOf(repo, job.stream.parent) : null;
  const notes = `${notesOf(dir, unread)}${parentDir ? notesOf(parentDir, unreadMessages(parentDir)) : ""}`;
  const text = brief(repo, cfg, { ...job, base }, lane, { wt, base, head, notes, skills: sk.text, caught, others, map });
  const briefFile = path.join(roundDir(dir, job.round), `brief-${lane}-m${job.moves}.md`);
  writeAtomic(briefFile, text);
  // The brief quotes why Kitchen refused the last try (earlier(), refusedNote()); the next finish starts clean.
  fs.rmSync(path.join(dir, "refused.txt"), { force: true });
  const model = modelFor(cfg, ROLE_OF[lane]);
  // ADR 0030: the claim is checked again under the job lock, so two starts never both open the lane.
  const seen = job.running?.key;
  const tips = await otherTips(repo, job);
  const wtConfig = lane !== "intake" ? worktreeConfigOf(wt) : null;
  let clash: string | null = null;
  job = await updateJob(repo, job.id, (j) => {
    clash = j.archived
      ? `${j.id} was removed by the person`
      : j.stage !== lane
        ? `${j.id} is in ${j.stage}, not ${lane}`
        : j.running && j.running.key !== seen
          ? `${j.id}: the ${j.running.lane} agent works since ${j.running.at} (another start opened it)`
          : null;
    if (clash) return undefined;
    if (lane === "build") j.base = base;
    // ADR 0047 §4: each join lane counts towards JOIN_LIMIT (a stranded one started again doesn't).
    if (lane === "build" && j.streams?.phase === "join" && !o.restart) j.streams = { ...j.streams, joins: (j.streams.joins ?? 0) + 1 };
    if (lane !== "intake") j.worktree = wt;
    if (checkRun) j.check = { ...j.check, run: checkRun, onto: base };
    j.running = {
      lane,
      at: new Date(t0).toISOString(),
      key,
      stream,
      ...(head ? { head } : {}),
      ...(Object.keys(tips).length ? { tips } : {}),
      ...(wtConfig ? { wtConfig } : {}),
      // ADR 0030 §3: `kitchen run` claims the lane for its session before the session starts: an in-session
      // --restart-stranded leaves it while the run lives.
      // ADR 0045: a Claude lane it runs takes live input from its start, so a message to it says so at once.
      ...(o.by === "run" ? { session: { pid: 0, start: null, pending: true as const, ...(cfg.agent.tool === "claude" ? { live: true as const } : {}) } } : {}),
    };
    if (tested) j.tested = retested(j.tested, tested);
    j.agentRuns.push({ key, role: ROLE_OF[lane], stage: lane, round: j.round, at: new Date(t0).toISOString(), stream, model });
    return j;
  });
  if (clash) return { refused: clash };
  await markRead(
    dir,
    unread.map((m) => m.id),
    `${lane} agent`,
    "next-role",
  );
  appendLedger(repo, {
    job: job.id,
    stage: lane,
    round: job.round,
    event: "agent",
    key: `${key}/start`,
    role: ROLE_OF[lane],
    model,
    detail: { skills: sk.names },
  });
  const cwd = wt;
  const prompt = [
    `You are Kitchen's ${lane} agent for job ${job.id} ("${job.title}").`,
    `First run \`cd ${cwd}\`. Then read your brief, ${briefFile}, and follow it exactly.`,
    "Work only where the brief says. Don't run `kitchen job` commands, git push or git merge.",
    "When you are done, reply with the one line your role asks for.",
  ].join(" ");
  return { id: job.id, lane, brief: briefFile, cwd, model, prompt, key };
}

/** The checkout a lane works in, made (or caught up with its target, for a later Build) as the lane needs it. */
async function laneCheckout(
  repo: string,
  cfg: Config,
  job: Job,
  lane: Lane,
): Promise<{ wt: string; base: string; caught: CatchUp | null; checkRun?: string } | { refused: string }> {
  let wt = repo;
  let base = job.base;
  let caught: CatchUp | null = null;
  let checkRun: string | undefined;
  if (lane === "qa" && isCheck(job)) ({ wt, base, run: checkRun } = await checkCheckout(repo, cfg, job));
  else if (lane === "build") {
    ({ wt, base } = await ensureWorktree(repo, cfg, job));
    // A later round (QA or review sent it back, or the merge conflicted): rebuild on the target as it is now. ADR
    // 0047: never a work stream (every one starts from the same base) or a join lane (its merges come first).
    if (job.base && !job.stream && job.streams?.phase !== "join") {
      caught = await catchUpWithTarget(repo, cfg, wt, job);
      if (caught && caught.merged !== "already" && caught.merged !== "skipped") base = caught.tip;
    }
  } else if (lane === "regress") {
    const d = job.drive;
    if (!d) return { refused: `${job.id} has no trial merge to drive (review passes it first)` };
    wt = d.wt;
    if (!fs.existsSync(path.join(wt, ".git"))) {
      await dropTrial(repo, wt);
      await git(repo, ["worktree", "add", "-q", "--detach", wt, d.sha]);
    }
  } else if (lane === "intake") ({ wt, base } = await intakeCheckout(repo, cfg, job));
  else {
    wt = worktreeOf(repo, job.id);
    if (!fs.existsSync(path.join(wt, ".git"))) {
      if (!(await branchExists(repo, job.branch))) return { refused: `${job.id} has no branch ${job.branch} to ${lane}` };
      await git(repo, ["worktree", "add", "-q", wt, job.branch]);
    }
  }
  return { wt, base, caught, checkRun };
}

/**
 * ADR 0032 §2: what a QA lane starting now tests: the branch head on the target's tip (a check: the tip it drives),
 * and what it leaves out (the person's uncommitted paths; Kitchen's own folders aside), with the versions in play.
 */
async function testedNow(repo: string, cfg: Config, job: Job, base: string, check: boolean): Promise<NonNullable<Job["tested"]>> {
  const target = targetOf(cfg, job);
  const onto = check ? base : ((await revParse(repo, target)) ?? "");
  const head = check ? base : ((await revParse(repo, job.branch)) ?? "");
  const dirty = (await git(repo, ["status", "--porcelain"], { allowFail: true })).stdout
    .split("\n")
    .filter((l) => l.trim() && !/^.. "?(\.kitchen|\.worktrees)\//.test(l)).length;
  const tool = liveRun(repo)?.tool;
  return { at: new Date().toISOString(), head, round: job.round, target, onto, dirty, kitchen: KITCHEN_VERSION, ...(tool ? { tool } : {}) };
}

/** The files a job touches: its diff once built (plus intake's FILES), intake's FILES before. */
async function jobFiles(repo: string, job: Job): Promise<string[]> {
  const files = new Set(job.files ?? []);
  if (job.base && (await revParse(repo, job.branch)))
    for (const f of (await git(repo, ["diff", "--name-only", `${job.base}...${job.branch}`], { allowFail: true })).stdout.split("\n")) if (f) files.add(f);
  return [...files].sort();
}
