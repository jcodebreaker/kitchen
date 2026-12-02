// New jobs from ticket text: `kitchen ticket`, an intake's later slices (ADR 0020) and the inbox's proposals (ADR 0022).
import { loadConfig } from "../config.ts";
import { appendLedger } from "../ledger/append.ts";
import { PromptSource } from "../sources/prompt.ts";
import type { Job, JobFrom } from "./machine.ts";
import { refuseTarget } from "./staging.ts";
import { createJob, findJob, numOf, updateJob } from "./store.ts";
import { shortTitle } from "./titles.ts";
import type { Out } from "./verbs.ts";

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
