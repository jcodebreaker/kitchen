// What the QA lane runs the app and gathers evidence with (ADR 0016 §3): `kitchen qa up|down|reset|page|http <job>`.
//
// - up: the app from the job's worktree, as kitchen.yaml `app:` says (reset, then start on a free port, then wait
//   for the health check). A repo that still has an older Kitchen Toolkit (.kitchen/toolkit/bin/dev) and no
//   `app.start` keeps working: its `bin/dev prepare` and `up` start the app instead.
// - reset: down, then up again (which runs `app.reset` first): fresh seed data between criteria that need it.
// - page: a real browser (the installed Chrome or Edge, else Playwright's Chromium: ADR 0034) opens a page, runs a
//   small script if given, and saves a screenshot plus a text file (final URL, title, visible text, console errors).
// - http: one request, saved as a plain transcript.
// Every file lands in the job's QA folder for this round, where the verdict cites it. The app's process is in
// start.ts, page and http in capture.ts, what a `<job>` names in target.ts.
import fs from "node:fs";
import path from "node:path";
import { prepareOf, runShell } from "../checks/run-checks.ts";
import { type Config, loadConfig } from "../config.ts";
import { criteriaOf } from "../engine/lanes.ts";
import type { Job } from "../engine/machine.ts";
import { findJob, jobDirOf, kitchenDir, listJobs, updateJob, writeAtomic } from "../engine/store.ts";
import { ownerAlive } from "../lock.ts";
import { isRunId } from "../verify/paths.ts";
import { alive, composeProject, healthy, type Started, type Step, startApp, stopApp } from "./start.ts";
import { jobPaths, join, readState, runUrl, stateFile } from "./target.ts";

export { http, mask, NAME, page, parseHeaders, stampCaptures } from "./capture.ts";
export {
  appEnv,
  COMPOSE,
  composeProject,
  fixedPort,
  fixedPortBusy,
  freePort,
  healthy,
  portInUse,
  portWords,
  type Started,
  type Step,
  startApp,
  stopApp,
  stopCommand,
} from "./start.ts";
export { jobPaths, join, reachable, readState, runUrl } from "./target.ts";

const legacyDev = (wt: string, repo: string) => [wt, repo].map((d) => path.join(d, ".kitchen", "toolkit", "bin", "dev")).find((f) => fs.existsSync(f));

/**
 * ADR 0029 §4: the job records the setup step in `checking` (ADR 0025), so the dashboard shows it with the log's last
 * line; null clears it. A verify run has no job; a failed write never fails the step.
 */
const setupStep =
  (repo: string, ref: string, log: string, seen?: (c: Job["checking"] | null) => void) =>
  async (s: Step): Promise<void> => {
    if (isRunId(ref)) return;
    try {
      const id = findJob(repo, ref).id;
      const rel = path.relative(jobDirOf(repo, id), log);
      await updateJob(repo, id, (j) => {
        if (s) j.checking = { cmd: s.cmd, at: new Date().toISOString(), log: rel, setup: true, ...(s.of ? { of: s.of } : {}) };
        else if (j.checking?.setup) delete j.checking;
        seen?.(j.checking ? { ...j.checking } : null);
        return j;
      });
    } catch {}
  };

/** `seen`: each value the job's `checking` takes, as written (a seam for tests). */
export async function appUp(
  repo: string,
  ref: string,
  out: (l: string) => void,
  cfg: Config = loadConfig(repo),
  o: { seen?: (c: Job["checking"] | null) => void } = {},
): Promise<number> {
  const { id: jid, wt, out: dir } = jobPaths(repo, ref);
  const remote = runUrl(repo, jid);
  if (remote) {
    out(`app: this sweep drives ${remote}: Kitchen starts nothing here (kitchen qa page|http ${jid} <path> go there)`);
    return 1;
  }
  // ADR 0029 §2: QA again on what it couldn't test: the first `qa up` of that lane starts the app on fresh seed data.
  const fresh = !isRunId(jid) && !!findJob(repo, jid).qaRetry?.reset;
  if (fresh) await appDown(repo, jid);
  const had = readState(repo, jid);
  // Its own app, still answering: a detached start (`docker compose up -d`) has no live pid, only its project.
  if (had && (had.legacy || (had.pid && alive(had.pid)) || had.project) && (await healthy(join(had.url, cfg.app.health)))) {
    out(`app: up at ${had.url}`);
    return 0;
  }
  const log = path.join(dir, "app.log");
  const step = setupStep(repo, jid, log, o.seen);
  let code = 1;
  try {
    code = await startUp(repo, jid, wt, log, out, cfg, step);
    return code;
  } finally {
    await step(null);
    if (fresh && code === 0)
      await updateJob(repo, jid, (j) => {
        if (j.qaRetry) delete j.qaRetry.reset;
        return j;
      });
  }
}

async function startUp(
  repo: string,
  jid: string,
  wt: string,
  log: string,
  out: (l: string) => void,
  cfg: Config,
  step: (s: Step) => Promise<void>,
): Promise<number> {
  const prepare = prepareOf(cfg);
  if (prepare && fs.existsSync(path.join(wt, "package.json")) && !fs.existsSync(path.join(wt, "node_modules"))) {
    await step({ cmd: `Preparing · ${prepare}` });
    const p = await runShell(prepare, { cwd: wt, timeoutSec: 1800, log });
    if (!p.ok) {
      out(`app: preparing failed (${prepare}); see ${log}`);
      return 1;
    }
  }
  if (!cfg.app.start) {
    const dev = legacyDev(wt, repo);
    if (!dev) {
      out("app: kitchen.yaml has no app.start (nothing to run): check with tests and commands instead");
      return 1;
    }
    const id = `kq${jid.split("-")[0]}`;
    await step({ cmd: "Preparing · bin/dev prepare" });
    await runShell(`"${dev}" prepare --src "${wt}"`, { cwd: wt, timeoutSec: 1800, log });
    await step({ cmd: "Starting the app" });
    const r = await runShell(`"${dev}" up --id ${id} --src "${wt}"`, { cwd: wt, timeoutSec: 600, log });
    const line = r.all
      .trim()
      .split("\n")
      .reverse()
      .find((l) => l.startsWith("{"));
    const url = line ? (JSON.parse(line) as { url?: string }).url : undefined;
    if (!r.ok || !url) {
      out(`app: the Toolkit's bin/dev up failed; see ${log}`);
      return 1;
    }
    writeAtomic(stateFile(repo, jid), JSON.stringify({ url, at: new Date().toISOString(), legacy: { id, dev, wt } }));
    out(`app: up at ${url} (the repo's Toolkit, bin/dev up)`);
    return 0;
  }
  const r = await startApp(cfg, {
    wt,
    log,
    project: composeProject(cfg.app, jid),
    onSpawn: (st) => writeAtomic(stateFile(repo, jid), JSON.stringify(st)),
    onStep: step,
  });
  if (!r.ok) {
    // A port someone else answers on: stop nothing (their server, or another job's stack).
    if (r.step !== "port") await appDown(repo, jid);
    out(`app: ${r.why}; see ${path.relative(repo, log)}`);
    return 1;
  }
  out(`app: up at ${r.app.url} (pid ${r.app.pid}${r.app.project ? `, compose project ${r.app.project}` : ""}, log ${path.relative(repo, log)})`);
  return 0;
}

export async function appDown(repo: string, ref: string, out: (l: string) => void = () => {}): Promise<number> {
  const id = isRunId(ref) ? ref : findJob(repo, ref).id;
  const s = readState(repo, id);
  if (!s) {
    out("app: not running");
    return 0;
  }
  if (s.legacy) await runShell(`"${s.legacy.dev}" down --id ${s.legacy.id}`, { cwd: s.legacy.wt, timeoutSec: 120 });
  else await stopApp(s);
  fs.rmSync(stateFile(repo, id), { force: true });
  out("app: stopped");
  return 0;
}

/**
 * ADR 0029 §5: stop every job's app (its app.json) whose job is not in a running lane: when a wave plan drains and
 * when `kitchen run` starts. The lines it says, one per app stopped.
 */
export async function sweepApps(repo: string): Promise<string[]> {
  const said: string[] = [];
  // ADR 0033: an app a `kitchen doctor` left behind (stopped or crashed); a doctor still running keeps its own.
  if (await stopDoctorLeftover(repo)) said.push("doctor  app stopped (left by a kitchen doctor that didn't finish)");
  for (const j of listJobs(repo)) {
    if (j.running || !fs.existsSync(stateFile(repo, j.id))) continue;
    await appDown(repo, j.id).catch(() => {});
    said.push(`${j.id}  app stopped (no lane works on it)`);
  }
  return said;
}

/** ADR 0033: the app a `kitchen doctor` started, with the doctor's pid (`owner`), so a crash or Ctrl-C leaves a trace. */
export const doctorAppFile = (repo: string) => path.join(kitchenDir(repo), "doctor", "app.json");

/** Stop the app a doctor that is gone left behind. True when there was one. */
export async function stopDoctorLeftover(repo: string): Promise<boolean> {
  const f = doctorAppFile(repo);
  let s: Started & { owner?: number; ownerStart?: string | null; appStart?: string | null };
  try {
    s = JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return false;
  }
  // The doctor that wrote it is still that same process: it keeps its app.
  if (s.owner && s.owner !== process.pid && ownerAlive({ pid: s.owner, start: s.ownerStart ?? null })) return false;
  // The app's pid now names another process (reused): nothing of ours is left to stop there.
  if (s.pid && !ownerAlive({ pid: s.pid, start: s.appStart ?? null })) {
    fs.rmSync(f, { force: true });
    return false;
  }
  await stopApp(s).catch(() => true);
  fs.rmSync(f, { force: true });
  return true;
}

/**
 * `kitchen qa reset`: the app down, `app.reset`, the app up again (appUp runs the reset), so the next criterion
 * starts on the seed data. Without an app.reset it only restarts, and says the data is what earlier checks left.
 */
export async function appReset(repo: string, ref: string, out: (l: string) => void, cfg: Config = loadConfig(repo)): Promise<number> {
  const remote = runUrl(repo, ref);
  if (remote) {
    out(`app: ${remote} is a deployed environment: Kitchen can't reset it. A recipe that needs fresh seed data is "not run: needs a fresh seed"`);
    return 1;
  }
  await appDown(repo, ref);
  const code = await appUp(repo, ref, out, cfg);
  if (code === 0 && cfg.app.start && !cfg.app.reset) out("app: restarted, but kitchen.yaml has no app.reset: the data is what earlier checks left (not fresh)");
  else if (code === 0 && cfg.app.reset) out(`app: reset (${cfg.app.reset}) and restarted on fresh data`);
  return code;
}

/** ADR 0029 §4: QA here needs the browser: there is an app to drive, or an open job has a page criterion. */
export function browserNeeded(repo: string, cfg: Config): boolean {
  if (cfg.app.start) return true;
  return listJobs(repo).some(
    (j) => !j.archived && j.stage !== "done" && j.stage !== "rejected" && criteriaOf(jobDirOf(repo, j.id)).some((c) => c.check === "page"),
  );
}
