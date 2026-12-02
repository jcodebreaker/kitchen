// ADR 0046 (Codex): Sous-chef on Codex with a stand-in codex (there is none on a test machine): its argv on a fresh
// thread and on resume, the thread it carries on, messages that come during a turn, its tokens and heartbeat, the
// refusal to start when Codex doesn't run its hooks; the guard on Codex's payloads; the shims; the verbs' hand-over.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, test } from "vitest";
import { forward, runner, serve } from "./broker.ts";
import { CHECK_PROMPT, codexTurnCommand, GUARD_MATCHER, HOOK_TIMEOUT_S, hookArgs, hookCommands, hookHash, threadOf, writeShims } from "./codex.ts";
import { sousChef } from "./host.ts";
import { readBeat, sousChefStatus } from "./status.ts";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-sous-codex-test-")));
const GUARD = path.resolve(import.meta.dirname, "..", "..", "hooks", "guard-sous-chef.py");
const CLI = path.resolve(import.meta.dirname, "..", "cli.ts");
const saved = { ...process.env };
beforeAll(() => {
  process.env.KITCHEN_HOME = path.join(root, "home");
  process.env.KITCHEN_NO_NOTIFY = "1";
  process.env.CODEX_HOME = path.join(root, "codex-home");
});
afterAll(() => {
  for (const k of ["KITCHEN_HOME", "KITCHEN_NO_NOTIFY", "CODEX_HOME"]) if (saved[k] === undefined) delete process.env[k];
  fs.rmSync(root, { recursive: true, force: true });
});

const setup = { mcp: [], plugins: [], profiles: [], notify: false, providers: {} };
const turn = (o: Partial<Parameters<typeof codexTurnCommand>[0]> = {}) =>
  codexTurnCommand({
    bin: ["codex"],
    model: "gpt-x",
    role: "You are Sous-chef.\nLine two with \"quotes\" and 'single'.",
    prompt: "p",
    cwd: "/k",
    writable: ["/h/.kitchen", "/r"],
    guard: "/k/hooks/guard-sous-chef.py",
    canary: "/h/.kitchen/sous-chef/hooked",
    setup,
    envNames: ["PATH", "KITCHEN_SOUS_CHEF"],
    ...o,
  });
const val = (argv: string[], key: string) => argv.find((a, i) => argv[i - 1] === "-c" && a.startsWith(`${key}=`))?.slice(key.length + 1);

test("a turn's argv: a fresh thread, a resume (exec's own flags before `resume`), the check turn read-only and offline", () => {
  const first = turn();
  assert.deepEqual(first.slice(0, 8), ["codex", "exec", "--json", "-m", "gpt-x", "--sandbox", "workspace-write", "--skip-git-repo-check"]);
  assert.equal(first.at(-1), "p");
  assert.ok(!first.includes("resume"));
  assert.ok(!first.some((a) => /dangerously|yolo|bypass/.test(a)), "never a bypass, of the sandbox or of hook trust");
  assert.equal(val(first, "sandbox_workspace_write.network_access"), "true");
  for (const [f, on] of [
    ["hooks", "true"],
    ["unified_exec", "false"],
    ["code_mode", "false"],
    ["apps", "false"],
    ["computer_use", "false"],
    ["multi_agent", "false"],
  ])
    assert.equal(val(first, `features.${f}`), on, f);
  assert.deepEqual(
    first.filter((_, i) => first[i - 1] === "--add-dir"),
    ["/h/.kitchen", "/r"],
  );
  assert.equal(JSON.parse(val(first, "developer_instructions") as string), "You are Sous-chef.\nLine two with \"quotes\" and 'single'.");

  const next = turn({ thread: "0199-thread", prompt: "an event" });
  const r = next.indexOf("resume");
  assert.deepEqual(next.slice(r), ["resume", "0199-thread", "an event"]);
  for (const f of ["--sandbox", "-C", "--add-dir"]) assert.ok(next.indexOf(f) < r, `${f} is exec's own: before resume`);

  const check = turn({ check: true, prompt: CHECK_PROMPT });
  assert.equal(check[check.indexOf("--sandbox") + 1], "read-only");
  assert.equal(val(check, "sandbox_workspace_write.network_access"), "false");
  assert.ok(!check.includes("--add-dir"));
  assert.deepEqual(
    hookArgs("/k/hooks/guard-sous-chef.py", "/h/.kitchen/sous-chef/hooked"),
    check.slice(check.findIndex((a) => a.startsWith("hooks.PreToolUse=")) - 1).slice(0, 6),
  );
});

test("the hooks: valid TOML, Codex's trust hash (checked against a canonical JSON of its own), keyed to the -c layer", () => {
  const args = hookArgs("/k/it's/guard.py", "/h/hooked");
  const c = hookCommands("/k/it's/guard.py", "/h/hooked");
  // Python's tomllib reads each value as Codex's -c does (`_x_ = <value>`), and its json computes the hash apart.
  const py = `
import hashlib, json, sys, tomllib
vals = json.loads(sys.argv[1]); c = json.loads(sys.argv[2])
out = {}
for v in vals:
    k, _, raw = v.partition("=")
    out[k] = tomllib.loads("_x_ = " + raw)["_x_"]
def h(event, matcher, command):
    ident = {"event_name": event, "matcher": matcher, "hooks": [{"type": "command", "command": command, "timeout": ${HOOK_TIMEOUT_S}, "async": False}]}
    return "sha256:" + hashlib.sha256(json.dumps(ident, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()
out["expect"] = {"pre": h("pre_tool_use", "${GUARD_MATCHER}", c["guard"]), "start": h("session_start", "startup|resume", c["canary"])}
print(json.dumps(out))`;
  const r = spawnSync("python3", ["-I", "-c", py, JSON.stringify(args.filter((_, i) => i % 2 === 1)), JSON.stringify(c)], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const t = JSON.parse(r.stdout);
  assert.deepEqual(t["hooks.PreToolUse"], [{ matcher: GUARD_MATCHER, hooks: [{ type: "command", command: c.guard, timeout: HOOK_TIMEOUT_S }] }]);
  assert.equal(t["hooks.SessionStart"][0].hooks[0].command, c.canary);
  assert.deepEqual(t["hooks.state"], {
    "/<session-flags>/config.toml:pre_tool_use:0:0": { enabled: true, trusted_hash: t.expect.pre },
    "/<session-flags>/config.toml:session_start:0:0": { enabled: true, trusted_hash: t.expect.start },
  });
  assert.equal(hookHash("pre_tool_use", GUARD_MATCHER, c.guard), t.expect.pre);
  assert.equal(threadOf('{"type":"thread.started","thread_id":"abc"}'), "abc");
  assert.equal(threadOf('{"type":"turn.started"}'), null);
});

/** The guard as Codex runs it: its PreToolUse payload on stdin (codex-rs/hooks/src/schema.rs). */
function codexHook(tool_name: string, command: string, env: Record<string, string> = {}) {
  const r = spawnSync("python3", [GUARD], {
    input: JSON.stringify({
      session_id: "s",
      turn_id: "t",
      transcript_path: null,
      cwd: root,
      hook_event_name: "PreToolUse",
      model: "m",
      permission_mode: "bypassPermissions",
      tool_name,
      tool_input: { command },
      tool_use_id: "call_1",
    }),
    encoding: "utf8",
    env: { PATH: process.env.PATH as string, ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}

test("the guard on Codex's payloads: Bash and apply_patch, denied in exactly the shape Codex accepts", () => {
  const repo = path.join(root, "watched");
  fs.mkdirSync(repo, { recursive: true });
  const env = { KITCHEN_SOUS_CHEF_REPOS: repo, KITCHEN_SOUS_CHEF_WRITABLE: path.join(root, "home") };
  const push = codexHook("Bash", "git push origin HEAD:main", env);
  // Codex's wire struct has deny_unknown_fields: hookSpecificOutput and its three keys, nothing more.
  assert.deepEqual(Object.keys(push), ["hookSpecificOutput"]);
  assert.deepEqual(Object.keys(push.hookSpecificOutput).sort(), ["hookEventName", "permissionDecision", "permissionDecisionReason"]);
  assert.equal(push.hookSpecificOutput.permissionDecision, "deny");
  assert.match(push.hookSpecificOutput.permissionDecisionReason, /never pushes to main/);
  assert.match(codexHook("Bash", "kitchen merge 4", env).hookSpecificOutput.permissionDecisionReason, /never merges/);
  assert.equal(codexHook("Bash", "kitchen status --repo /x", env), null);
  const patch = (file: string) => `*** Begin Patch\n*** Update File: ${file}\n@@\n-a\n+b\n*** End Patch`;
  assert.match(codexHook("apply_patch", patch(path.join(repo, "src", "app.js")), env).hookSpecificOutput.permissionDecisionReason, /doesn't edit project code/);
  assert.equal(codexHook("apply_patch", patch(path.join(repo, "GLOSSARY.md")), env), null);
  assert.equal(codexHook("apply_patch", patch(path.join(root, "home", "bugs", "x.md")), env), null);
  // A path relative to the turn's folder, a move, and a patch run through the shell.
  assert.ok(codexHook("apply_patch", "*** Begin Patch\n*** Add File: watched/src/new.js\n+x\n*** End Patch", env));
  assert.ok(
    codexHook(
      "apply_patch",
      `*** Begin Patch\n*** Update File: ${path.join(repo, "GLOSSARY.md")}\n*** Move to: ${path.join(repo, "a.js")}\n*** End Patch`,
      env,
    ),
  );
  assert.ok(codexHook("Bash", `apply_patch <<'EOF'\n${patch(path.join(repo, "src", "app.js"))}\nEOF`, env));
  // --canary writes its file; --argv checks one command line.
  const canary = path.join(root, "canary");
  assert.equal(spawnSync("python3", [GUARD, "--canary", canary], { input: "{}" }).status, 0);
  assert.ok(fs.existsSync(canary));
  const argv = (...a: string[]) =>
    spawnSync("python3", [GUARD, "--argv", ...a], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH as string, ...env } });
  assert.equal(argv("gh", "pr", "merge", "3").status, 1);
  assert.match(argv("kitchen", "run", "--repo", "/a b;c").stdout, /kitchen run --wake/);
  assert.equal(argv("kitchen", "run", "--wake", "--repo", "/a b;c").status, 0);
  assert.equal(argv("git", "push", "origin", "sous-chef/fix-x").status, 0);
});

test("the shims: kitchen, git and gh ask the guard first in Sous-chef's session, and run the real one otherwise", () => {
  const real = path.join(root, "real-bin");
  const bin = path.join(root, "shim-bin");
  fs.mkdirSync(real, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  for (const n of ["git", "gh"]) fs.writeFileSync(path.join(real, n), `#!/bin/sh\necho "real ${n} $*"\n`, { mode: 0o755 });
  const cli = path.join(root, "fake-cli.mjs");
  fs.writeFileSync(cli, 'console.log("kitchen " + process.argv.slice(2).join(" "));\n');
  writeShims(bin, { node: process.execPath, cli, guard: GUARD, path: [bin, real, process.env.PATH].join(path.delimiter), tmp: "/no-such-tmp" });
  const run = (name: string, args: string[], sous = true) =>
    spawnSync(path.join(bin, name), args, {
      cwd: root,
      encoding: "utf8",
      env: { PATH: [bin, real, process.env.PATH].join(path.delimiter), ...(sous ? { KITCHEN_SOUS_CHEF: "1" } : {}) },
    });
  for (const [n, a] of [
    ["git", ["push", "origin", "main"]],
    ["git", ["push", "--all", "origin"]],
    ["gh", ["pr", "merge", "12", "--squash"]],
    ["gh", ["api", "-X", "PUT", "repos/o/r/pulls/12/merge"]],
    ["kitchen", ["merge", "004"]],
    ["kitchen", ["job", "start", "004", "build"]],
    ["kitchen", ["run", "--repo", "/r"]],
  ] as [string, string[]][]) {
    const r = run(n, a);
    assert.equal(r.status, 1, `${n} ${a.join(" ")}`);
    assert.match(r.stderr, /Blocked by Kitchen/);
    assert.equal(r.stdout, "", "the real one never ran");
  }
  assert.equal(run("git", ["status"]).stdout.trim(), "real git status");
  assert.equal(run("git", ["push", "origin", "sous-chef/fix"]).stdout.trim(), "real git push origin sous-chef/fix");
  assert.equal(run("gh", ["pr", "create", "--fill"]).stdout.trim(), "real gh pr create --fill");
  assert.equal(run("kitchen", ["run", "--wake", "--repo", "/r"]).stdout.trim(), "kitchen run --wake --repo /r");
  assert.equal(run("git", ["push", "origin", "main"], false).stdout.trim(), "real git push origin main", "outside Sous-chef's session: as is");
});

test("the verbs' hand-over: the host runs what the session's kitchen asks, refuses what the guard refuses, and says when it's gone", async () => {
  const dir = path.join(root, "broker");
  const cli = path.join(root, "fake-cli-cwd.mjs");
  fs.writeFileSync(cli, 'console.log(process.argv.slice(2).join(" ") + " in " + process.cwd()); process.exitCode = 3;\n');
  const host = serve(dir, runner({ guard: GUARD, cli, env: () => ({ PATH: process.env.PATH as string, KITCHEN_SOUS_CHEF: "1" }) }));
  try {
    let said = "";
    assert.equal(await forward(dir, ["job", "restart", "004"], { write: (s) => (said += s) }), 3);
    assert.equal(said.trim(), `job restart 004 in ${process.cwd()}`);
    said = "";
    assert.equal(await forward(dir, ["merge", "004"], { write: (s) => (said += s) }), 1);
    assert.match(said, /Sous-chef never merges/);
  } finally {
    host.stop();
    await host.idle();
  }
  let said = "";
  assert.equal(await forward(dir, ["status"], { takeMs: 300, write: (s) => (said += s) }), 1);
  assert.match(said, /host didn't take this command/);
});

/** A stand-in for codex exec: logs its argv, plays its plan's turn (hooks run as Codex runs them), JSONL on stdout. */
function fakeCodex(plan: Record<string, unknown>[]) {
  const dir = fs.mkdtempSync(path.join(root, "fake-codex-"));
  const log = path.join(dir, "argv.jsonl");
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan));
  const bin = path.join(dir, "codex");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import fs from "node:fs";
import { spawnSync } from "node:child_process";
const argv = process.argv.slice(2);
const log = ${JSON.stringify(log)};
const n = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\\n").filter(Boolean).length : 0;
fs.appendFileSync(log, JSON.stringify(argv) + "\\n");
const plan = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, "plan.json"))}, "utf8"))[n];
if (!plan) process.exit(1);
const hook = (event) => { const a = argv.find((x) => x.startsWith("hooks." + event + "=")); const m = a && /command=("(?:[^"\\\\]|\\\\.)*")/.exec(a); return m ? JSON.parse(m[1]) : null; };
const emit = (o) => console.log(JSON.stringify(o));
const r = argv.indexOf("resume");
const thread = r >= 0 ? argv[r + 1] : plan.thread;
const cwd = argv[argv.indexOf("-C") + 1];
if (thread) emit({ type: "thread.started", thread_id: thread });
if (plan.hooks !== false) spawnSync("/bin/sh", ["-c", hook("SessionStart")], { input: JSON.stringify({ hook_event_name: "SessionStart", source: r >= 0 ? "resume" : "startup", cwd }), cwd });
emit({ type: "turn.started" });
if (plan.waitFor) for (const end = Date.now() + 8000; !fs.existsSync(plan.waitFor) && Date.now() < end; ) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
if (plan.guard) {
  const h = spawnSync("/bin/sh", ["-c", hook("PreToolUse")], { cwd, encoding: "utf8", input: JSON.stringify({ session_id: thread, turn_id: "t1", transcript_path: null, cwd, hook_event_name: "PreToolUse", model: "m", permission_mode: "bypassPermissions", tool_name: "Bash", tool_input: { command: plan.guard }, tool_use_id: "call_1" }) });
  const why = h.stdout.trim() ? JSON.parse(h.stdout).hookSpecificOutput.permissionDecisionReason : "";
  emit({ type: "item.completed", item: { id: "item_0", type: "command_execution", command: plan.guard, aggregated_output: why ? "Command blocked by PreToolUse hook: " + why : "", exit_code: null, status: why ? "declined" : "completed" } });
}
if (plan.say) emit({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: plan.say } });
if (plan.fail) { emit({ type: "turn.failed", error: { message: plan.fail } }); process.exit(1); }
emit({ type: "turn.completed", usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, ...plan.usage } });
`,
    { mode: 0o755 },
  );
  const calls = () =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as string[])
      : [];
  return { bin, calls, release: path.join(dir, "release") };
}

const until = async (f: () => boolean, ms = 15_000) => {
  for (const end = Date.now() + ms; !f(); ) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};

test("Sous-chef on Codex: the check turn, the primer on its thread, a line typed during a turn in the next, tokens and heartbeat", async () => {
  const fake = fakeCodex([]);
  fs.writeFileSync(
    path.join(path.dirname(fake.bin), "plan.json"),
    JSON.stringify([
      { thread: "0199-T1", say: "ready", usage: { input_tokens: 100, output_tokens: 10 } },
      { say: "Hello, I'm watching.", usage: { input_tokens: 300, output_tokens: 30 }, waitFor: fake.release, guard: "git push origin main" },
      { say: "Looking at 004 now.", usage: { input_tokens: 500, output_tokens: 50 } },
    ]),
  );
  const input = new PassThrough();
  const said: string[] = [];
  let stop = () => {};
  const done = sousChef(
    { tool: "codex", model: "gpt-x", cli: CLI, bin: [fake.bin], tickMs: 60_000, pauseMs: 10, input, stop: new Promise<void>((r) => (stop = r)) },
    (l) => said.push(l),
  );
  await until(() => fake.calls().length === 2);
  input.write("please look at 004\n");
  const saidFile = path.join(root, "home", "sous-chef", "said.jsonl");
  await until(() => fs.existsSync(saidFile) && fs.readFileSync(saidFile, "utf8").includes("please look at 004"));
  fs.writeFileSync(fake.release, "");
  await until(() => said.some((l) => l.includes("Looking at 004 now.")));
  stop();
  assert.equal(await done, 0);

  const [check, primer, typed] = fake.calls();
  assert.equal(check.at(-1), CHECK_PROMPT);
  assert.equal(check[check.indexOf("--sandbox") + 1], "read-only");
  assert.ok(!check.includes("resume"));
  assert.deepEqual(primer.slice(primer.indexOf("resume"), -1), ["resume", "0199-T1"]);
  assert.equal(primer[primer.indexOf("--sandbox") + 1], "workspace-write");
  assert.match(primer.at(-1) as string, /^You are starting as Sous-chef in a fresh session/);
  assert.ok(primer.includes(path.join(root, "home")), "Kitchen's folder is writable");
  assert.equal(typed.at(-1), "The person, in your terminal:\nplease look at 004", "came during a turn: handed over in the next");
  assert.ok(said.some((l) => /Codex gpt-x/.test(l)));
  assert.ok(said.some((l) => l.includes("Hello, I'm watching.")));
  assert.ok(!said.some((l) => /\bready\b/.test(l)), "the check turn isn't said");
  assert.ok(
    said.some((l) => /Blocked by Kitchen: Sous-chef never pushes to main/.test(l)),
    "the hook command Kitchen passes runs the guard on Codex's payload",
  );
  const beat = readBeat();
  assert.equal(beat?.session, "0199-T1");
  assert.equal(beat?.tokens?.total, 550, "the thread's running totals, counted once");
  assert.equal(beat?.spend.total, 0);
  assert.ok(beat?.lastTurn);
  assert.equal(beat?.waiting, undefined);
  assert.match(sousChefStatus(Date.now(), () => true).text, /550 tokens today, 550 in all \(Codex\)/);
  // The session's kitchen, git and gh are the guarded shims.
  assert.match(fs.readFileSync(path.join(root, "home", "sous-chef", "bin", "kitchen"), "utf8"), /--argv kitchen/);
});

test("Sous-chef on Codex: a failed turn is tried again on its thread with the same messages", async () => {
  const fake = fakeCodex([{ thread: "0199-T2", say: "ready" }, { fail: "stream disconnected before completion" }, { say: "Back." }]);
  const said: string[] = [];
  let stop = () => {};
  const done = sousChef(
    { tool: "codex", cli: CLI, bin: [fake.bin], tickMs: 60_000, pauseMs: 10, input: new PassThrough(), stop: new Promise<void>((r) => (stop = r)) },
    (l) => said.push(l),
  );
  await until(() => said.some((l) => l.includes("Back.")));
  stop();
  assert.equal(await done, 0);
  const [, failed, again] = fake.calls();
  assert.deepEqual(again.slice(again.indexOf("resume")), failed.slice(failed.indexOf("resume")));
  assert.ok(said.some((l) => /the turn failed \(stream disconnected before completion\); trying again/.test(l)));
  assert.equal(failed[failed.indexOf("-m") + 1], "gpt-5.6-terra", "the strong codex tier by default");
});

test("Sous-chef on Codex refuses to start when Codex doesn't run its hooks: nothing past the check turn", async () => {
  const fake = fakeCodex([{ thread: "0199-T3", say: "ready", hooks: false }]);
  const said: string[] = [];
  assert.equal(await sousChef({ tool: "codex", cli: CLI, bin: [fake.bin], tickMs: 60_000, pauseMs: 10, input: new PassThrough() }, (l) => said.push(l)), 1);
  assert.equal(fake.calls().length, 1);
  assert.match(said.join("\n"), /didn't run Sous-chef's guard hook/);
});
