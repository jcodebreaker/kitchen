// ADR 0046, Sous-chef's verbs (its session sets KITCHEN_SOUS_CHEF, and each leaves a note on the job): note, restart
// (a quiet or crashed lane), overrule and hand-back (both only with the person's own words, --person), and the
// person's answer to Sous-chef from the dashboard. control.ts re-exports them.
import { appendLedger, readLedger } from "../ledger/append.ts";
import { isActive, type Job } from "./machine.ts";
import { addMessage, checkText, readMessages, SOUS_CHEF } from "./messages.ts";
import { moveJob, stopJobApp } from "./move.ts";
import { addNote, type Note, readNotes } from "./notes.ts";
import { reviewChecks } from "./review.ts";
import { findJob, jobDirOf, numOf, updateJob } from "./store.ts";
import { actor, bySousChef, clearControl, endLane, jobOf, type Out, sousNote, speaker, stateWords } from "./verbs.ts";

/** ADR 0046: restarts of one lane in one round before the job goes to the person. */
export const RESTART_LIMIT = 2;

/**
 * `kitchen note <id> "<text>" [--ask]`: a note on the job, Sous-chef's when its session writes it (else the person's).
 * `--ask`: Sous-chef's question for the person: the job shows in Needs you with it, and the person is notified.
 */
export async function note(repo: string, ref: string, text: string, out: Out, o: { ask?: boolean } = {}): Promise<number> {
  const job = jobOf(repo, ref);
  const who = speaker();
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
    await stopJobApp(repo, job.id);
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
  await stopJobApp(repo, job.id);
  await endLane(job, out);
  appendLedger(repo, {
    job: job.id,
    stage: job.stage,
    round: job.round,
    event: "restart",
    key: `${job.id}/restart/${now}`,
    detail: { lane: h.lane, why, who: speaker() },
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
