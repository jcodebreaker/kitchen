// ADR 0029 §5: every agent session Kitchen starts (the `kitchen run` orchestrator, collect's triage, `kitchen models
// check`) runs here: in its own process group, its stdout read line by line. Once the stream sends its final line
// (claude's `{"type":"result"}`, codex exec's `turn.completed`/`turn.failed`), the session gets a grace to exit, then
// the group ends: SIGTERM, then SIGKILL. On close whatever is left of the group ends too, and so it does when Kitchen
// itself is stopped (SIGTERM, SIGINT, SIGHUP: a closed terminal); then Kitchen re-raises the signal and exits too, so
// Ctrl-C ends the whole command. Anything a lane agent started by hand (`npm run dev &`) goes with the group.
// ADR 0045: a Claude lane takes live input (LiveInput): a result ends a turn, not the session; the grace starts once
// its stdin closes. ADR 0046: Sous-chef's session keeps its stdin open for good (keepOpen): every event is a turn.
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { type Owner, ownerAlive, sameProcess } from "../lock.ts";

/**
 * Pure (ADR 0039): a `claude -p` session that sees only `tools`, the repo's own settings (`.claude/settings.json`, where
 * Kitchen's guard hooks live, and settings.local.json) and no MCP servers, user plugins, skills or slash commands.
 * `personal` (agent.personal_setup) keeps the person's setup; the tool list stays either way. `--tools` and
 * `--setting-sources` take several values: the caller keeps the prompt right after `-p` and a flag after these.
 * ADR 0041: `signIn`, the sign-in helpers of the person's user settings (apiKeyHelper, …), comes back through
 * `--settings`; their `env` block goes in the session's env (claudeLaneEnv), never on the command line.
 */
export const claudeScope = (tools: string[], personal: boolean, signIn: Record<string, string> = {}): string[] => [
  "--tools",
  tools.join(","),
  ...(personal ? [] : ["--setting-sources", "project,local", "--strict-mcp-config", "--disable-slash-commands"]),
  ...(personal || !Object.keys(signIn).length ? [] : ["--settings", JSON.stringify(signIn)]),
];

/** How long a session may live after its final line. */
export const SESSION_GRACE_MS = 10_000;
/** After SIGTERM, how long the group has before SIGKILL. */
export const KILL_AFTER_MS = 3_000;

/** Pure: a final line that says the session finished well (claude's result without is_error, subtype success). */
export function finalOk(line: string): boolean {
  try {
    const e = JSON.parse(line) as { type?: unknown; is_error?: unknown; subtype?: unknown };
    if (e.type === "turn.completed") return true;
    return e.type === "result" && e.is_error !== true && (e.subtype ?? "success") === "success";
  } catch {
    return false;
  }
}

/** Kitchen itself is stopped: a kill, Ctrl-C, a closed terminal. */
export const SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];

/** Signal the process group `pid` leads (0: is it there?); false when there is none. */
function signalGroup(pid: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    return false;
  }
}

/** Pure: the stream's final line (claude's result; codex exec --json's last turn event). */
export function finalLine(line: string): boolean {
  try {
    const t = (JSON.parse(line) as { type?: unknown }).type;
    return t === "result" || t === "turn.completed" || t === "turn.failed";
  } catch {
    return false;
  }
}

export type Session = { code: number; error?: string; pid?: number };

/**
 * ADR 0045: how long an idle live session (its turn ended) may stay silent with a message written to it and not read
 * before its stdin closes. Claude reads a queued message as soon as a turn ends (the spike: within the same second),
 * so a minute leaves room for a slow API start or a retry, and still ends a session whose message was lost.
 */
export const LIVE_STALL_MS = 60_000;

/** ADR 0045: the thread as a live session sees it: its unread messages (as it reads them), and that it read one. */
export type Mailbox = { unread(): { id: string; text: string }[]; read(id: string): unknown };

/** Pure: the text of a user line claude replays (`--replay-user-messages`), with its uuid; null for any other line. */
export function replayOf(line: string): { uuid?: string; text: string } | null {
  try {
    const e = JSON.parse(line) as { type?: unknown; isReplay?: unknown; uuid?: unknown; message?: { content?: unknown } };
    if (e.type !== "user" || e.isReplay !== true) return null;
    const c = e.message?.content;
    const text =
      typeof c === "string"
        ? c
        : Array.isArray(c)
          ? c.map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : "")).join("")
          : null;
    if (text === null) return null;
    return { ...(typeof e.uuid === "string" ? { uuid: e.uuid } : {}), text };
  } catch {
    return null;
  }
}

/**
 * ADR 0045: the stdin of a Claude session that takes live input (`--input-format stream-json --replay-user-messages`).
 * The brief is its first user message, and stdin stays open. Each unread message in its mailbox is written once; the
 * session reads it after its current step and replays it on stdout, and then it is `read`. Done: a result arrived and
 * nothing for it is unread (none left to write, none written and not yet replayed): stdin closes, and only then does
 * the session's grace start. A message still unread at a result is written, and starts one more turn. An error result
 * (a cap, a lost API) ends it whatever is unread: the next lane reads that.
 */
export class LiveInput {
  private stdin: NodeJS.WritableStream | null = null;
  /** ADR 0046: a session that lives on between messages (Sous-chef's): a result never closes its stdin. */
  private readonly keepOpen: boolean;
  /** Written and not yet replayed, by message id. */
  private readonly sent = new Map<string, { uuid: string; text: string }>();
  private readonly written = new Set<string>();
  /** A result ended the last turn, and no turn started since (nothing written, nothing read). */
  private idle = false;
  private readonly hooks: (() => void)[] = [];
  closed = false;
  private readonly first: string;
  private readonly box: Mailbox;
  private readonly stallMs: number;
  private stall: NodeJS.Timeout | undefined;
  constructor(first: string, box: Mailbox, o: { stallMs?: number; keepOpen?: boolean } = {}) {
    this.first = first;
    this.box = box;
    this.stallMs = o.stallMs ?? LIVE_STALL_MS;
    this.keepOpen = !!o.keepOpen;
  }

  /** Called once stdin is closed (done, an error result, or the session gone). */
  whenClosed(f: () => void): void {
    if (this.closed) f();
    else this.hooks.push(f);
  }

  attach(stdin: NodeJS.WritableStream): void {
    this.stdin = stdin;
    stdin.on("error", () => this.close());
    this.write(randomUUID(), this.first);
  }

  private write(uuid: string, text: string): boolean {
    if (!this.stdin || this.closed) return false;
    this.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: text }, uuid })}\n`);
    return true;
  }

  /** Writes what is unread and not yet written (the thread changed, or a turn ended); closes stdin when done. */
  deliver(): void {
    if (this.closed || !this.stdin) return;
    let fresh: { id: string; text: string }[] = [];
    try {
      fresh = this.box.unread().filter((m) => !this.written.has(m.id));
    } catch {}
    for (const m of fresh) {
      const uuid = randomUUID();
      if (!this.write(uuid, m.text)) return;
      this.written.add(m.id);
      this.sent.set(m.id, { uuid, text: m.text });
      this.idle = false;
    }
    // ADR 0046: a session that lives on (Sous-chef's) never closes for being idle, nor for a stalled line.
    if (this.keepOpen) return;
    if (this.idle && !this.sent.size) this.close();
    // Idle with a message written and not read: the session reads it at once as its next turn starts. Silence that
    // long means it never will (a line the CLI dropped): stdin closes, and the message waits for the next lane.
    else if (this.idle && !this.stall) this.stall = setTimeout(() => this.close(), this.stallMs);
  }

  /** Each stdout line: a replay marks its message read (and opens the turn that answers it); a result ends a turn. */
  line(l: string): void {
    clearTimeout(this.stall);
    this.stall = undefined;
    const r = replayOf(l);
    if (r) {
      const byUuid = [...this.sent].find(([, s]) => s.uuid === r.uuid);
      const hit = byUuid ?? [...this.sent].find(([, s]) => s.text.trim() === r.text.trim());
      if (hit) {
        // Read after a result, it starts a turn that lasts until that turn's own result.
        this.idle = false;
        this.sent.delete(hit[0]);
        void Promise.resolve()
          .then(() => this.box.read(hit[0]))
          .catch(() => {});
      }
      return;
    }
    if (!finalLine(l)) return;
    this.idle = true;
    if (!finalOk(l) && !this.keepOpen) this.close();
    else this.deliver();
  }

  close(): void {
    clearTimeout(this.stall);
    if (this.closed) return;
    this.closed = true;
    try {
      this.stdin?.end();
    } catch {}
    for (const f of this.hooks.splice(0)) f();
  }
}

export async function runAgentSession(
  argv: string[],
  o: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    /** Each stdout line, as it arrives. */
    onLine?: (line: string) => void;
    /** The raw stdout and stderr chunks (a stream log). */
    onStdout?: (d: Buffer) => void;
    onStderr?: (d: Buffer) => void;
    /** The session's pid, once it runs (before any output). */
    onStart?: (pid: number) => void;
    graceMs?: number;
    /** End the group this long after the start, final line or not (a one-shot request). */
    timeoutMs?: number;
    /** ADR 0045: live input on stdin (a Claude lane): its final line doesn't start the grace, its stdin closing does. */
    live?: LiveInput;
  },
): Promise<Session> {
  const grace = o.graceMs ?? SESSION_GRACE_MS;
  const live = o.live;
  const child = spawn(argv[0], argv.slice(1), {
    cwd: o.cwd,
    env: o.env ?? process.env,
    stdio: [live ? "pipe" : "ignore", "pipe", "pipe"],
    detached: true,
  }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
  const group = (sig: NodeJS.Signals | 0) => !!child.pid && signalGroup(child.pid, sig);
  let ending: Promise<void> | null = null;
  let ended = false;
  const end = () => {
    ending ??= (async () => {
      if (!group("SIGTERM")) return;
      ended = true;
      for (let t = 0; t < KILL_AFTER_MS && group(0); t += 100) await new Promise((r) => setTimeout(r, 100));
      group("SIGKILL");
    })();
    return ending;
  };
  let timer: NodeJS.Timeout | undefined;
  let final = false;
  let ok = false;
  const after = (ms: number) => {
    timer ??= setTimeout(end, ms);
  };
  const limit = o.timeoutMs ? setTimeout(end, o.timeoutMs) : undefined;
  if (child.pid) o.onStart?.(child.pid);
  // ADR 0045: a live session ends when its stdin closes (done, or an error result): the grace starts then.
  if (live && child.stdin) {
    live.whenClosed(() => after(grace));
    live.attach(child.stdin);
  }
  let buf = "";
  const line = (l: string) => {
    o.onLine?.(l);
    live?.line(l);
    if (finalLine(l)) {
      final = true;
      ok = finalOk(l);
      if (!live) after(grace);
    }
  };
  child.stdout.on("data", (d: Buffer) => {
    o.onStdout?.(d);
    buf += d.toString("utf8");
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      line(l);
    }
  });
  child.stderr.on("data", (d: Buffer) => o.onStderr?.(d));
  // Exited (or crashed) while something it started still holds the pipes: the same grace, then the group.
  child.on("exit", () => {
    live?.close();
    after(grace);
  });
  // Kitchen stopped: the group first, then Kitchen itself (the signal again, with the default handler).
  const stop = (sig: NodeJS.Signals) => {
    void end().then(() => {
      for (const x of SIGNALS) process.off(x, stop);
      process.kill(process.pid, sig);
    });
  };
  for (const x of SIGNALS) process.on(x, stop);
  const r = await new Promise<Session>((resolve) => {
    child.on("error", (e) => resolve({ code: 127, error: e.message }));
    child.on("close", (c) => resolve({ code: c ?? 1 }));
  });
  const killed = ended;
  if (buf) line(buf);
  clearTimeout(timer);
  clearTimeout(limit);
  for (const x of SIGNALS) process.off(x, stop);
  await end();
  // Ended by Kitchen after a final line that said it finished well: no failure. An error result stays non-zero.
  return { ...r, ...(final && ok && killed && r.code !== 0 && r.error === undefined ? { code: 0 } : {}), ...(child.pid ? { pid: child.pid } : {}) };
}

/**
 * ADR 0030: end a session's group from outside it (`kitchen run --stop`, `kitchen stop`, a gone run's lane) only while
 * the pid is positively that session (sameProcess: its stored start matches; never a bare pid, which may be reused).
 * SIGTERM now; the caller waits while the group lives, up to KILL_AFTER_MS, then SIGKILL. `ended`; `gone` (nothing to
 * end); `unconfirmed`: a live pid that may be it but can't be confirmed (a start an earlier Kitchen stored): left alone.
 */
export async function endGroup(s: Owner): Promise<"ended" | "gone" | "unconfirmed"> {
  if (!ownerAlive(s)) return "gone";
  if (!sameProcess(s)) return "unconfirmed";
  if (!signalGroup(s.pid, "SIGTERM")) return "gone";
  for (let t = 0; t < KILL_AFTER_MS && signalGroup(s.pid, 0); t += 100) await new Promise((r) => setTimeout(r, 100));
  signalGroup(s.pid, "SIGKILL");
  return "ended";
}
