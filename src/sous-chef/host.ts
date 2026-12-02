// ADR 0046: `kitchen sous-chef`, the long-lived process that hosts Sous-chef. One per machine, for every repo on the
// dashboard's list (~/.kitchen/repos.json). It runs one persistent headless Claude session on the strong model, fed
// through stdin with wave 1's LiveInput (kept open for good), prints what the session says to this terminal and
// forwards each line the person types. Every 30 s it looks at the repos (events.ts): each new event is appended to
// ~/.kitchen/events.jsonl and handed to the session as its own message. It writes a heartbeat on each look (status.ts),
// sends the reminders that are due (notify.ts), and when its session ends it starts a fresh one, primed with the last
// 50 events and the questions still open.
// On Codex (`--tool codex`) the session is one `codex exec` turn per batch of what waits (codex.ts), the same role,
// guard and messages; its Kitchen verbs run here, outside Codex's sandbox (broker.ts).
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { claudeBin, codexBin } from "../agents/find-bin.ts";
import { claudeLaneEnv, readLaneSetup } from "../agents/provider.ts";
import { finalLine, LiveInput, runAgentSession } from "../agents/session.ts";
import { DEFAULT_MODELS, type Tool } from "../config.ts";
import { readRepos } from "../dashboard/repos.ts";
import { markRead } from "../engine/messages.ts";
import { findJob, jobDirOf, writeAtomic } from "../engine/store.ts";
import { processStart, tryFileLock } from "../lock.ts";
import { SCRUBBED } from "../run/orchestrator.ts";
import { turnCost } from "../run/scheduler.ts";
import { codexTurnTokens } from "../run/stream.ts";
import { BROKER_ENV, runner, serve } from "./broker.ts";
import { CHECK_PROMPT, codexTurnCommand, threadOf, writableRoots, writeShims } from "./codex.ts";
import { appendEvents, detect, lastEvents, look, NOTHING_SEEN, openQuestions, type RepoLook, type Seen } from "./events.ts";
import { remind, tellPerson } from "./notify.ts";
import { eventMessage, KITCHEN_SOURCE, kitchenCheckout, primer, rolePrompt, sessionCommand, typedMessage } from "./session.ts";
import { bugsDir, logSaid, readBeat, type Spend, sousChefDir, sousChefStatus, spent, writeBeat } from "./status.ts";
import { ANSI, PLAIN, render } from "./terminal.ts";

type Out = (l: string) => void;
/** How often the host looks at the repos. */
export const TICK_MS = 30_000;
/** Its guard hook and its role, in this build's source. */
const GUARD = path.join(KITCHEN_SOURCE, "hooks", "guard-sous-chef.py");
const ROLE = path.join(KITCHEN_SOURCE, "roles", "sous-chef.md");

export async function sousChef(
  o: {
    model?: string;
    tool?: Tool;
    cli: string;
    tickMs?: number;
    bin?: string[];
    /** Between a session's end and the next (tests: shorter). */
    pauseMs?: number;
    /** What the person types (tests: a stream; else this terminal). */
    input?: NodeJS.ReadableStream;
    /** Codex: once it settles, Sous-chef stops after its current turn (tests; Ctrl-C stops it otherwise). */
    stop?: Promise<unknown>;
  },
  out: Out = (l) => console.log(l),
): Promise<number> {
  const tool: Tool = o.tool ?? "claude";
  const dir = sousChefDir();
  fs.mkdirSync(dir, { recursive: true });
  const lock = tryFileLock(path.join(dir, "host.lock"));
  if ("heldBy" in lock) {
    out(`Sous-chef is already running (pid ${lock.heldBy.pid}): its terminal is where it was started. ${sousChefStatus().text}`);
    return 1;
  }
  const tty = !!process.stdout.isTTY;
  const p = tty ? ANSI : PLAIN;
  const model = o.model ?? DEFAULT_MODELS[tool].strong;
  // The session's `kitchen` is this very build (whatever PATH says). On Codex, `kitchen`, `git` and `gh` ask the guard
  // first (codex.ts writeShims): a second wall behind its hook.
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  if (tool === "codex") writeShims(bin, { node: process.execPath, cli: o.cli, guard: GUARD, path: process.env.PATH ?? "" });
  else {
    fs.writeFileSync(path.join(bin, "kitchen"), `#!/bin/sh\nexec '${process.execPath}' '${o.cli}' "$@"\n`, { mode: 0o755 });
    for (const n of ["git", "gh"]) fs.rmSync(path.join(bin, n), { force: true });
  }
  fs.mkdirSync(bugsDir(), { recursive: true });
  const checkout = kitchenCheckout();
  const role = rolePrompt(fs.readFileSync(ROLE, "utf8"), { bugs: bugsDir(), source: KITCHEN_SOURCE, checkout });
  const setup = readLaneSetup(process.env);
  const argv = sessionCommand({ bin: o.bin ?? [claudeBin()], model, role, signIn: setup.claude.settings, guard: GUARD });
  const repos = () => readRepos().repos.map((r) => r.path);
  const broker = path.join(dir, "broker");
  const env = (): NodeJS.ProcessEnv => {
    const e = { ...(tool === "codex" ? process.env : claudeLaneEnv(process.env, setup.claude)) };
    for (const k of [...SCRUBBED, "KITCHEN_ORCHESTRATOR", "KITCHEN_JOB"]) delete e[k];
    return {
      ...e,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      KITCHEN_SOUS_CHEF: "1",
      // The guard: what it may write (its own folder, bug reports, a refine's glossary and ADRs, Kitchen's checkout).
      KITCHEN_SOUS_CHEF_WRITABLE: [path.dirname(dir), ...(checkout ? [KITCHEN_SOURCE] : [])].join(path.delimiter),
      KITCHEN_SOUS_CHEF_REPOS: repos().join(path.delimiter),
      ...(tool === "codex" ? { [BROKER_ENV]: broker } : {}),
    };
  };
  const cwd = checkout ? KITCHEN_SOURCE : dir;

  // What the session hasn't been handed yet: events and the person's lines (LiveInput writes them; their replay reads).
  let n = 0;
  let queue: { id: string; text: string; person?: true }[] = [];
  const box = { unread: () => queue, read: (id: string) => (queue = queue.filter((q) => q.id !== id)) };
  let live: LiveInput | null = null;

  let rl: readline.Interface | null = null;
  const say = (lines: string[]) => {
    if (!lines.length) return;
    if (rl && tty) {
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0);
    }
    for (const l of lines) out(l);
    if (rl && tty) rl.prompt(true);
  };

  // Spend, kept across sessions and restarts (the dashboard footer shows it; no limit, the person's choice).
  let spend: Spend | undefined = readBeat()?.spend;
  let tokens: Spend | undefined = readBeat()?.tokens;
  let sessionId: string | undefined;
  // Whether the session answers: its last turn, and since when something handed to it waits for a turn.
  let lastTurn: string | undefined;
  let waiting: string | undefined;
  let lastOutput: string | undefined;
  // Codex: a turn runs (what comes meanwhile waits for the next), since when something came during it, and the wake-up.
  let turning = false;
  let pending: string | undefined;
  let poke: (() => void) | undefined;
  const hand = (item: { id: string; text: string; person?: true }) => {
    queue.push(item);
    waiting ??= new Date().toISOString();
    if (turning) pending ??= new Date().toISOString();
    poke?.();
  };
  const beat = (count: number) =>
    writeBeat({
      pid: process.pid,
      start: processStart(process.pid),
      at: new Date().toISOString(),
      model,
      repos: count,
      spend: spend ?? spent(undefined, 0),
      ...(tokens ? { tokens } : {}),
      ...(sessionId ? { session: sessionId } : {}),
      ...(lastTurn ? { lastTurn } : {}),
      ...(waiting ? { waiting } : {}),
      ...(lastOutput ? { lastOutput } : {}),
    });

  const seenFile = path.join(dir, "seen.json");
  let first = !fs.existsSync(seenFile);
  let seen: Seen = NOTHING_SEEN;
  try {
    seen = JSON.parse(fs.readFileSync(seenFile, "utf8")) as Seen;
  } catch {}
  let looks: RepoLook[] = [];
  const tick = async () => {
    const rs = repos();
    looks = rs.flatMap((r) => {
      try {
        return [look(r)];
      } catch {
        return [];
      }
    });
    const d = detect(seen, looks, new Date(), first);
    first = false;
    seen = d.seen;
    // The events are kept before what was seen: a crash between the two says an event twice, never loses one.
    appendEvents(d.events);
    writeAtomic(seenFile, JSON.stringify(seen));
    for (const e of d.events) {
      say([p.dim(`· ${e.kind} · ${e.text}`)]);
      hand({ id: `e${++n}`, text: eventMessage(e) });
      // The person's answer to Sous-chef is handed over now: read, by Sous-chef.
      if (e.msg && e.job) await markRead(jobDirOf(e.repo, e.job), [e.msg], "sous-chef", "sous-chef").catch(() => {});
      // A job held without a move (its PR opened, a hold from before this check) is told here; once per wait.
      if (e.kind === "held" && e.job)
        try {
          tellPerson(e.repo, findJob(e.repo, e.job));
        } catch {}
    }
    for (const r of rs)
      try {
        say(remind(r).map((l) => p.dim(`· reminded the person: ${l}`)));
      } catch {}
    live?.deliver();
    beat(rs.length);
  };

  say([
    `${p.accent("✻ Sous-chef")} · ${tool === "codex" ? "Codex " : ""}${model} · watching ${repos().length} repo${repos().length === 1 ? "" : "s"}`,
    p.dim("I restart what's stuck, explain what failed, and ask you before anything risky. I never merge. Type to me any time; Ctrl-C stops me."),
    "",
  ]);
  await tick();
  const timer = setInterval(() => void tick().catch((e) => say([p.bad(`· look failed: ${(e as Error).message}`)])), o.tickMs ?? TICK_MS);

  if (o.input || process.stdin.isTTY || !process.stdin.readableEnded) {
    rl = readline.createInterface({ input: o.input ?? process.stdin, output: process.stdout, prompt: tty ? p.dim("> ") : "", terminal: tty });
    rl.on("line", (l) => {
      const t = l.trim();
      if (!t) return;
      logSaid(t);
      hand({ id: `p${++n}`, text: typedMessage(t), person: true });
      live?.deliver();
    });
    // Ctrl-C (and Ctrl-D in a terminal) stops Sous-chef: its session's group ends with it (runAgentSession).
    rl.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
    if (tty) {
      rl.on("close", () => process.kill(process.pid, "SIGINT"));
      rl.prompt();
    }
  }

  // One session at a time, for good: when it ends, a fresh one, primed (three ends in five minutes: stop and say so).
  const ends: number[] = [];
  /** A session (or a Codex turn) ended: true when that is the third in five minutes, said; else said, and a pause. */
  const ended = async (why: string, what: string): Promise<boolean> => {
    ends.push(Date.now());
    const recent = ends.filter((t) => Date.now() - t < 5 * 60_000);
    if (recent.length >= 3) {
      say([p.bad(`Sous-chef's session ended ${recent.length} times in five minutes (the last: ${why}). Stopping; start it again with kitchen sous-chef.`)]);
      return true;
    }
    say([p.dim(`· ${what} (${why}); ${what.startsWith("the turn") ? "trying again" : "starting a fresh one with the last events"}`)]);
    await new Promise((res) => setTimeout(res, o.pauseMs ?? 3_000));
    return false;
  };
  let code = 0;
  if (tool === "codex") {
    const verbs = serve(broker, runner({ guard: GUARD, cli: o.cli, env }));
    code = await codexSession();
    verbs.stop();
    clearInterval(timer);
    rl?.close();
    lock.release();
    return code;
  }
  for (;;) {
    // A fresh session reads the last events in its primer; only what the person typed is still to hand over.
    queue = queue.filter((q) => q.person);
    const li = new LiveInput(primer(repos(), lastEvents(50), openQuestions(looks)), box, { keepOpen: true });
    live = li;
    waiting ??= new Date().toISOString(); // its primer waits for its first turn
    let total = 0;
    let stderr = "";
    setImmediate(() => li.deliver());
    const r = await runAgentSession(argv, {
      cwd,
      env: env(),
      live: li,
      onStderr: (d) => {
        stderr = (stderr + d.toString()).slice(-2000);
      },
      onLine: (l) => {
        say(render(l, p));
        try {
          const e = JSON.parse(l) as { type?: string; subtype?: string; session_id?: string };
          if (e.type === "system" && e.subtype === "init" && e.session_id) sessionId = e.session_id;
        } catch {}
        lastOutput = new Date().toISOString();
        if (finalLine(l)) {
          lastTurn = new Date().toISOString();
          waiting = undefined;
        }
        const c = turnCost(l, total);
        if (c) {
          total = c.total;
          spend = spent(spend, c.add);
          beat(repos().length);
        }
      },
    });
    live = null;
    const why = stderr.trim().split("\n").pop() || r.error || `exit ${r.code}`;
    if (await ended(why, "the session ended")) {
      code = 1;
      break;
    }
  }
  clearInterval(timer);
  rl?.close();
  lock.release();
  return code;

  /**
   * Codex: one `codex exec` turn per batch of what waits, for good. A fresh thread starts with the check turn
   * (read-only, no network): unless Codex ran this session's hooks (the canary), Sous-chef stops before it does
   * anything. Then the primer, then each batch, resumed on that thread; every turn's canary is checked again. A turn
   * that fails is tried again on its thread with the same messages; one that never got a thread starts a fresh one.
   */
  async function codexSession(): Promise<number> {
    const canary = path.join(dir, "hooked");
    let thread: string | undefined;
    let primed = false;
    let verified = false; // the check turn found this session's hooks run
    let used = 0; // the thread's tokens so far (its turns report running totals)
    let stopped = false;
    void o.stop?.then(() => {
      stopped = true;
      poke?.();
    });
    for (;;) {
      const check = !verified;
      if (!check && primed) while (!queue.length && !stopped) await new Promise<void>((res) => (poke = res));
      if (stopped) return 0;
      poke = undefined;
      // A fresh thread reads the last events in its primer; only what the person typed is still to hand over.
      if (!primed) queue = queue.filter((q) => q.person);
      const batch = check ? [] : queue.splice(0);
      const prompt = check
        ? CHECK_PROMPT
        : [...(primed ? [] : [primer(repos(), lastEvents(50), openQuestions(looks))]), ...batch.map((b) => b.text)].join("\n\n");
      fs.rmSync(canary, { force: true });
      const argv = codexTurnCommand({
        bin: o.bin ?? [codexBin()],
        model,
        role,
        prompt,
        cwd,
        writable: writableRoots({ home: path.dirname(dir), repos: repos(), source: checkout ? KITCHEN_SOURCE : undefined }),
        guard: GUARD,
        canary,
        setup: setup.codex,
        envNames: Object.keys(env()),
        thread: check ? undefined : thread,
        check,
      });
      let done = false;
      let started = false;
      let stderr = "";
      let failed: string | undefined;
      turning = true;
      waiting ??= new Date().toISOString();
      const r = await runAgentSession(argv, {
        cwd,
        env: env(),
        onStderr: (d) => {
          stderr = (stderr + d.toString()).slice(-2000);
        },
        onLine: (l) => {
          if (!check) say(render(l, p));
          const t = threadOf(l);
          if (t) started = true;
          if (t && t !== thread) {
            thread = t;
            sessionId = t;
            used = 0;
          }
          lastOutput = new Date().toISOString();
          try {
            const e = JSON.parse(l) as { type?: string; error?: { message?: string } };
            if (e.type === "turn.completed") done = true;
            if (e.type === "turn.failed") failed = e.error?.message;
          } catch {}
          const c = codexTurnTokens(l, used);
          if (c) {
            used = c.total;
            tokens = spent(tokens, c.add);
            beat(repos().length);
          }
        },
      });
      turning = false;
      const hooked = fs.existsSync(canary);
      if (done && !hooked) {
        say([
          p.bad(
            "Codex didn't run Sous-chef's guard hook in this session, so Sous-chef stops rather than work unguarded. Kitchen trusts its hook for this session only (a hooks.state entry passed with -c); check that your Codex runs hooks (features.hooks, no managed-hooks-only requirement) and is recent enough, or use kitchen sous-chef without --tool codex.",
          ),
        ]);
        return 1;
      }
      if (done && !thread) {
        say([p.bad("Codex finished a turn without naming its thread (no thread.started), so Sous-chef can't go on with it. Stopping.")]);
        return 1;
      }
      if (done) {
        if (check) {
          verified = true;
          primed = false;
          continue;
        }
        primed = true;
        lastTurn = new Date().toISOString();
        waiting = queue.length ? (pending ?? new Date().toISOString()) : undefined;
        pending = undefined;
        beat(repos().length);
        continue;
      }
      // Not done: the same messages wait for the next try; a thread that never started is a fresh one (its events
      // are in the primer, so only the person's lines stay).
      pending = undefined;
      queue.unshift(...batch);
      // A resume that never named its thread can't go on with it (gone, or never recorded): a fresh one.
      if (!started) thread = undefined;
      if (!thread) {
        verified = false;
        primed = false;
        queue = queue.filter((q) => q.person);
      }
      const why = failed || stderr.trim().split("\n").pop() || r.error || `exit ${r.code}`;
      if (check && r.error) {
        say([p.bad(`Sous-chef can't start Codex (${why}). Install it (npm i -g @openai/codex) or set KITCHEN_CODEX_BIN.`)]);
        return 1;
      }
      if (await ended(why, thread ? "the turn failed" : "the session ended")) return 1;
    }
  }
}

/** `kitchen sous-chef --status`: its heartbeat, in one line. 0 while it watches, 3 when it doesn't. */
export function status(out: Out): number {
  const s = sousChefStatus();
  out(s.text);
  return s.running && s.responding ? 0 : 3;
}
