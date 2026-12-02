// ADR 0030: `kitchen run` schedules the lanes itself, with no orchestrator model session. It plans a wave
// (`kitchen job next`), opens each lane (`kitchen job start`), and starts one agent session per lane in its own process
// group (ADR 0029 §5): `claude -p` or `codex exec`, as `agent.tool` says, on the lane's model (ADR 0023). The moment a
// session ends it runs `kitchen job finish` for that job and plans again, so a fast lane never waits for a slow one.
// A lane's command is in lane-command.ts, its session in lane-session.ts, what its stream says in stream.ts.
import { endGroup } from "../agents/session.ts";
import { loadConfig } from "../config.ts";
import { next, start } from "../engine/jobs.ts";
import type { Job } from "../engine/machine.ts";
import { findJob, listJobs } from "../engine/store.ts";
import { unconfirmed } from "../lock.ts";
import { errLine, finishLane, lane, type State } from "./lane-session.ts";
import { markStopped, type Out } from "./orchestrator.ts";

export { CODEX_NO_SUBAGENTS, commitRoots, LANE_DENIED_TOOLS, LANE_TOOLS, laneCommand, laneCommands, laneEnv, toolBin } from "./lane-command.ts";
export { MAX_CRASHES } from "./lane-session.ts";
export { type ApiError, apiErrorOf, apiLost, codexUsage, stamp, turnCost, workLine } from "./stream.ts";

/** How often to look again while only lanes another orchestrator started are open. */
const POLL_MS = 5_000;
const SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];

/** ADR 0030 §5: the least a lane may start with; below it, nothing new starts. */
export const MIN_RESERVE_USD = 0.25;
/** ADR 0030 §5: what is left of the budget once what was spent and what the lanes at work hold are taken out. */
const left = (st: State) => (st.maxUsd === undefined ? Number.POSITIVE_INFINITY : st.maxUsd - st.spent - st.reserved);
/** ADR 0030 §5: nothing new starts (too little left for a lane, or a lane hit its share). */
const broke = (st: State) => st.budgetOut || left(st) < floorOf(st);
/** ADR 0030 §5: the least a lane needs, never more than the whole budget (a $0.10 run still starts lanes). */
const floorOf = (st: State) => Math.min(MIN_RESERVE_USD, st.maxUsd ?? MIN_RESERVE_USD);

/**
 * ADR 0030 §3: what a run that is gone left (the run lock says none other lives): a lane whose session ended before
 * its finish is finished now; a lane session still alive is ended (its lane restarts with --restart-stranded).
 */
async function settleLeftovers(repo: string, st: State, out: Out): Promise<void> {
  for (const j of listJobs(repo)) {
    const ses = j.running?.session;
    if (!j.running || !ses) continue;
    if (ses.ended) {
      out(`${j.id}  ${j.running.lane}: its session ended before Kitchen finished it; finishing now`);
      await finishLane(repo, j.id, st, out, j.running.key);
    } else {
      const e = await endGroup(ses);
      if (e === "ended") out(`${j.id}  ${j.running.lane}: ended the session a run before this one left (pid ${ses.pid}); it starts again`);
      if (e === "unconfirmed") out(`${j.id}  ${j.running.lane}: ${unconfirmed(ses.pid, "the session a run before this one left")}`);
    }
  }
}

/** A refused start is asked again once its job changed (it moved, or its lane opened or closed). */
const sigOf = (j: Job | undefined) => (j ? `${j.moves}|${j.running?.key ?? ""}` : "");

export async function schedule(repo: string, o: { maxUsd?: number; graceMs?: number; pollMs?: number }, out: Out): Promise<number> {
  const cfg = loadConfig(repo);
  const codex = cfg.agent.tool === "codex";
  const max = o.maxUsd ?? cfg.agent.max_usd;
  if (codex && max !== undefined)
    out(`kitchen run: Codex reports tokens, not dollars: no budget cap applies ($${max} ignored; the ledger keeps each lane's tokens)`);
  const st: State = { stopping: false, failed: false, spent: 0, reserved: 0, maxUsd: codex ? undefined : max, budgetOut: false, crashes: 0 };
  const stop = (sig?: NodeJS.Signals) => {
    // ADR 0046: Ctrl-C is the person stopping the run: Sous-chef leaves it stopped (kitchen run --stop marks it too).
    if (sig === "SIGINT" && !st.stopping) markStopped(repo);
    if (!st.stopping) out("kitchen run: stopping every lane (their jobs keep their state)");
    st.stopping = true;
  };
  // ADR 0029 §5: a closed terminal (SIGHUP) stops the run as Ctrl-C does; each session ends its own group on it.
  for (const x of SIGNALS) process.on(x, stop);
  const inflight = new Map<string, Promise<void>>();
  /** Starts refused in this run, with the job as it was: not asked again until it changes (it would loop). */
  const refused = new Map<string, string>();
  let spentSaid = false;
  try {
    await settleLeftovers(repo, st, out);
    let first = true;
    for (;;) {
      if (!st.stopping && !st.failed) {
        const plan = await next(repo, { restartStranded: first, by: "run" });
        first = false;
        for (const p of plan.prs) out(`pr  ${p}`);
        // ADR 0029 §6: a check's findings proposed again (under the proposals lock) on this plan.
        for (const p of plan.proposals) out(`inbox  ${p}`);
        // ADR 0033: checks filed again once their tooling merged, and merge checks tried again once their port freed.
        for (const l of plan.refiled) out(`check  ${l}`);
        for (const l of plan.merges) out(`merge  ${l}`);
        const jobs = new Map(listJobs(repo).map((j) => [j.id, j]));
        const todo = plan.start.filter((x) => !inflight.has(x.id) && refused.get(`${x.id}/${x.lane}`) !== sigOf(jobs.get(x.id)));
        // ADR 0030 §5: said once while the budget holds lanes back, and again once it held them back after freeing.
        const sayBroke = () => {
          if (spentSaid) return;
          spentSaid = true;
          out(
            st.budgetOut
              ? "kitchen run: a lane reached its share of the budget: nothing new starts; the lanes at work finish"
              : `kitchen run: budget left $${Math.max(0, left(st)).toFixed(2)} (of $${st.maxUsd?.toFixed(2)}) is below what a lane needs ($${floorOf(st).toFixed(2)}): nothing new starts; the lanes at work finish`,
          );
        };
        if (!broke(st)) spentSaid = false;
        else if (todo.length) sayBroke();
        let opened = 0;
        let fresh = 0;
        if (!broke(st) && todo.length) out(`wave: ${todo.map((x) => `${x.id} ${x.lane}${x.restart ? " (restart)" : ""}`).join(", ")}`);
        for (const [i, x] of (broke(st) ? [] : todo).entries()) {
          if (st.stopping || st.failed) break;
          if (broke(st)) {
            sayBroke();
            break;
          }
          let r: Awaited<ReturnType<typeof start>>;
          try {
            r = await start(repo, x.id, x.lane, { restart: x.restart, by: "run" });
          } catch (e) {
            st.failed = true;
            out(`kitchen run: kitchen job start ${x.id} ${x.lane} failed: ${errLine(e)}`);
            break;
          }
          if ("refused" in r || "parked" in r) {
            refused.set(`${x.id}/${x.lane}`, sigOf(findJob(repo, x.id)));
            fresh++;
            out("refused" in r ? `${x.id}  ${x.lane} not started: ${r.refused}` : r.parked);
            continue;
          }
          // Stopped while the lane opened: it stays open, and the next run restarts it.
          if (st.stopping) break;
          // ADR 0030 §5: the lane's share of what is left, split over the lanes still to start in this wave (intakes
          // too), held until its result; at least MIN_RESERVE_USD (the check above).
          const reserve = st.maxUsd !== undefined ? Math.max(floorOf(st), left(st) / Math.max(1, todo.length - i)) : undefined;
          st.reserved += reserve ?? 0;
          const started = r;
          inflight.set(
            x.id,
            lane(repo, cfg, started, st, { graceMs: o.graceMs, reserve }, out)
              .catch((e) => {
                st.failed = true;
                out(`kitchen run: ${x.id} ${x.lane}: ${errLine(e)}`);
              })
              .finally(() => inflight.delete(x.id)),
          );
          opened++;
        }
        if (!inflight.size) {
          if (st.failed) break;
          // ADR 0033: a merge check waiting for the app's fixed port: `kitchen job next` tries it again once the port is
          // free, so the run keeps planning while one waits.
          const portWait = [...jobs.values()].some((j) => j.stage === "ready" && j.mergeWait && !j.archived);
          if (plan.drained && !portWait) {
            for (const y of plan.you) out(`you  ${y.id}  ${y.stage}: ${y.why}`);
            out(plan.you.length ? "drained: what is left waits on you (kitchen status)" : "drained: nothing to do");
            break;
          }
          if (fresh && !opened) continue; // a refusal may have moved a job: plan again at once
          if (broke(st) || (!plan.running.length && !opened && !portWait)) {
            out("kitchen run: nothing more can start in this run (kitchen status says why)");
            break;
          }
          // Only lanes another orchestrator works on: look again shortly.
          await new Promise((res) => setTimeout(res, o.pollMs ?? POLL_MS));
          continue;
        }
      } else if (!inflight.size) break;
      // ADR 0030 §1: the first lane to end is finished, then the wave is planned again.
      await Promise.race(inflight.values());
    }
  } finally {
    for (const x of SIGNALS) process.off(x, stop);
  }
  if (st.spent) out(`kitchen run: $${st.spent.toFixed(2)} spent in this run`);
  return st.failed ? 1 : 0;
}
