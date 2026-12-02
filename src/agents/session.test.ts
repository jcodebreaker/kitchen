// ADR 0029 §5: an agent session in its own process group, ended after its final line, whatever it left running.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { addMessage, markRead, readMessages, unreadTo } from "../engine/messages.ts";
import { localStart, ownerAlive, processStart, sameProcess, unconfirmed } from "../lock.ts";
import { endGroup, finalLine, LiveInput, replayOf, runAgentSession } from "./session.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-session-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const agent = (name: string, body: string) => {
  const p = path.join(root, name);
  fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return p;
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("the final line: claude's result, codex exec's turn events; nothing else", () => {
  assert.ok(finalLine('{"type":"result","result":"done"}'));
  assert.ok(finalLine('{"type":"turn.completed"}'));
  assert.ok(finalLine('{"type":"turn.failed"}'));
  assert.ok(!finalLine('{"type":"assistant"}'));
  assert.ok(!finalLine("result"));
});

test("a session that sends its result and doesn't exit is ended after the grace, with what it left running", async () => {
  // A lane agent's `npm run dev &` (the sleep in the background), then the result, and the session hangs on.
  const a = agent("hangs", `sleep 600 &\necho $! > "${root}/left.pid"\necho '{"type":"result","result":"done"}'\nsleep 600`);
  const lines: string[] = [];
  let pid = 0;
  const t0 = Date.now();
  const r = await runAgentSession([a], { cwd: root, graceMs: 300, onStart: (p) => (pid = p), onLine: (l) => lines.push(l) });
  assert.ok(Date.now() - t0 < 5000, "ended after the grace, not after the sleep");
  assert.deepEqual(lines, ['{"type":"result","result":"done"}']);
  assert.equal(r.code, 0, "it had finished: ending it is no failure");
  const left = Number(fs.readFileSync(path.join(root, "left.pid"), "utf8"));
  assert.ok(!alive(pid), "the session is gone");
  assert.ok(!alive(left), "and what it left running");
});

test("a session that exits leaves nothing behind; one that crashes keeps its exit code; a missing binary is an error", async () => {
  const a = agent("exits", `sleep 600 > /dev/null 2>&1 &\necho $! > "${root}/left2.pid"\nexit 3`);
  const r = await runAgentSession([a], { cwd: root, graceMs: 300 });
  assert.equal(r.code, 3);
  assert.ok(!alive(Number(fs.readFileSync(path.join(root, "left2.pid"), "utf8"))), "its background process went with it");
  const no = await runAgentSession([path.join(root, "nowhere")], { cwd: root });
  assert.equal(no.code, 127);
  assert.match(String(no.error), /ENOENT/);
});

test("a final result that says it failed stays a failure when the session is ended after the grace", async () => {
  const a = agent("fails", `echo '{"type":"result","is_error":true,"subtype":"error_max_turns"}'\nsleep 600`);
  const r = await runAgentSession([a], { cwd: root, graceMs: 200 });
  assert.notEqual(r.code, 0);
});

test("a closed terminal (SIGHUP) ends the session's group, then Kitchen itself", async () => {
  const { spawn } = await import("node:child_process");
  const a = agent("long", `sleep 600 &\necho $! > "${root}/hup.pid"\necho started\nsleep 600`);
  const driver = path.join(root, "driver.mts");
  fs.writeFileSync(
    driver,
    `import { runAgentSession } from ${JSON.stringify(path.resolve(import.meta.dirname, "session.ts"))};\nawait runAgentSession([${JSON.stringify(a)}], { cwd: ${JSON.stringify(root)}, onStart: (p) => console.log("agent " + p) });\nconsole.log("returned");\n`,
  );
  const tsx = path.resolve(import.meta.dirname, "..", "..", "node_modules", "tsx", "dist", "loader.mjs");
  const k = spawn(process.execPath, ["--import", tsx, driver], { stdio: ["ignore", "pipe", "inherit"] });
  let said = "";
  k.stdout.on("data", (d: Buffer) => {
    said += d.toString();
  });
  const pidFile = path.join(root, "hup.pid");
  for (let i = 0; i < 100 && !(fs.existsSync(pidFile) && /agent \d+/.test(said)); i++) await new Promise((r) => setTimeout(r, 100));
  const agentPid = Number(/agent (\d+)/.exec(said)?.[1]);
  const left = Number(fs.readFileSync(pidFile, "utf8"));
  k.kill("SIGHUP");
  const [code, sig] = await new Promise<[number | null, string | null]>((res) => k.on("exit", (c, s) => res([c, s])));
  assert.deepEqual([code, sig], [null, "SIGHUP"], "Kitchen exits on the signal, after the group");
  assert.ok(!said.includes("returned"), "it didn't carry on");
  assert.ok(!alive(agentPid) && !alive(left), "the session and what it left are gone");
});

test("ADR 0030: endGroup ends a group from outside and waits for it; never on a pid whose start is unknown", async () => {
  // A session that ignores SIGTERM: endGroup waits KILL_AFTER_MS, then SIGKILL, before it returns.
  const c = spawn("/bin/sh", ["-c", "trap '' TERM; sleep 600 & wait"], { detached: true, stdio: "ignore" });
  const pid = c.pid as number;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await endGroup({ pid, start: null }), "unconfirmed", "a bare pid may be reused: never killed");
  assert.ok(alive(pid));
  assert.equal(await endGroup({ pid, start: processStart(pid) }), "ended");
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!alive(pid), "gone when endGroup returns");
  assert.equal(await endGroup({ pid, start: "Mon Jan  1 00:00:07 2001" }), "gone");
});

test("ADR 0030: a kill needs a positive match: a start an earlier Kitchen stored in another locale keeps the session alive, said", async () => {
  // A lane session from before the upgrade: alive by ownerAlive's benefit of the doubt (its command names claude),
  // but its stored start (French, Tokyo time) can't be matched, so nothing kills it.
  const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "claude"], { detached: true, stdio: "ignore" });
  const pid = c.pid as number;
  await new Promise((r) => setTimeout(r, 300));
  const stored = localStart(pid, { ...process.env, LANG: "fr_FR.UTF-8", LC_ALL: "fr_FR.UTF-8", TZ: "Asia/Tokyo" }) as string;
  assert.ok(ownerAlive({ pid, start: stored }), "alive: never taken over or restarted");
  assert.ok(!sameProcess({ pid, start: stored }));
  assert.equal(await endGroup({ pid, start: stored }), "unconfirmed");
  assert.ok(alive(pid), "not killed");
  assert.equal(unconfirmed(pid, "Kitchen's run"), `can't confirm pid ${pid} is Kitchen's run: stop it yourself (kill ${pid})`);
  // Read in the caller's own locale (how an earlier Kitchen stored it on this machine): a positive match.
  assert.ok(sameProcess({ pid, start: localStart(pid) }));
  assert.equal(await endGroup({ pid, start: localStart(pid) }), "ended");
  assert.ok(!alive(pid));
});

// ADR 0045: a stand-in for `claude -p --input-format stream-json --replay-user-messages` (as the spike saw it): each
// user line is replayed when read; one read while a turn runs folds into it (replayed before its result), one read
// between turns starts a turn; one result per turn, with the session's running cost; it exits once stdin closes.
// ERROR: its result is an error. QUEUE: a line read mid-turn waits for the next turn instead (replayed after the
// result, as that turn starts). DROP: a line after the brief is never read. Each turn takes TURN_MS.
const LIVE_AGENT = `
import readline from "node:readline";
const ms = Number(process.env.TURN_MS ?? 300);
let busy = false, n = 0, total = 0;
const fold = [], queued = [];
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const replay = (m) => out({ type: "user", isReplay: true, uuid: m.uuid, message: m.message });
function turn(m) {
  busy = true;
  n++;
  replay(m);
  out({ type: "assistant", message: { content: [{ type: "text", text: "turn " + n }] } });
  setTimeout(() => {
    for (const f of fold.splice(0)) replay(f);
    total += 0.01;
    out(process.env.ERROR ? { type: "result", subtype: "error_max_turns", is_error: true, total_cost_usd: total } : { type: "result", subtype: "success", total_cost_usd: total, result: "done " + n });
    busy = false;
    if (queued.length) turn(queued.shift());
  }, ms);
}
let lines = 0;
readline.createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (process.env.DROP && lines++) return;
  if (busy) (process.env.QUEUE ? queued : fold).push(m);
  else turn(m);
}).on("close", () => setTimeout(() => process.exit(0), 50));
`;
const liveAgent = path.join(root, "live-agent.mjs");
fs.writeFileSync(liveAgent, LIVE_AGENT);

/** A live session on the stand-in, its thread a real messages.jsonl that `onLine` may write to while it works. */
async function liveRun(o: {
  env?: NodeJS.ProcessEnv;
  onLine?: (l: string, live: LiveInput, dir: string) => void | Promise<void>;
  /** The thread watcher: deliver on every line, as its poll would at any moment. */
  poll?: boolean;
  stallMs?: number;
}) {
  const dir = fs.mkdtempSync(path.join(root, "job-"));
  const lines: string[] = [];
  const live: LiveInput = new LiveInput(
    "the brief",
    {
      unread: () => unreadTo(dir, "K").map((m) => ({ id: m.id, text: m.text })),
      read: (id) => markRead(dir, [id], "build agent", "live"),
    },
    { stallMs: o.stallMs },
  );
  const watch = o.poll ? setInterval(() => live.deliver(), 20) : undefined;
  const r = await runAgentSession([process.execPath, liveAgent], {
    cwd: root,
    graceMs: 100,
    env: { ...process.env, ...o.env },
    live,
    onLine: (l) => {
      lines.push(l);
      void o.onLine?.(l, live, dir);
    },
  });
  clearInterval(watch);
  await new Promise((res) => setTimeout(res, 100)); // the last markRead
  return { r, lines, dir, results: lines.filter((l) => finalLine(l)) };
}
/** Once, at the first turn's first assistant line: a person's message to the session, `to` its key. */
const onceAtWork = (text: string, after?: (live: LiveInput) => void) => {
  let sent = false;
  return async (l: string, live: LiveInput, dir: string) => {
    if (sent || !l.includes('"assistant"')) return;
    sent = true;
    await addMessage(dir, { kind: "steer", text, to: "K" });
    after?.(live);
  };
};

test("ADR 0045: a result with an unread message keeps the lane open: the message starts a turn, its replay marks it read", async () => {
  // Sent while the first turn works and not delivered yet (the thread watcher hasn't looked): at the result it is.
  const run = await liveRun({ onLine: onceAtWork("What are you doing right now?") });
  const { r, lines, results } = run;
  assert.equal(results.length, 2, `two turns, the second for the message:\n${lines.join("\n")}`);
  assert.equal(r.code, 0, "it exited once stdin closed: not killed after the first result's grace (100 ms < a 300 ms turn)");
  assert.match(results[1], /"done 2"/, "the last words are the final turn's");
  const replays = lines.filter((l) => replayOf(l));
  assert.equal(replays.length, 2, "the brief and the message, each replayed once");
  assert.equal(replayOf(replays[1])?.text, "What are you doing right now?");
  const [m] = readMessages(run.dir);
  assert.deepEqual([m.status, m.by, m.via, m.to], ["read", "build agent", "live", "K"]);
});

test("ADR 0045: a message written mid-turn is read in that turn, whose result ends the session; with none, the first result does", async () => {
  // The watcher saw the thread change: it is written at once, and folds into the turn at work.
  const run = await liveRun({ onLine: onceAtWork("Keep the diff small", (live) => live.deliver()) });
  assert.equal(run.results.length, 1);
  assert.equal(run.r.code, 0);
  assert.equal(readMessages(run.dir)[0].status, "read");
  const quiet = await liveRun({});
  assert.equal(quiet.results.length, 1);
  assert.equal(quiet.r.code, 0);
});

test("ADR 0045: an error result ends a live session whatever is unread; that message waits for the next lane", async () => {
  const run = await liveRun({ env: { ERROR: "1" }, onLine: onceAtWork("And add a test") });
  assert.equal(run.results.length, 1);
  assert.equal(run.r.code, 0, "it exited by itself once stdin closed");
  assert.equal(readMessages(run.dir)[0].status, "sent", "never written: the next lane's brief quotes it");
});

test("ADR 0045: a message replayed after a result opens the next turn: the watcher's next look doesn't close stdin mid-turn", async () => {
  const run = await liveRun({ env: { QUEUE: "1" }, poll: true, onLine: onceAtWork("What are you doing?", (live) => live.deliver()) });
  assert.equal(run.results.length, 2, `the turn the message opened ran to its result:\n${run.lines.join("\n")}`);
  assert.match(run.results[1], /"done 2"/);
  assert.equal(readMessages(run.dir)[0].status, "read");
});

test("ADR 0045: a message written and never read ends the session after the stall wait; it waits for the next lane", async () => {
  const run = await liveRun({ env: { DROP: "1" }, stallMs: 300, onLine: onceAtWork("Are you there?", (live) => live.deliver()) });
  assert.equal(run.results.length, 1);
  assert.equal(run.r.code, 0, "stdin closed after the wait; it exited by itself");
  assert.equal(readMessages(run.dir)[0].status, "sent");
});
