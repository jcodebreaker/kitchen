// How the dashboard names where a job is: its stage, the step of its track (phase), its lane on the Board, and the
// agent that works it. Pure.
import { type Config, modelFor } from "../config.ts";
import { BY_YOU_STOPPED, type Job, pausedByYou, type Stage } from "../engine/machine.ts";

export const STAGE_NAMES: Record<Stage, string> = {
  intake: "Intake",
  "needs-info": "Needs you",
  build: "Build",
  qa: "QA",
  review: "Review",
  regress: "Merge check",
  ready: "Ready",
  done: "Merged",
  "needs-human": "Needs you",
  paused: "Paused",
  rejected: "Rejected",
};
/** The steps of a job's track, each with the stages it folds in. */
export const PHASES = [
  { k: "intake", nm: "Intake", stages: ["intake", "needs-info"] },
  { k: "build", nm: "Build", stages: ["build"] },
  { k: "qa", nm: "QA", stages: ["qa"] },
  { k: "review", nm: "Review", stages: ["review", "regress"] },
  { k: "merge", nm: "Merge", stages: ["ready", "done"] },
] as const satisfies readonly { k: string; nm: string; stages: readonly Stage[] }[];
export type Phase = (typeof PHASES)[number]["k"];
const AGENT: Partial<Record<Stage, string>> = {
  intake: "Intake agent",
  build: "Build agent",
  qa: "QA agent",
  review: "Review agent",
  regress: "Merge-check agent",
};

/** The stage a job's track and agent are read from: where it paused or escalated from, else where it is. */
export function workStage(j: Pick<Job, "stage" | "pausedFrom" | "escalatedFrom">): Stage {
  if (j.stage === "paused") return j.pausedFrom ?? "intake";
  if (j.stage === "needs-info") return "intake";
  if (j.stage === "needs-human" || j.stage === "rejected") return j.escalatedFrom ?? "intake";
  return j.stage;
}
/** ADR 0045: each lane's agent by name, as the step path and a running job's live line say it ("Builder: …"). */
export const AGENT_NAMES: Partial<Record<Stage, string>> = { intake: "Intake", build: "Builder", qa: "QA", review: "Review", regress: "Merge check" };
export const phaseOf = (s: Stage): Phase => PHASES.find((p) => (p.stages as readonly Stage[]).includes(s))?.k ?? "intake";
export const agentOf = (s: Stage): string | null => AGENT[s] ?? null;
export type JobState = "you" | "run" | "paused" | "done" | "rejected";
/**
 * A job held at Ready waits for the person's merge (or their changes): it needs you, it isn't done. So does one whose
 * PR waits for review on GitHub (ADR 0026 §4: Ready with an open PR).
 */
export function stateOf(j: Pick<Job, "stage">): JobState {
  if (j.stage === "needs-info" || j.stage === "needs-human" || j.stage === "ready") return "you";
  if (j.stage === "paused") return "paused";
  if (j.stage === "done") return "done";
  if (j.stage === "rejected") return "rejected";
  return "run";
}
/** The Board's lanes (ADR 0013), left to right. */
export const LANES = [
  { k: "you", nm: "Needs you" },
  { k: "intake", nm: "Intake" },
  { k: "build", nm: "Build" },
  { k: "qa", nm: "QA" },
  { k: "review", nm: "Review" },
  { k: "done", nm: "Done" },
] as const;
export type Lane = (typeof LANES)[number]["k"];
/** A job's lane on the Board. Pure. */
export function laneOf(j: Pick<Job, "stage" | "pausedFrom" | "escalatedFrom" | "pausedReason">): Lane {
  if (stateOf(j) === "you") return "you";
  if (j.stage === "rejected" || j.stage === "done" || (pausedByYou(j) && j.pausedReason === BY_YOU_STOPPED)) return "done";
  const s = workStage(j);
  return s === "build" || s === "qa" || s === "review" ? s : s === "regress" ? "review" : "intake";
}
/** Each lane role's lane, as the page names it. */
export const LANE_SHORT = { intake: "intake", builder: "build", qa: "QA", reviewer: "review" } as const;
/** Who works in each lane, as its header says. */
export function laneWho(cfg: Config | null): Record<Lane, string> {
  const m = (role: "intake" | "builder" | "qa" | "reviewer", fallback: string) => (cfg ? modelFor(cfg, role) : fallback);
  return {
    you: "you",
    intake: m("intake", "intake agent"),
    build: m("builder", "build agent"),
    qa: m("qa", "QA agent"),
    review: m("reviewer", "review agent"),
    done: "every finished job",
  };
}

/** ADR 0028: a check's track is Intake → QA; a KEEP: no job's ends at QA (until it is promoted). */
export function phasesOf(j: Job, chk: boolean): { k: Phase; nm: string }[] {
  const ks: Phase[] | null = chk ? ["intake", "qa"] : j.keep === false ? ["intake", "build", "qa"] : null;
  return PHASES.filter((p) => !ks || ks.includes(p.k)).map((p) => ({ k: p.k, nm: p.nm }));
}
