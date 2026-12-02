// The files each lane agent leaves, and what `kitchen job finish` reads from them. Pure parsers: what an agent
// wrote goes in, a decision or the reason it is refused comes out. An agent never moves a job; Kitchen does, from
// these files.
//
//   intake  → .kitchen/jobs/<id>/intake.md
//   build   → commits on kitchen/<id> (Kitchen runs the checks itself); no commit and a final `BLOCKED: <why>`: stopped
//   qa      → .kitchen/jobs/<id>/rounds/<n>/qa/verdict.json, plus the evidence files it cites (same folder)
//   review  → .kitchen/jobs/<id>/rounds/<n>/review.json
//   regress → .kitchen/jobs/<id>/rounds/<n>/regress/verdict.json (one row per feature driven), plus its evidence
//
// intake.ts, verdicts.ts and review.ts read those files; this module re-exports them for the lanes' callers.
import fs from "node:fs";

export {
  CHECK_KINDS,
  type CheckKind,
  type Criterion,
  changesOf,
  claimOf,
  criteriaOf,
  exploreOf,
  givenOf,
  type Intake,
  intakeFile,
  leftOutOf,
  parseCriteria,
  parseIntake,
  readIntake,
  refineItems,
} from "./intake.ts";
export { type Finding, type Review, type ReviewCheck, readReview, reviewChecks, reviewFile } from "./review.ts";
export {
  type CaptureMeta,
  type FeatureRow,
  type FeatureVerdict,
  goodEvidence,
  metaFile,
  type QaFinding,
  type QaRow,
  type QaVerdict,
  qaDir,
  qaVerdictFile,
  readFeatureVerdict,
  readMeta,
  readQa,
  regressDir,
} from "./verdicts.ts";

/** A lane's last words: claude's result text, codex's last agent message or failure. Pure. */
export function laneWords(line: string): string | null {
  try {
    const e = JSON.parse(line) as { type?: string; result?: unknown; item?: { type?: string; text?: string }; error?: { message?: string } };
    if (e.type === "result" && typeof e.result === "string") return e.result;
    if (e.type === "item.completed" && e.item?.type === "agent_message" && e.item.text) return e.item.text;
    if (e.type === "turn.failed" && e.error?.message) return e.error.message;
  } catch {}
  return null;
}

/**
 * ADR 0038: why the builder stopped, when its last words (in the lane's stream, `job.running.stream`) are
 * `BLOCKED: <why>`; null otherwise (no stream, no final message, or another final line).
 */
export function blockedOf(stream: string): string | null {
  let words: string | null = null;
  try {
    for (const l of fs.readFileSync(stream, "utf8").split("\n")) words = laneWords(l) ?? words;
  } catch {
    return null;
  }
  const last = (words ?? "").trim().split("\n").pop()?.trim() ?? "";
  return /^BLOCKED:\s*(\S.*)$/.exec(last)?.[1] ?? null;
}

/** ADR 0028 §4: the inbox item key of a check's finding `n` (1-based, QA's numbering) in `round`. */
export const checkFindingKey = (job: string, round: number, n: number) => `kitchen:${job}:check:${round}.${n}`;

/** Pure: glob-ish match for high_paths (`**`, `*`). */
export function matchPath(glob: string, file: string): boolean {
  const re = glob
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*"),
    )
    .join(".*")
    .replace(/\.\*\//g, "(?:.*/)?");
  return new RegExp(`^${re}$`).test(file);
}
