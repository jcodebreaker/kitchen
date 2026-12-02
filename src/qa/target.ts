// What a `kitchen qa` verb works on: a job or a verify run, its checkout and evidence folder, the app it started
// (app.json) and the URLs it may reach.
import fs from "node:fs";
import path from "node:path";
import { qaDir, regressDir } from "../engine/lanes.ts";
import { findJob, jobDirOf, worktreeOf } from "../engine/store.ts";
import { isRunId, runDir, runEvidence, runWorktree } from "../verify/paths.ts";
import type { Started } from "./start.ts";

export type AppState = Partial<Started> & { url: string; at: string; legacy?: { id: string; dev: string; wt: string } };
export const stateFile = (repo: string, id: string) => path.join(isRunId(id) ? runDir(repo, id) : jobDirOf(repo, id), "app.json");

export function readState(repo: string, id: string): AppState | null {
  try {
    return JSON.parse(fs.readFileSync(stateFile(repo, id), "utf8")) as AppState;
  } catch {
    return null;
  }
}

export const join = (base: string, p: string) => (/^https?:\/\//.test(p) ? p : `${base.replace(/\/$/, "")}/${p.replace(/^\//, "")}`);
const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/;

/**
 * What `kitchen qa … <ref>` works on: a job (its worktree; its QA folder, or its regress folder while the job is in
 * regress) or a verify run (`sweep-…`, `maintain-…`: its checkout and evidence folder under .kitchen/verify/).
 */
export function jobPaths(repo: string, ref: string): { id: string; wt: string; out: string } {
  if (isRunId(ref)) {
    if (!fs.existsSync(runDir(repo, ref))) throw new Error(`no verify run ${ref}`);
    const out = runEvidence(repo, ref);
    fs.mkdirSync(out, { recursive: true });
    return { id: ref, wt: runWorktree(repo, ref), out };
  }
  const job = findJob(repo, ref);
  const wt = job.worktree && fs.existsSync(job.worktree) ? job.worktree : worktreeOf(repo, job.id);
  const dir = jobDirOf(repo, job.id);
  const out = job.stage === "regress" ? regressDir(dir, job.round) : qaDir(dir, job.round);
  fs.mkdirSync(out, { recursive: true });
  return { id: job.id, wt: fs.existsSync(wt) ? wt : repo, out };
}

/**
 * ADR 0021 §3: a sweep run with `--url` drives that deployed environment: its URL (from the run's run.json, never a
 * job) is the base, and the only non-loopback origin `page` and `http` accept. Null for anything else.
 */
export function runUrl(repo: string, id: string): string | null {
  if (!isRunId(id)) return null;
  try {
    const u = (JSON.parse(fs.readFileSync(path.join(runDir(repo, id), "run.json"), "utf8")) as { url?: unknown }).url;
    return typeof u === "string" && /^https?:\/\//.test(u) ? u : null;
  } catch {
    return null;
  }
}

export function baseUrl(repo: string, id: string): string | null {
  return runUrl(repo, id) ?? readState(repo, id)?.url ?? null;
}

/** Pure: `url` is this machine, or on the origin of the deployed URL a `--url` sweep drives. */
export function reachable(url: string, remote: string | null): boolean {
  if (LOOPBACK.test(url)) return true;
  if (!remote) return false;
  try {
    return new URL(url).origin === new URL(remote).origin;
  } catch {
    return false;
  }
}
