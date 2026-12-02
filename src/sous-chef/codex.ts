// ADR 0046 (Codex): Sous-chef on Codex. Codex has no live input on stdin: each batch of what the host hands over is
// one `codex exec --json` turn, the first on a new thread, the next ones `codex exec … resume <thread id> <prompt>`.
// The same role (as developer instructions), the same guard (hooks/guard-sous-chef.py as a PreToolUse hook on every
// shell command and patch), and a sandbox: workspace-write with the network on, writable where Sous-chef writes.
// Facts from the Codex source (codex-rs, read at da4c8ca57d):
// - exec/src/cli.rs: `resume [SESSION_ID] [PROMPT]`; `--sandbox`, `-C` and `--add-dir` are exec's own (before
//   `resume`); `--json`, `-m`, `-c`, `--skip-git-repo-check` and `--ephemeral` are global. exec/src/exec_events.rs:
//   `thread.started {thread_id}` (the id resume takes), `turn.completed {usage}` with the thread's running totals.
// - config/src/config_toml.rs `developer_instructions`: "inserted as a developer role message". Resume keeps the
//   one in the thread's history; passed again, it is what a compaction rebuilds from.
// - Hooks (hooks/src/engine/discovery.rs): a `-c hooks.<Event>=[…]` hook comes from the session-flags layer, whose
//   source path is `/<session-flags>/config.toml`. It runs only when trusted: `hooks.state."<path>:<event>:<group>:
//   <handler>".trusted_hash` equal to its hash (command_hook_hash: sha256 of the canonical JSON of {event_name,
//   matcher, hooks: [the handler, timeout filled in]}). The session-flags layer's `hooks.state` counts
//   (hooks/src/config_rules.rs), so Kitchen trusts its own hook, and only it, for this session alone. An untrusted
//   hook is skipped without a word, so each fresh thread starts with a check turn (read-only, no network) and every
//   turn is checked after: a SessionStart hook, trusted the same way, writes a canary file.
// - PreToolUse (core/src/tools/registry.rs, hook_names.rs): shell commands report `Bash` with {command}, both
//   shell_command and unified exec's exec_command; apply_patch reports `apply_patch` (aliases Edit, Write) with the
//   patch text as {command}. write_stdin (a running shell fed more input) runs no hook: unified exec is off, so the
//   shell is shell_command. A deny is Claude's hookSpecificOutput (deny_unknown_fields: nothing else in it).
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findBin } from "../agents/find-bin.ts";
import { type CodexSetup, codexCleanArgs, codexPins, NO_SUBAGENT_FEATURES } from "../agents/provider.ts";

/**
 * Codex features Sous-chef's session holds, in every profile too. `hooks` on (its guard). Off: `unified_exec` (its
 * write_stdin types into a running shell with no PreToolUse), the zsh forks, code mode (tools called from a script),
 * apps, plugins, the browsers and computer use (tools that could merge a pull request with no shell command at all).
 */
export const SOUS_CHEF_CODEX_FEATURES: Record<string, boolean> = {
  hooks: true,
  unified_exec: false,
  shell_zsh_fork: false,
  unified_exec_zsh_fork: false,
  code_mode: false,
  code_mode_host: false,
  code_mode_only: false,
  apps: false,
  plugins: false,
  remote_plugin: false,
  in_app_browser: false,
  browser_use: false,
  browser_use_external: false,
  computer_use: false,
};

/** The PreToolUse matcher: shell commands and patches (pipe-separated names match exactly, aliases included). */
export const GUARD_MATCHER = "Bash|apply_patch|Edit|Write";
/** The canary's matcher: a fresh thread and a resumed one (SessionStart's sources). */
export const CANARY_MATCHER = "startup|resume";
export const HOOK_TIMEOUT_S = 30;
/** Where Codex says the `-c` layer lives, in a hook's trust key. */
export const SESSION_FLAGS_SOURCE = "/<session-flags>/config.toml";

const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
/** A TOML basic string (JSON's escapes are TOML's). */
const toml = (s: string) => JSON.stringify(s);

/** Pure: Codex's trust hash of one command hook (codex-rs/hooks/src/engine/discovery.rs command_hook_hash). */
export function hookHash(event: string, matcher: string, command: string, timeout = HOOK_TIMEOUT_S): string {
  // Canonical JSON: keys sorted at every level, compact (config/src/fingerprint.rs version_for_toml).
  const identity = { event_name: event, hooks: [{ async: false, command, timeout, type: "command" }], matcher };
  return `sha256:${crypto.createHash("sha256").update(JSON.stringify(identity), "utf8").digest("hex")}`;
}

/** Pure: the hook commands: the guard on each tool call, the canary at each session start. */
export const hookCommands = (guard: string, canary: string) => ({
  guard: `python3 ${sh(guard)}`,
  canary: `python3 ${sh(guard)} --canary ${sh(canary)}`,
});

/** Pure: the `-c` overrides that set and trust the two hooks, for this session only. */
export function hookArgs(guard: string, canary: string): string[] {
  const c = hookCommands(guard, canary);
  const group = (matcher: string, command: string) =>
    `[{matcher=${toml(matcher)},hooks=[{type="command",command=${toml(command)},timeout=${HOOK_TIMEOUT_S}}]}]`;
  const trust = [
    [`${SESSION_FLAGS_SOURCE}:pre_tool_use:0:0`, hookHash("pre_tool_use", GUARD_MATCHER, c.guard)],
    [`${SESSION_FLAGS_SOURCE}:session_start:0:0`, hookHash("session_start", CANARY_MATCHER, c.canary)],
  ];
  return [
    "-c",
    `hooks.PreToolUse=${group(GUARD_MATCHER, c.guard)}`,
    "-c",
    `hooks.SessionStart=${group(CANARY_MATCHER, c.canary)}`,
    "-c",
    `hooks.state={${trust.map(([k, h]) => `${toml(k)}={enabled=true,trusted_hash=${toml(h)}}`).join(",")}}`,
  ];
}

/** One turn of Sous-chef's Codex session. `thread`: resume it; none: a new thread. `check`: the read-only check turn. */
export type CodexTurn = {
  bin: string[];
  model: string;
  role: string;
  prompt: string;
  cwd: string;
  writable: string[];
  guard: string;
  canary: string;
  setup: CodexSetup;
  envNames: string[];
  thread?: string;
  check?: boolean;
};

/**
 * Pure: a turn's argv. Never --dangerously-bypass-approvals-and-sandbox, never the hook-trust bypass: exec asks no
 * approval (it forces `never`), so the sandbox and the guard are what hold. The check turn is read-only with the
 * network off; every other turn is workspace-write with the network on, writable in `cwd` and each of `writable`.
 */
export function codexTurnCommand(t: CodexTurn): string[] {
  const features = Object.entries(SOUS_CHEF_CODEX_FEATURES).flatMap(([f, on]) => ["-c", `features.${f}=${on}`]);
  return [
    ...t.bin,
    "exec",
    "--json",
    "-m",
    t.model,
    "--sandbox",
    t.check ? "read-only" : "workspace-write",
    "--skip-git-repo-check",
    ...codexPins(t.setup, { network: !t.check, envNames: t.envNames, features: SOUS_CHEF_CODEX_FEATURES }),
    ...codexCleanArgs(t.setup),
    ...features,
    ...NO_SUBAGENT_FEATURES.flatMap((f) => ["-c", `features.${f}=false`]),
    ...hookArgs(t.guard, t.canary),
    "-c",
    `developer_instructions=${toml(t.role)}`,
    "-C",
    t.cwd,
    ...(t.check ? [] : t.writable.flatMap((d) => ["--add-dir", d])),
    ...(t.thread ? ["resume", t.thread] : []),
    t.prompt,
  ];
}

/** The check turn's prompt: nothing to do but answer. */
export const CHECK_PROMPT = "Kitchen is checking this session's setup before you start. Reply with the single word: ready. Run nothing.";

/** Pure: a thread's id from its `thread.started` line, or null. */
export function threadOf(line: string): string | null {
  try {
    const e = JSON.parse(line) as { type?: unknown; thread_id?: unknown };
    return e.type === "thread.started" && typeof e.thread_id === "string" && e.thread_id ? e.thread_id : null;
  } catch {
    return null;
  }
}

/**
 * Where Sous-chef's Codex sandbox lets it write, besides its working folder: Kitchen's folder in the home directory
 * (its own files, bug reports, the verbs' hand-over folder), each watched repo (a refine's glossary and ADRs; Codex
 * keeps their .git read-only), and when Kitchen runs from its checkout, that checkout and its git dirs (its fix
 * branches: Codex keeps a root's .git read-only unless it is a root of its own).
 */
export function writableRoots(o: { home: string; repos: string[]; source?: string }): string[] {
  const roots = [o.home, ...o.repos];
  if (o.source) {
    roots.push(o.source);
    const r = spawnSync("git", ["-C", o.source, "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir"], { encoding: "utf8" });
    if (r.status === 0) roots.push(...r.stdout.trim().split("\n").filter(Boolean));
  }
  // A root must be there to be bound (a repo since moved: left out).
  return [...new Set(roots.map((d) => path.resolve(d)))].filter((d) => fs.existsSync(d));
}

/**
 * The session's `kitchen`, `git` and `gh`, first on its PATH. Each asks the guard (`--argv`) before it runs, while
 * KITCHEN_SOUS_CHEF=1: a merge, a protected push or an orchestrator verb never runs, whichever way the command got
 * there. `git` and `gh` then run the real ones (found on PATH without this folder; none found: no shim).
 */
export function writeShims(bin: string, o: { node: string; cli: string; guard: string; path: string; tmp?: string }): void {
  const check = (name: string) =>
    `if [ "$KITCHEN_SOUS_CHEF" = 1 ]; then\n  why=$(python3 ${sh(o.guard)} --argv ${name} "$@") || { printf '%s\\n' "$why" >&2; exit 1; }\nfi\n`;
  fs.writeFileSync(path.join(bin, "kitchen"), `#!/bin/sh\n${check("kitchen")}exec ${sh(o.node)} ${sh(o.cli)} "$@"\n`, { mode: 0o755 });
  const rest = o.path
    .split(path.delimiter)
    .filter((d) => d && path.resolve(d) !== path.resolve(bin))
    .join(path.delimiter);
  for (const name of ["git", "gh"]) {
    const real = o.tmp ? findBin(name, rest, o.tmp) : findBin(name, rest);
    const file = path.join(bin, name);
    if (path.isAbsolute(real)) fs.writeFileSync(file, `#!/bin/sh\n${check(name)}exec ${sh(real)} "$@"\n`, { mode: 0o755 });
    else fs.rmSync(file, { force: true });
  }
}
