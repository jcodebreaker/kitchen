// A lane session's command and env (ADR 0039: a clean session; ADR 0041: the person's provider), and the paths a
// codex Build lane's commit may write (ADR 0030 §2).
import fs from "node:fs";
import path from "node:path";
import { claudeBin, codexBin } from "../agents/find-bin.ts";
import { claudeLaneEnv, codexCleanArgs, codexPins, type LaneSetup, NO_SETUP, NO_SUBAGENT_FEATURES, readLaneSetup } from "../agents/provider.ts";
import { claudeScope } from "../agents/session.ts";
import { type Config, LANE_ROLES, modelFor } from "../config.ts";
import { git } from "../engine/git.ts";
import type { Started } from "../engine/jobs.ts";
import { scrubbedEnv } from "./env.ts";

/**
 * A lane's tools, the only ones its session has (ADR 0039, `--tools`): no Agent or Task (one agent per lane; it never
 * starts another), no Skill (a role's skills are quoted into its brief, ADR 0014, and the verify skill is read as files).
 */
export const LANE_TOOLS = ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "NotebookEdit"];
/** Refused outright: --allowedTools only pre-approves, so leaving Agent and Task out of it doesn't take them away. */
export const LANE_DENIED_TOOLS = ["Agent", "Task"];
/**
 * Codex's subagent tools, off: `multi_agent` is on by default (spawn_agent and the rest), `multi_agent_v2` brings them
 * back if a person's config.toml turns it on, and `enable_fanout` turns `multi_agent` back on
 * (codex-rs/features/src/lib.rs, normalize_dependencies). `-c` wins over config.toml.
 */
export const CODEX_NO_SUBAGENTS = NO_SUBAGENT_FEATURES.flatMap((f) => ["-c", `features.${f}=false`]);

/** The tool's argv prefix: agent.command, else the tool's binary. */
export const toolBin = (cfg: Config): string[] => cfg.agent.command ?? [cfg.agent.tool === "codex" ? codexBin() : claudeBin()];

/**
 * Pure: one lane session's argv. Claude: headless, every tool allowed up front (a headless session can't ask), the
 * guard hooks of the repo's .claude/settings.json on every call; it starts in the repo (`cwd` unused). It starts clean
 * (ADR 0039): only the lane's tools, the repo's settings, no MCP servers, user plugins or skills. Unless
 * agent.personal_setup. ADR 0041: it keeps the person's provider (`setup`, read by readLaneSetup): Claude, the sign-in
 * helpers of their user settings (`--settings`; their `env` goes in the session's env, laneEnv); Codex keeps their
 * config.toml (model_provider, profiles) with its MCP servers, plugins and notify turned off by `-c`; and on every
 * codex lane, personal_setup too, `codexPins` hold the sandbox's writable roots and network, the shell env (only
 * `envNames`, the lane env's names: default, laneEnv's) and every profile's subagent features.
 *
 * Codex: `exec --json` in the sandbox's workspace-write mode, rooted at the lane's checkout (`-C <cwd>`), plus each
 * `writable` dir as `--add-dir` ("Additional directories that should be writable alongside the primary workspace",
 * codex-rs/utils/cli/src/shared_options.rs). Never --dangerously-bypass-approvals-and-sandbox. `network`: the lane
 * drives the app on localhost, and workspace-write has the network off unless `sandbox_workspace_write.network_access`
 * says so (the `--config sandbox_workspace_write.network_access=…` the Codex SDK passes, sdk/typescript/src/exec.ts).
 */
export function laneCommand(
  cfg: Config,
  s: Pick<Started, "model" | "prompt">,
  o: { cwd: string; writable?: string[]; network?: boolean; bin?: string[]; budget?: number; setup?: LaneSetup; envNames?: string[] },
): string[] {
  const bin = o.bin ?? toolBin(cfg);
  const setup = o.setup ?? NO_SETUP;
  const envNames = o.envNames ?? Object.keys(laneEnv(cfg, setup));
  if (cfg.agent.tool === "codex")
    return [
      ...bin,
      "exec",
      "--json",
      "-m",
      s.model,
      "--sandbox",
      "workspace-write",
      "--skip-git-repo-check",
      ...CODEX_NO_SUBAGENTS,
      ...codexPins(setup.codex, { network: !!o.network, envNames }),
      ...(cfg.agent.personal_setup ? [] : codexCleanArgs(setup.codex)),
      "-C",
      o.cwd,
      ...(o.writable ?? []).flatMap((d) => ["--add-dir", d]),
      s.prompt,
    ];
  // ADR 0045: the prompt is the first user message on stdin, and stdin stays open for the person's live messages
  // (LiveInput); each one is replayed on stdout once the session reads it.
  return [
    ...bin,
    "-p",
    "--input-format",
    "stream-json",
    "--replay-user-messages",
    "--model",
    s.model,
    "--permission-mode",
    "acceptEdits",
    ...claudeScope(LANE_TOOLS, cfg.agent.personal_setup, setup.claude.settings),
    "--allowedTools",
    LANE_TOOLS.join(","),
    "--disallowedTools",
    LANE_DENIED_TOOLS.join(","),
    "--output-format",
    "stream-json",
    "--verbose",
    ...(o.budget !== undefined ? ["--max-budget-usd", o.budget.toFixed(2)] : []),
  ];
}

/**
 * Pure: what a Build lane's commit writes in the repo's git dir, and nothing more (ADR 0030 §2). The checkout is a git
 * worktree: its `.git` file points at `<common>/worktrees/<name>`, which workspace-write keeps read-only under the
 * root ("worktrees/submodules (file .git with gitdir pointer)", default_read_only_subpaths_for_writable_root in
 * codex-rs/protocol/src/permissions.rs). So the commit's own paths are writable roots of their own:
 * - `<gitdir>` (`<common>/worktrees/<name>`): the worktree's index, HEAD and its reflog, MERGE_HEAD of a catch-up;
 * - `<common>/objects`: the new objects;
 * - `<common>/refs/heads/kitchen` and `<common>/logs/refs/heads/kitchen`: the job branch's ref and reflog (git
 *   writes `<ref>.lock` beside the ref and renames it, so the folder, not the file).
 * Never the rest of `<common>`: config (core.hooksPath, core.fsmonitor), hooks/, packed-refs, other refs.
 * Both sandboxes let a narrower root win: macOS allows the union of every root's own rule
 * (build_seatbelt_access_policy, codex-rs/sandboxing/src/seatbelt.rs); Linux binds roots shallow to deep, each with
 * its read-only carve-outs, so a deeper root binds over the checkout's carve-out (create_filesystem_args,
 * codex-rs/linux-sandbox/src/bwrap.rs).
 */
export function commitRoots(common: string, gitDir: string, branch: string): string[] {
  const dir = path.posix.dirname(branch);
  const refs = dir === "." ? "" : dir;
  return [gitDir, path.join(common, "objects"), path.join(common, "refs", "heads", refs), path.join(common, "logs", "refs", "heads", refs)];
}

/** The Build checkout's commit roots, made to exist (a root must be there to be bound); [] outside a worktree. */
export async function commitRootsOf(cwd: string, branch: string): Promise<string[]> {
  const r = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir"], { allowFail: true });
  const [common, gitDir] = r.stdout.trim().split("\n");
  if (r.code || !common || !gitDir || common === gitDir) return [];
  const roots = commitRoots(common, gitDir, branch);
  for (const d of roots) fs.mkdirSync(d, { recursive: true });
  return roots;
}

/**
 * Pure (ADR 0041): a lane session's env. A clean claude lane gets the `env` block of the person's user settings, where
 * a provider lives (ANTHROPIC_BASE_URL, CLAUDE_CODE_USE_BEDROCK, …), for what Kitchen's own env leaves unset. Then the
 * tokens a lane never gets are taken out, those too.
 */
export const laneEnv = (cfg: Pick<Config, "agent">, setup: LaneSetup, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  scrubbedEnv(cfg.agent.tool === "claude" && !cfg.agent.personal_setup ? claudeLaneEnv(base, setup.claude) : base);

/**
 * For `--print`: each lane's command, the prompt left out, and two values said, not shown: the sign-in helpers
 * (commands of the person's) and the env names a codex lane's commands may see.
 */
export function laneCommands(cfg: Config, maxUsd?: number, setup: LaneSetup = readLaneSetup(process.env, cfg.agent.command)): string[] {
  return LANE_ROLES.map((r) => {
    const argv = laneCommand(
      cfg,
      { model: modelFor(cfg, r), prompt: "<prompt>" },
      { cwd: "<checkout>", writable: ["<job folder>", ...(r === "builder" ? ["<commit's git paths>"] : [])], network: r === "qa", budget: maxUsd, setup },
    ).map((a, i, all) =>
      all[i - 1] === "--settings"
        ? "<sign-in helpers from your settings>"
        : a.startsWith("shell_environment_policy.include_only=")
          ? "shell_environment_policy.include_only=<the lane env's names>"
          : a,
    );
    return `${r}: ${argv.join(" ")}`;
  });
}
