# Lanes start clean

**Status.** Accepted, 2026-11-30, by the user ("ok fix"). Amends ADR 0030 (one `claude -p` / `codex exec` per lane) and #46 (no subagents).

## Why

A lane session loads the person's whole personal setup. In a bench run on 2026-11-30, every `claude -p` lane started with:

- 94 tools, including Gmail (`send_message`, `trash_message`), Claude Docs, Mobbin, Inspo, a voice-call server, `Workflow`, `SendMessage`, `CronCreate`, `RemoteTrigger`;
- 7 MCP servers, 12 plugins (one, through its start-up hook, tells the agent to answer in a terse style), 173 skills and 14 agent types.

No lane called any of them. Tools that `--allowedTools` doesn't name need permission, and `claude -p` turns that request down. But:

- every call pays to load them;
- plugin hooks and skills change how the lane writes and works, so the bench measures the person's setup, not Kitchen;
- the same Kitchen behaves differently on another machine.

Codex has the same problem: `codex exec` loads `$CODEX_HOME/config.toml` (its MCP servers, its settings).

## Decision

1. **A lane loads only the project's settings and Kitchen's tools.** `claude -p` lanes, and the inbox triage session, get:
   - `--setting-sources project,local`: no user settings, so no user plugins, their hooks, skills or agents. The repo's `.claude/settings.json`, where Kitchen's guard hooks live, still loads.
   - `--strict-mcp-config` with no `--mcp-config`: no MCP servers.
   - `--tools <the lane's tools>`: only those exist. `Skill` is dropped from the lane tools; Kitchen quotes a role's skills into its brief (ADR 0014) and roles read the verify skill as files. `MultiEdit` and `TodoWrite` are dropped too: Claude Code 2.1.332 has no such built-ins, and `--tools` ignores a name it doesn't know without an error. A lane has Bash, Read, Edit, Write, Glob, Grep, NotebookEdit; triage has Bash, Read, Glob, Grep. `--disable-slash-commands` turns off the built-in skills.
   - `--allowedTools` and `--disallowedTools` stay as they are.

   Seen on this machine against a closed port (no API call): 7 tools, no MCP servers, only Claude Code's 4 built-in plugins, no skills, 5 built-in agent types.
2. **Codex lanes** get `--ignore-user-config`: no `config.toml`, while sign-in still uses `CODEX_HOME`.
3. **An opt-out for a setup Kitchen needs.** `agent.personal_setup: true` in kitchen.yaml keeps the person's settings, plugins and MCP servers, for someone whose sign-in or API endpoint lives in their user settings. Off by default. `--tools`, `--allowedTools` and `--disallowedTools` stay; `--tools` limits only the built-in tools, so the MCP servers' tools come back with it.
4. **`kitchen doctor` says which.** It reports "lanes start clean" or "lanes load your personal setup (agent.personal_setup)".

## Not chosen

- **`--bare`:** it also skips the repo's hooks, and Kitchen's guards are hooks.
- **A temp `HOME` per lane:** it loses the sign-in (keychain, `~/.claude.json`).
