# Clean lanes keep the provider

**Status.** Accepted, 2026-11-30, by the user ("ok start fixing everything"). Amends ADR 0039 (lanes start clean).

## Why

A reviewer who uses Kitchen at a company found the flaw in ADR 0039: a clean lane also drops the person's **model provider**.

- **Claude.** At a company, the provider and the sign-in often live in the user settings, `~/.claude/settings.json`: an `env` block with `ANTHROPIC_BASE_URL` (a gateway), `CLAUDE_CODE_USE_BEDROCK` or `CLAUDE_CODE_USE_VERTEX` with their `AWS_*` / `ANTHROPIC_*` variables, and helpers such as `apiKeyHelper`, `awsAuthRefresh` and `awsCredentialExport`. `--setting-sources project,local` skips that file, so a lane goes to Anthropic directly, or isn't signed in at all.
- **Codex.** A launcher selects a profile (`profile`, `profiles`, `model_provider`, `model_providers.<name>`) in `$CODEX_HOME/config.toml`. `--ignore-user-config` drops the whole file, provider included.

`agent.personal_setup: true` works around it, but brings back every plugin and MCP server: exactly what ADR 0039 took out.

## Decision

1. **Claude: the provider part of the user settings comes back, nothing else.** Kitchen reads `settings.json` in `$CLAUDE_CONFIG_DIR` (default `~/.claude`) for each clean lane and collect's triage, and keeps only:
   - the whole `env` block. That is where Claude Code's providers live (the base URL, Bedrock, Vertex, their regions and keys), and Kitchen can't tell a provider variable from another one reliably. It goes in the session's environment, for the variables Kitchen's own environment leaves unset: a variable the person exported where they run Kitchen wins (a guard such as a closed port, a gateway for today), though Claude Code itself would let the settings win. Kitchen's token scrub (`GH_TOKEN`, …) runs after it, so a token there is still taken out. Not on the command line: the block can hold a key, and argv shows in `ps` and in `kitchen run --print`.
   - `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, passed as `--settings '<json>'`. `--settings` still applies when `--setting-sources project,local` skips the user settings (seen on this machine).

   Nothing else: no hooks, plugins, permissions, `model` (Kitchen passes `--model`). A missing or broken file means no `--settings` and nothing added; it never fails a lane.
2. **Codex: `config.toml` stays; its personal extras are turned off.** No more `--ignore-user-config`, so the person's provider, profile and sign-in settings apply (an `agent.command` such as `["codex", "-p", "work"]` keeps working). Kitchen reads the file's names and adds, after its own `-c` flags:
   - `-c mcp_servers={"<name>"={enabled=false},…}`: each MCP server off;
   - `-c plugins={"<name>"={enabled=false},…}`: each plugin off (plugins bring skills and MCP servers);
   - `-c notify=[]`: no notify command.

   Codex deep-merges `-c` into the file (`codex-rs/config/src/merge.rs`), so `mcp_servers={}` would clear nothing; each entry's own `enabled = false` does (`McpServerConfig.enabled`, `PluginConfig.enabled`). A `-c` key is split on every dot, so the names go in the value, as quoted TOML keys: any name works. Kitchen reads only table headers and keys (a small reader, no TOML dependency; `kitchen models` reads the provider list with it too).

   An `enabled = false` for a server Codex doesn't load is an entry without a transport, and Codex refuses the whole config. So Kitchen reads the `config.toml` the lane's codex reads: `CODEX_HOME` from an `env CODEX_HOME=… codex` prefix of `agent.command`, else Kitchen's own; and none when `agent.command` passes `--ignore-user-config` (nothing turned off by name then).
3. **Every codex lane pins what `config.toml` must not change** (clean or `personal_setup`: a safety pin, not a cleanliness one). With the file back, its `[sandbox_workspace_write]` and `[shell_environment_policy]` apply: under `--sandbox workspace-write` Codex takes `writable_roots` and `network_access` from the file (`derive_permission_profile` in `config_toml.rs`, the legacy workspace roots in `core/src/config`), so `writable_roots` holding the repo would let a lane write `.git/config` and `.git/hooks` (the escape ADR 0030 §2 closed), `network_access = true` gives every Build lane the network, and `set = { GH_TOKEN = … }` puts back a token Kitchen took out. So every codex lane gets:
   - `-c sandbox_workspace_write.writable_roots=[]` and `-c sandbox_workspace_write.network_access=<the lane's>` (true for QA and regress, false otherwise). An array or value replaces in the merge.
   - `shell_environment_policy`: `inherit="all"`, `ignore_default_excludes=true` (Codex's default), `exclude=[]`, `experimental_use_profile=false`, and `include_only=[<the names of the lane's env>]`. `set` is a table and can't be cleared by a merge, but `include_only` is applied after it (`protocol/src/shell_environment.rs`), so a command sees only what Kitchen gave the lane: a `set` can still change one of those variables, never add one, so never a scrubbed token. `kitchen run --print` shows `<the lane env's names>` there.
   - every profile's `features` with the subagent features off (#46): a profile's features win over the root's.

   What else the file could change, checked: `-s` wins over `sandbox_mode` (in the file or a profile) and selects the legacy permissions, so `[permissions]` and `default_permissions` don't apply; `codex exec` forces `approval_policy` to never; a profile has no `sandbox_workspace_write` or `shell_environment_policy` of its own.
4. **`kitchen doctor` names the provider, never a value.** The lanes row says, for example, "lanes start clean · provider from your settings: env ANTHROPIC_BASE_URL, apiKeyHelper", "· provider from your environment: CLAUDE_CODE_USE_BEDROCK" for one Kitchen's own environment sets, or "· Anthropic sign-in" when there is nothing; for Codex, "· codex config.toml kept (provider corp), 2 MCP servers and 14 plugins off". `kitchen run --print` shows `<sign-in helpers from your settings>` for the `--settings` value.
5. `agent.personal_setup: true` is unchanged: the person's whole setup, and none of the above but the pins of §3.

Seen on this machine against a closed port (no paid call): with a `settings.json` in a temp `CLAUDE_CONFIG_DIR` holding `env.ANTHROPIC_BASE_URL=http://127.0.0.1:9` and an `apiKeyHelper`, and no `ANTHROPIC_BASE_URL` in Kitchen's own environment, a lane started with 7 tools, no MCP servers, `apiKeySource: apiKeyHelper`, called the helper once and ended on `ECONNREFUSED`.

## Not chosen

- **`agent.personal_setup` as the answer:** it brings back every plugin and MCP server.
- **Picking provider variables out of `env` by name:** a list that is wrong the day a provider adds a variable; the block is the person's, and it's what Claude Code applies.
- **The `env` block in `--settings`:** a key in argv, readable in `ps` and printed by `kitchen run --print`.
- **A settings file Kitchen writes for the lane:** a copy of a key on disk, in a folder a repo might commit.
- **Codex: `shell_environment_policy.set={}` or an `exclude` of tokens:** `set` merges, and it runs after `exclude`.
- **Codex: `-c mcp_servers={}`, or a temp `CODEX_HOME` with a trimmed copy:** the first clears nothing (a deep merge); the second loses the sign-in in `CODEX_HOME` and copies a provider key.

## Left as it is

- Codex still loads the rest of `config.toml` (its `instructions`, `developer_instructions`, `hooks`) and the skills in `$CODEX_HOME/skills`. Hooks are the person's guards as much as their extras, and turning off a feature for everyone (`features.hooks=false`) would also turn off a repo's own hooks.
- A plugin that Codex turns on by default without an entry in `config.toml` isn't seen, so isn't turned off.
- Without `--ignore-user-config`, Codex trusts a project again when `config.toml` says so, and then loads the repo's own `.codex/config.toml`, MCP servers included. That is the project's settings, as the repo's `.claude/settings.json` is for Claude; Kitchen doesn't turn its servers off: an `enabled = false` for a server Codex hasn't loaded (an untrusted project) is an entry without a transport, and Codex refuses the whole config.
