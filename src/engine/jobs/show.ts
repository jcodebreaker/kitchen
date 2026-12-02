// `kitchen job show`: one job, as the orchestrator needs it.
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../../config.ts";
import { failureOf } from "../diagnose.ts";
import { criteriaOf, leftOutOf } from "../lanes.ts";
import { unreadMessages } from "../messages.ts";
import { readNotes } from "../notes.ts";
import { findJob, jobDirOf } from "../store.ts";

export function show(repo: string, id: string): Record<string, unknown> {
  const job = findJob(repo, id);
  const dir = jobDirOf(repo, job.id);
  return {
    id: job.id,
    title: job.title,
    stage: job.stage,
    round: job.round,
    roundLimit: job.roundLimit,
    risk: job.risk,
    running: job.running,
    held: job.held ?? null,
    merged: job.merged ?? null,
    why: job.pausedReason ?? null,
    criteria: criteriaOf(dir),
    leftOut: leftOutOf(dir) || null,
    waits: job.waits ?? null,
    check: job.check ?? null,
    unread: unreadMessages(dir).length,
    report: fs.existsSync(path.join(dir, "report.html")) ? path.join(dir, "report.html") : null,
    // ADR 0046: what failed in three lines (diagnose.ts), the review findings the person overruled, and the notes.
    diagnosis:
      failureOf(
        dir,
        job,
        (() => {
          try {
            return loadConfig(repo);
          } catch {
            return undefined;
          }
        })(),
      ) ?? null,
    overruled: job.overruled ?? [],
    notes: readNotes(dir),
  };
}
