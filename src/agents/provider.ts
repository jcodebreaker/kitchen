// ADR 0041: a clean lane (ADR 0039) still reaches the person's model provider. Claude: the provider and sign-in keys
// of their user settings, and nothing else. Codex: their config.toml stays (model_provider, profiles), with its MCP
// servers, plugins and notify turned off.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The user-settings keys that say how Claude Code signs in, besides `env` (where providers live). */
export const CLAUDE_SIGN_IN_KEYS = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport"] as const;

/** What a clean claude lane keeps from the person's user settings: their `env` block and the sign-in helpers. */
export type ClaudeProvider = { env: Record<string, string>; settings: Record<string, string> };
/**
 * What Kitchen reads of the person's codex config.toml: what a clean lane turns off (MCP servers, plugins, notify),
 * the profiles whose features it pins, and the model and providers it keeps (doctor, `kitchen models`).
 * `ignored`: agent.command passes --ignore-user-config, so the file isn't Codex's and nothing is turned off by name.
 */
export type CodexSetup = {
  mcp: string[];
  plugins: string[];
  profiles: string[];
  notify: boolean;
  model?: string;
  provider?: string;
  profile?: string;
  providers: Record<string, { base_url?: string; env_key?: string; name?: string }>;
  ignored?: boolean;
};
/** The person's provider setup, read once per lane. */
export type LaneSetup = { claude: ClaudeProvider; codex: CodexSetup };

const noCodex = (): CodexSetup => ({ mcp: [], plugins: [], profiles: [], notify: false, providers: {} });
export const NO_SETUP: LaneSetup = { claude: { env: {}, settings: {} }, codex: noCodex() };

/** Pure: the provider and sign-in part of a parsed ~/.claude/settings.json. Anything else, or a bad shape: nothing. */
export function pickClaudeProvider(raw: unknown): ClaudeProvider {
  const out: ClaudeProvider = { env: {}, settings: {} };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const s = raw as Record<string, unknown>;
  if (s.env && typeof s.env === "object" && !Array.isArray(s.env))
    for (const [k, v] of Object.entries(s.env as Record<string, unknown>))
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out.env[k] = String(v);
  for (const k of CLAUDE_SIGN_IN_KEYS) if (typeof s[k] === "string" && s[k]) out.settings[k] = s[k] as string;
  return out;
}

/** Claude Code's user config dir: $CLAUDE_CONFIG_DIR, else ~/.claude. */
export const claudeConfigDir = (env: NodeJS.ProcessEnv = process.env) => env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
/** Codex's home: $CODEX_HOME, else ~/.codex. */
export const codexHome = (env: NodeJS.ProcessEnv = process.env) => env.CODEX_HOME || path.join(os.homedir(), ".codex");

/** The provider part of the person's Claude user settings. A missing or unreadable file: nothing, never a failure. */
export function readClaudeProvider(env: NodeJS.ProcessEnv = process.env): ClaudeProvider {
  try {
    return pickClaudeProvider(JSON.parse(fs.readFileSync(path.join(claudeConfigDir(env), "settings.json"), "utf8")));
  } catch {
    return pickClaudeProvider(null);
  }
}

/** Pure: one TOML key (`a."b.c".d`) as its parts, or null when it isn't one. */
function keyParts(s: string): string[] | null {
  const parts: string[] = [];
  let i = 0;
  const ws = () => {
    while (s[i] === " " || s[i] === "\t") i++;
  };
  for (;;) {
    ws();
    if (s[i] === '"') {
      const m = /^"(?:[^"\\]|\\.)*"/.exec(s.slice(i));
      if (!m) return null;
      try {
        parts.push(JSON.parse(m[0]) as string);
      } catch {
        parts.push(m[0].slice(1, -1));
      }
      i += m[0].length;
    } else if (s[i] === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return null;
      parts.push(s.slice(i + 1, end));
      i = end + 1;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i));
      if (!m) return null;
      parts.push(m[0]);
      i += m[0].length;
    }
    ws();
    if (i >= s.length) return parts;
    if (s[i] !== ".") return null;
    i++;
  }
}

/**
 * Pure: what Kitchen reads of a codex config.toml (CodexSetup). A small reader, not a TOML parser: table headers and
 * `key = ` lines, outside multi-line strings. It needs only names, and never a wrong one: Codex refuses a config with
 * an MCP server it can't start, so a whole `mcp_servers = { … }` written inline is left alone (those servers stay on).
 */
export function readCodexSetupText(text: string): CodexSetup {
  const mcp = new Set<string>();
  const plugins = new Set<string>();
  const profiles = new Set<string>();
  const out = noCodex();
  let table: string[] = [];
  let inString: string | null = null;
  const note = (p: string[], value: string) => {
    if (p.length >= 2 && p[0] === "mcp_servers") mcp.add(p[1]);
    if (p.length >= 2 && p[0] === "plugins") plugins.add(p[1]);
    if (p.length >= 2 && p[0] === "profiles") profiles.add(p[1]);
    if (p.length === 1 && p[0] === "notify") out.notify = true;
    const m = /^"([^"]*)"|^'([^']*)'/.exec(value);
    const str = m ? (m[1] ?? m[2]) : undefined;
    if (str === undefined) return;
    if (p.length === 1 && p[0] === "model") out.model = str;
    if (p.length === 1 && p[0] === "model_provider") out.provider = str;
    if (p.length === 1 && p[0] === "profile") out.profile = str;
    if (p.length === 3 && p[0] === "model_providers" && ["base_url", "env_key", "name"].includes(p[2]))
      out.providers[p[1]] = { ...out.providers[p[1]], [p[2]]: str };
  };
  for (const raw of text.split("\n")) {
    if (inString) {
      if (raw.includes(inString)) inString = null;
      continue;
    }
    const l = raw.trim();
    if (!l || l.startsWith("#")) continue;
    const h = /^\[\[?(.*?)\]\]?\s*(#.*)?$/.exec(l);
    if (h) {
      const t = keyParts(h[1]);
      if (!t) continue;
      table = t;
      note(table, "");
      continue;
    }
    const eq = l.search(/=(?![^"]*"[^"]*$)/);
    const k = eq > 0 ? keyParts(l.slice(0, eq)) : null;
    if (!k) continue;
    const value = l.slice(eq + 1).trim();
    for (const q of ['"""', "'''"]) if (value.startsWith(q) && value.indexOf(q, 3) < 0) inString = q;
    note([...table, ...k], value);
  }
  out.mcp = [...mcp];
  out.plugins = [...plugins];
  out.profiles = [...profiles];
  return out;
}

/** Pure: the CODEX_HOME a lane's codex uses: an `env CODEX_HOME=…` prefix of agent.command, else Kitchen's own. */
export function codexHomeFor(command: string[] | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (command?.[0] && path.basename(command[0]) === "env")
    for (const a of command.slice(1)) {
      if (!a.includes("=")) break;
      if (a.startsWith("CODEX_HOME=")) return a.slice("CODEX_HOME=".length);
    }
  return codexHome(env);
}

/** The config.toml a lane's codex reads. Missing or unreadable: nothing. agent.command with --ignore-user-config: none. */
export function readCodexSetup(env: NodeJS.ProcessEnv = process.env, command?: string[]): CodexSetup {
  if (command?.includes("--ignore-user-config")) return { ...noCodex(), ignored: true };
  try {
    return readCodexSetupText(fs.readFileSync(path.join(codexHomeFor(command, env), "config.toml"), "utf8"));
  } catch {
    return noCodex();
  }
}

/** The person's setup, for a lane of either tool. `command`: agent.command, the codex a lane really runs. */
export const readLaneSetup = (env: NodeJS.ProcessEnv = process.env, command?: string[]): LaneSetup => ({
  claude: readClaudeProvider(env),
  codex: readCodexSetup(env, command),
});

/** Pure: a TOML inline table that sets `body` in each name's table (keys quoted: any name works). */
const each = (names: string[], body: string) => `{${names.map((n) => `${JSON.stringify(n)}=${body}`).join(",")}}`;

/** The features that start a subagent (#46): off, in every profile too (a profile's features win over the root's). */
export const NO_SUBAGENT_FEATURES = ["multi_agent", "multi_agent_v2", "enable_fanout"];

/**
 * Pure: the `-c` overrides that turn off a clean codex lane's personal MCP servers, plugins and notify command. Codex
 * deep-merges `-c` into config.toml (codex-rs/config/src/merge.rs), so `mcp_servers={}` would clear nothing; each
 * entry's own `enabled = false` does. A `-c` key is split on every dot, so the names go in the value, quoted.
 */
export function codexCleanArgs(c: CodexSetup): string[] {
  if (c.ignored) return [];
  return [
    ...(c.mcp.length ? ["-c", `mcp_servers=${each(c.mcp, "{enabled=false}")}`] : []),
    ...(c.plugins.length ? ["-c", `plugins=${each(c.plugins, "{enabled=false}")}`] : []),
    ...(c.notify ? ["-c", "notify=[]"] : []),
  ];
}

/**
 * Pure (ADR 0041 §3): what config.toml may never change for any codex lane, clean or personal_setup:
 * - `sandbox_workspace_write`: no extra `writable_roots` (the repo's .git/config and hooks/ stay read-only, ADR 0030
 *   §2) and the lane's own network (`network`: QA and regress drive the app on localhost). With `--sandbox` Codex
 *   takes both from that table (config_toml.rs derive_permission_profile, core config's legacy workspace roots).
 *   Arrays and values replace in the merge, so `[]` and `false` hold.
 * - `shell_environment_policy`: a command sees what Kitchen gave the lane. `include_only` is the lane env's names
 *   (`envNames`): it runs after `set` (protocol/src/shell_environment.rs), so a `set = { GH_TOKEN = … }` can't put a
 *   token back that Kitchen took out, while `set` can't be cleared (a table merges). `inherit = "all"`, no `exclude`,
 *   Codex's default `ignore_default_excludes = true` and no login-shell profile: Kitchen's env, as it is.
 * - every profile's subagent features off (#46): a profile's `features` win over the root's. `features`: more
 *   features each profile holds as given (Sous-chef's session, ADR 0046).
 */
export function codexPins(c: CodexSetup, o: { network: boolean; envNames: string[]; features?: Record<string, boolean> }): string[] {
  const valid = o.envNames.filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n)).sort();
  // An empty include_only means everything: never that.
  const names = valid.length ? valid : ["PATH"];
  const pinned = { ...Object.fromEntries(NO_SUBAGENT_FEATURES.map((f) => [f, false])), ...o.features };
  const off = `{features={${Object.entries(pinned)
    .map(([f, on]) => `${f}=${on}`)
    .join(",")}}}`;
  return [
    "-c",
    "sandbox_workspace_write.writable_roots=[]",
    "-c",
    `sandbox_workspace_write.network_access=${o.network}`,
    "-c",
    'shell_environment_policy.inherit="all"',
    "-c",
    "shell_environment_policy.ignore_default_excludes=true",
    "-c",
    "shell_environment_policy.exclude=[]",
    "-c",
    "shell_environment_policy.experimental_use_profile=false",
    "-c",
    `shell_environment_policy.include_only=${JSON.stringify(names)}`,
    ...(c.profiles.length && !c.ignored ? ["-c", `profiles=${each(c.profiles, off)}`] : []),
  ];
}

/**
 * Pure (ADR 0041): the env a clean claude lane starts with. The `env` of the person's settings fills what Kitchen's
 * own env leaves unset; a variable the person exported where they run Kitchen wins (a guard such as a closed port).
 */
export const claudeLaneEnv = (base: NodeJS.ProcessEnv, p: ClaudeProvider): NodeJS.ProcessEnv => ({ ...p.env, ...base });

/** The variables that pick Claude Code's provider when they're in Kitchen's own env. */
export const CLAUDE_PROVIDER_ENV = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

/** Pure: doctor's words for the provider a clean lane uses. Key names only, never a value. */
export function providerWords(tool: "claude" | "codex", s: LaneSetup, env: NodeJS.ProcessEnv = {}): string {
  if (tool === "codex") {
    if (s.codex.ignored) return "codex config.toml ignored (agent.command)";
    const off = [
      s.codex.mcp.length ? `${s.codex.mcp.length} MCP server${s.codex.mcp.length === 1 ? "" : "s"}` : "",
      s.codex.plugins.length ? `${s.codex.plugins.length} plugin${s.codex.plugins.length === 1 ? "" : "s"}` : "",
    ].filter(Boolean);
    const prov = [s.codex.provider && `provider ${s.codex.provider}`, s.codex.profile && `profile ${s.codex.profile}`].filter(Boolean).join(", ");
    return `codex config.toml kept${prov ? ` (${prov})` : ""}${off.length ? `, ${off.join(" and ")} off` : ""}`;
  }
  const shell = CLAUDE_PROVIDER_ENV.filter((k) => env[k]);
  const settings = [
    ...Object.keys(s.claude.env)
      .filter((k) => !env[k])
      .map((k) => `env ${k}`),
    ...Object.keys(s.claude.settings),
  ];
  const words = [
    shell.length ? `provider from your environment: ${shell.join(", ")}` : "",
    settings.length ? `provider from your settings: ${settings.join(", ")}` : "",
  ];
  return words.filter(Boolean).join("; ") || "Anthropic sign-in";
}
