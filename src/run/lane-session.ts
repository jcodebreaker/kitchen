// One lane of `kitchen run` (ADR 0030): its agent session, the stream's log and cost, then `kitchen job finish`.
import fs from "node:fs";
import path from "node:path";
import { readLaneSetup } from "../agents/provider.ts";
import { finalLine, finalOk, LiveInput, runAgentSession } from "../agents/session.ts";
import type { Config } from "../config.ts";
import { finish, type Started } from "../engine/jobs.ts";
import { laneWords } from "../engine/lanes.ts";
import type { Lane, LaneSession } from "../engine/machine.ts";
import { liveText, markRead, unreadTo } from "../engine/messages.ts";
import { findJob, jobDirOf, roundDir, updateJob } from "../engine/store.ts";
import { appendLedger } from "../ledger/append.ts";
import { processStart } from "../lock.ts";
import { appDown } from "../qa/app.ts";
import { commitRootsOf, laneCommand, laneEnv } from "./lane-command.ts";
import type { Out } from "./orchestrator.ts";
import { type ApiError, apiErrorOf, apiLost, codexUsage, stamp, turnCost, workLine } from "./stream.ts";

/** ADR 0030 §1: lane sessions in a row that crashed (non-zero, no final line) before the run stops. */
export const MAX_CRASHES = 3;
/** Lanes that drive the job's app on localhost: their Codex sandbox gets the network. */
const APP_LANES: Lane[] = ["qa", "regress"];

/** ADR 0045: watch a job's thread (its folder, where messages.jsonl is renamed into place), and poll it every second. */
function watchThread(dir: string, poke: () => void): () => void {
  let w: fs.FSWatcher | null = null;
  try {
    w = fs.watch(dir, (_e, f) => {
      if (!f || String(f).startsWith("messages")) poke();
    });
    w.on("error", () => {});
  } catch {}
  const t = setInterval(poke, 1_000);
  return () => {
    w?.close();
    clearInterval(t);
  };
}

const lastOf = (s: string) =>
  s
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .pop() ?? "";
export const errLine = (e: unknown) => lastOf(e instanceof Error ? e.message : String(e));

/** The run's state, shared by the scheduler and its lanes. */
export type State = {
  stopping: boolean;
  /** Why nothing more starts (an error, a dead tool, crashes in a row), once said. */
  failed: boolean;
  spent: number;
  /** ADR 0030 §5: what the lanes at work may still spend (each one's reserve until its result line). */
  reserved: number;
  maxUsd?: number;
  /** A lane reached its share of the budget (claude's error_max_budget_usd): nothing new starts. */
  budgetOut: boolean;
  crashes: number;
};

/** One lane: its session, its log and cost, then `kitchen job finish`. `reserve`: its share of the budget. */
export async function lane(repo: string, cfg: Config, s: Started, st: State, o: { graceMs?: number; reserve?: number }, out: Out): Promise<void> {
  const job = findJob(repo, s.id);
  const key = s.key;
  const dir = jobDirOf(repo, job.id);
  fs.mkdirSync(roundDir(dir, job.round), { recursive: true });
  // The raw stream, appended (a lane that runs again in the round adds to it), and the Activity tab's copy.
  const log = fs.createWriteStream(path.join(roundDir(dir, job.round), `${s.lane}.jsonl`), { flags: "a" });
  const act = job.running?.stream ? fs.createWriteStream(path.join(dir, job.running.stream), { flags: "a" }) : null;
  // ADR 0030 §2: Codex runs in the lane's checkout; it writes the job folder, and a Build its commit's git paths.
  const codex = cfg.agent.tool === "codex";
  const writable = codex ? [dir, ...(s.lane === "build" ? await commitRootsOf(s.cwd, job.branch) : [])] : [];
  const setup = readLaneSetup(process.env, cfg.agent.command);
  const env = laneEnv(cfg, setup);
  // KITCHEN_JOB joins at the spawn below: a codex lane's commands see it too.
  const envNames = [...Object.keys(env), "KITCHEN_JOB"];
  const argv = laneCommand(cfg, s, { cwd: s.cwd, writable, network: APP_LANES.includes(s.lane), budget: o.reserve, setup, envNames });
  const setSession = (f: (x: LaneSession | undefined) => LaneSession) =>
    updateJob(repo, job.id, (j) => {
      if (j.running && j.running.key === key) j.running.session = f(j.running.session);
      return j;
    });
  let opened: Promise<unknown> = Promise.resolve();
  let paid = false;
  // ADR 0045: a Claude lane takes the person's messages to it while it works. The thread is the contract: a message
  // `to` this session is written to its stdin, and read once the session replays it. Codex has no live input: its
  // messages wait for the next lane's brief.
  const live = codex
    ? undefined
    : new LiveInput(s.prompt, {
        unread: () => unreadTo(dir, key).map((m) => ({ id: m.id, text: liveText(m.text, m.who) })),
        read: async (id) => {
          await markRead(dir, [id], `${s.lane} agent`, "live");
          out(`${job.id}  ${s.lane} agent read your message ${id}`);
        },
      });
  const unwatch = live ? watchThread(dir, () => live.deliver()) : () => {};
  live?.whenClosed(() => {
    unwatch();
    // From here a message to it waits for the next lane (the dashboard says so).
    opened = opened.then(() =>
      setSession((x) => {
        const y = { ...(x ?? { pid: 0, start: null }) };
        delete y.live;
        return y;
      }),
    );
  });
  try {
    return await session();
  } finally {
    live?.close();
    unwatch();
    // ADR 0030 §5: the reserve is given back whatever happened; a session cut off before its result (stopped,
    // crashed) spent all of it, as far as anyone knows.
    st.reserved -= o.reserve ?? 0;
    if (!paid) st.spent += o.reserve ?? 0;
  }
  async function session(): Promise<void> {
    let words: string | null = null;
    let subtype = "";
    let final = false;
    let ok = false;
    let worked = false;
    let lost: string | null = null;
    let apiErr: ApiError | null = null;
    let stderr = "";
    const tokens: Record<string, number> = {};
    /** ADR 0045: the session's running total so far, and its turns (one result each). */
    let cost = 0;
    let turns = 0;
    const r = await runAgentSession(argv, {
      cwd: codex ? s.cwd : repo,
      // ADR 0030 §2: the hooks bind a top-level lane session to its job from here.
      env: { ...env, KITCHEN_JOB: job.id },
      graceMs: o.graceMs,
      live,
      onStart: (pid) => {
        // The person stopped or removed the job between its lane opening and this start: the session ends at once.
        opened = setSession(() => ({ pid, start: processStart(pid), ...(live ? { live: true as const } : {}) })).then((j) => {
          if (j.running?.key !== key)
            try {
              process.kill(-pid, "SIGTERM");
            } catch {}
        });
        out(`${job.id}  ${s.lane} agent started (${s.model}, pid ${pid})`);
      },
      onStderr: (d) => {
        process.stderr.write(d);
        stderr = (stderr + d.toString()).slice(-4000);
      },
      onLine: (l) => {
        if (!l.trim()) return;
        log.write(`${l}\n`);
        act?.write(`${stamp(l)}\n`);
        words = laneWords(l) ?? words;
        worked ||= workLine(l);
        apiErr = apiErrorOf(l) ?? apiErr;
        lost = apiLost(l, apiErr) ?? lost;
        if (finalLine(l)) {
          final = true;
          ok = finalOk(l);
          subtype = String((JSON.parse(l) as { subtype?: unknown }).subtype ?? "");
        }
        for (const [k, v] of Object.entries(codexUsage(l) ?? {})) tokens[k] = (tokens[k] ?? 0) + v;
        // ADR 0045: every turn's cost counts (the run's budget, the ledger), each turn under its own key.
        const c = turnCost(l, cost);
        if (c) {
          paid = true;
          cost = c.total;
          turns++;
          st.spent += c.add;
          const k = turns === 1 ? `${key}/session` : `${key}/session/${turns}`;
          appendLedger(repo, { job: job.id, stage: s.lane, round: job.round, event: "session", key: k, usd: c.add });
        }
      },
    });
    // ADR 0030 §6: Codex's cost is tokens; the ledger keeps them (no dollars, so no budget).
    if (Object.keys(tokens).length)
      appendLedger(repo, { job: job.id, stage: s.lane, round: job.round, event: "session", key: `${key}/session`, detail: { tokens } });
    await opened;
    await Promise.all([new Promise((res) => log.end(res)), act ? new Promise((res) => act.end(res)) : null]);
    // ADR 0030 §3: the person stopped or removed the job (kitchen stop, remove), or ADR 0046 restarted its lane
    // (kitchen job restart): that ended the session, not the agent.
    const now = findJob(repo, job.id);
    if (now.running?.key !== key) {
      const why = now.agentRuns.find((x) => x.key === key)?.line;
      out(`${job.id}  ${s.lane} agent ${why?.startsWith("restarted") ? `${why}; the next wave starts it again` : "stopped by the person"}`);
      return;
    }
    if (r.error) {
      st.failed = true;
      out(`${job.id}  ${s.lane}: could not start ${argv[0]}: ${r.error}. The lane stays open; the next run starts it again. Nothing more started.`);
      return;
    }
    // Stopped: a session that had finished its work is finished by the next run; one cut off starts again.
    if (st.stopping && !final) {
      out(`${job.id}  ${s.lane} agent stopped (kitchen run --stop): the lane stays open, the next run starts it again`);
      return;
    }
    // ADR 0030 §5: the lane spent its reserve (claude's error_max_budget_usd): cut off, not failed. It stays open, no
    // try is spent, and nothing new starts.
    if (subtype === "error_max_budget_usd") {
      st.budgetOut = true;
      out(`${job.id}  ${s.lane} agent reached its share of the budget: the lane stays open (a run with more budget starts it again); nothing new starts`);
      return;
    }
    // ADR 0037: the API ended the session, whatever it did before: not the agent's doing. The lane stays open (its
    // checkout as it is), no try is spent, and nothing more starts. ADR 0029: its app doesn't outlive the session.
    if (lost !== null) {
      st.failed = true;
      await appDown(repo, job.id).catch(() => {});
      out(
        `kitchen run: ${job.id} ${s.lane}: lost the API (${lastOf(lost).slice(0, 300)}). Nothing more started; ${job.id} stays in ${s.lane}, the next run starts it again.`,
      );
      return;
    }
    // ADR 0030 §1: the tool itself failed (not logged in, a rate limit, a model it doesn't know, no network): the
    // agent did nothing, so the lane isn't the agent's to fail. It stays open, and the run stops before every other
    // job's lane burns its tries the same way.
    if (!worked && (r.code !== 0 || (final && !ok))) {
      st.failed = true;
      await appDown(repo, job.id).catch(() => {});
      const why = lastOf(words ?? "") || lastOf(stderr) || `exit ${r.code}`;
      out(
        `kitchen run: ${job.id} ${s.lane}: ${argv[0].split("/").pop()} ended before doing anything: ${why.slice(0, 300)}. Nothing more started; ${job.id} stays in ${s.lane}.`,
      );
      return;
    }
    await setSession((x) => ({ ...(x ?? { pid: r.pid ?? 0, start: null }), ended: new Date().toISOString() }));
    if (st.stopping) {
      out(`${job.id}  ${s.lane} agent had finished: the next run finishes its lane`);
      return;
    }
    // ADR 0029 §5: an error result keeps its non-zero code; finish still decides from the lane's files.
    if (words) out(`${job.id}  ${s.lane} agent${r.code !== 0 ? ` (exit ${r.code})` : ""}: ${lastOf(words).slice(0, 300)}`);
    else if (r.code !== 0) out(`${job.id}  ${s.lane} agent exited ${r.code} without a final line`);
    st.crashes = r.code !== 0 && !final ? st.crashes + 1 : 0;
    await finishLane(repo, job.id, st, out, key);
    if (st.crashes >= MAX_CRASHES && !st.failed) {
      st.failed = true;
      out(`kitchen run: ${st.crashes} lane sessions in a row crashed (the last: ${lastOf(stderr) || `exit ${r.code}`}). Nothing more started.`);
    }
  }
}

export async function finishLane(repo: string, id: string, st: State, out: Out, key?: string): Promise<void> {
  try {
    const f = await finish(repo, id, { key });
    out("refused" in f ? `${id}  refused: ${f.refused}` : f.line);
  } catch (e) {
    st.failed = true;
    out(`kitchen run: kitchen job finish ${id} failed: ${errLine(e)}`);
  }
}
