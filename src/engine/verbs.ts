// What the person's verbs (control.ts) and Sous-chef's (sous.ts) share: the job's control.json (a pause asked for
// while a lane works), a job's state in a person's words, ending a lane's session, and who acts (ADR 0046).
import fs from "node:fs";
import path from "node:path";
import { endGroup } from "../agents/session.ts";
import { unconfirmed, withFileLock } from "../lock.ts";
import { BY_YOU_STOPPED, type Job, pausedByYou } from "./machine.ts";
import { addNote, type Note } from "./notes.ts";
import { findJob, jobDirOf, writeAtomic } from "./store.ts";

export type Out = (line: string) => void;

type Control = { pause?: string };
const controlFile = (jobDir: string) => path.join(jobDir, "control.json");
export function readControl(jobDir: string): Control {
  try {
    return JSON.parse(fs.readFileSync(controlFile(jobDir), "utf8")) as Control;
  } catch {
    return {};
  }
}
export const writeControl = (jobDir: string, c: Control | null) =>
  withFileLock(path.join(jobDir, "control.lock"), async () => {
    if (c) writeAtomic(controlFile(jobDir), JSON.stringify(c));
    else fs.rmSync(controlFile(jobDir), { force: true });
  });
export const clearControl = (repo: string, id: string) => writeControl(jobDirOf(repo, id), null);

/** A job's state in a person's words, for a refusal. */
export function stateWords(j: Job): string {
  if (pausedByYou(j)) return j.pausedReason === BY_YOU_STOPPED ? "stopped by you" : "paused by you";
  return j.stage;
}

/**
 * ADR 0030: the lane session `kitchen run` started for this job ends now. Called after the lane is closed, so the
 * run's finish finds no lane open and drops the result.
 */
export async function endLane(job: Job, out: Out) {
  const s = job.running?.session;
  if (s && !s.ended && (await endGroup(s)) === "unconfirmed") out(`${job.id}  ${unconfirmed(s.pid, `its ${job.running?.lane} agent`)}`);
}

/** ADR 0046: Sous-chef's session runs Kitchen's verbs with KITCHEN_SOUS_CHEF set: what they do is Sous-chef's. */
export const bySousChef = () => process.env.KITCHEN_SOUS_CHEF === "1";
/** Who a verb's move is recorded as: the person, or Sous-chef when its session runs it (approve, feedback, …). */
export const actor = (): "person" | "sous-chef" => (bySousChef() ? "sous-chef" : "person");
/** Who a verb's message or note is from: the person, or Sous-chef when its session runs it. */
export const speaker = (): "sous-chef" | "you" => (bySousChef() ? "sous-chef" : "you");

/** ADR 0047: the job a note or a person's call is about: a work stream's is its parent's. */
export const jobOf = (repo: string, ref: string): Job => {
  const j = findJob(repo, ref);
  return j.stream ? findJob(repo, j.stream.parent) : j;
};

/** ADR 0046: a note of Sous-chef's on the job (each of its actions leaves one; a work stream's lands on its job). */
export async function sousNote(repo: string, id: string, what: string, ask = false): Promise<Note> {
  return addNote(jobDirOf(repo, jobOf(repo, id).id), { who: "sous-chef", what, ask });
}
