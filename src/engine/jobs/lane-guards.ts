// ADR 0030 §2: what a lane may not touch: its worktree's git plumbing, another job's branch.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { git, revParse } from "../git.ts";
import type { Job } from "../machine.ts";
import { listJobs, updateJob } from "../store.ts";

/** ADR 0030 §2: every other job's `kitchen/<id>` branch and its tip, when a lane opens. */
export async function otherTips(repo: string, job: Job): Promise<Record<string, string>> {
  const r = await git(repo, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/kitchen/"], { allowFail: true });
  const mine = new Set(listJobs(repo).flatMap((j) => (j.id === job.id ? [] : [j.branch])));
  return Object.fromEntries(
    r.stdout
      .split("\n")
      .map((l) => l.split(" "))
      .filter(([b, sha]) => b && sha && mine.has(b)),
  );
}

/**
 * ADR 0030 §2, ADR 0040: another job's branch moved while this lane ran, and no one else moved it: not Kitchen (that
 * job's `kitchenMove`, recorded as Kitchen moves it), not a Build of that job working meanwhile (a builder commits
 * there). Then this lane moved it. Read under that job's lock, so a Kitchen move in flight lands and is recorded first.
 */
export async function movedOthers(repo: string, job: Job): Promise<string | null> {
  const r = job.running;
  if (!r?.tips) return null;
  const since = Date.parse(r.at);
  const jobs = listJobs(repo);
  for (const [b, was] of Object.entries(r.tips)) {
    if ((await revParse(repo, `refs/heads/${b}`)) === was) continue;
    const other = jobs.find((j) => j.branch === b);
    let now: string | null = null;
    let fine = false;
    const look = async (j?: Job) => {
      now = await revParse(repo, `refs/heads/${b}`);
      const km = j?.kitchenMove;
      fine =
        now === was ||
        // ADR 0047: Kitchen deletes a work stream's branch once its job joined them.
        (!now && !!j?.stream) ||
        (!!km && km.tip === now && Date.parse(km.at) >= since) ||
        !!j?.agentRuns.some((a) => a.stage === "build" && (!a.end || Date.parse(a.end) >= since));
      return undefined;
    };
    if (other) await updateJob(repo, other.id, look);
    else await look();
    if (!fine)
      return `${b}, job ${other?.id ?? "?"}'s branch, moved while this lane ran (${was.slice(0, 7)} → ${(now as string | null)?.slice(0, 7) ?? "gone"}): a lane never touches another job's branch`;
  }
  return null;
}

/** A linked worktree's git dir (`<common>/worktrees/<name>`), from its `.git` file; null for anything else. */
function gitDirOf(wt: string): string | null {
  try {
    const m = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(wt, ".git"), "utf8"));
    return m ? path.resolve(wt, m[1].trim()) : null;
  } catch {
    return null;
  }
}

/**
 * ADR 0030 §2: a worktree's `config.worktree` as the lane found it: its hash, or "none"; null outside a linked
 * worktree. `git worktree add` writes one in a sparse-checkout repo, so only a new or changed one is the lane's.
 */
export function worktreeConfigOf(wt: string): string | null {
  const gd = gitDirOf(wt);
  if (!gd) return null;
  try {
    return createHash("sha256")
      .update(fs.readFileSync(path.join(gd, "config.worktree")))
      .digest("hex");
  } catch {
    return "none";
  }
}

/**
 * ADR 0030 §2: the worktree's git dir as `git worktree add` wrote it. A lane may write that dir (a Build commits
 * there), so it could point `commondir` at a git dir of its own, with hooks and config, or add or change a
 * `config.worktree`: Kitchen's own git would then run them. `config`: worktreeConfigOf when the lane opened (unknown:
 * not checked). The reason, or null.
 */
export async function worktreeTampered(repo: string, wt: string, config?: string | null): Promise<string | null> {
  const gitdir = gitDirOf(wt);
  if (!gitdir) return null; // not a linked worktree
  const common = (await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { allowFail: true })).stdout.trim();
  const read = (f: string) => {
    try {
      return fs.readFileSync(path.join(gitdir, f), "utf8").trim();
    } catch {
      return null;
    }
  };
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  const cd = read("commondir");
  if (common && cd !== null && real(path.resolve(gitdir, cd)) !== real(common)) return `${wt}'s git dir now names another repo (commondir ${cd})`;
  const back = read("gitdir");
  if (back !== null && real(path.dirname(path.resolve(gitdir, back))) !== real(wt)) return `${wt}'s git dir now names another worktree (gitdir ${back})`;
  if (config && worktreeConfigOf(wt) !== config) return `${wt}'s git dir has a config.worktree the lane ${config === "none" ? "wrote" : "changed"}`;
  return null;
}
