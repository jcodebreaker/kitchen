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
/** What a clean codex lane turns off in the person's config.toml, and the provider it keeps (for doctor). */
export type CodexSetup = { mcp: string[]; plugins: string[]; notify: boolean; provider?: string; profile?: string };
/** The person's provider setup, read once per lane. */
export type LaneSetup = { claude: ClaudeProvider; codex: CodexSetup };

export const NO_SETUP: LaneSetup = { claude: { env: {}, settings: {} }, codex: { mcp: [], plugins: [], notify: false } };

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
 * Pure: what a clean codex lane turns off in a config.toml (its MCP servers, its plugins, a `notify` command) and the
 * provider and profile it keeps. A small reader, not a TOML parser: table headers and `key = ` lines, outside
 * multi-line strings. It needs only names, and never a wrong one: Codex refuses a config with an MCP server it can't
 * start, so a whole `mcp_servers = { … }` written inline is left alone (those servers stay on).
 */
export function readCodexSetupText(text: string): CodexSetup {
  const mcp = new Set<string>();
  const plugins = new Set<string>();
  const out: CodexSetup = { mcp: [], plugins: [], notify: false };
  let table: string[] = [];
  let inString: string | null = null;
  const note = (p: string[], value: string) => {
    if (p.length >= 2 && p[0] === "mcp_servers") mcp.add(p[1]);
    if (p.length >= 2 && p[0] === "plugins") plugins.add(p[1]);
    if (p.length === 1 && p[0] === "notify") out.notify = true;
    const str = /^"([^"]*)"|^'([^']*)'/.exec(value);
    if (p.length === 1 && p[0] === "model_provider" && str) out.provider = str[1] ?? str[2];
    if (p.length === 1 && p[0] === "profile" && str) out.profile = str[1] ?? str[2];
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
  return out;
}

/** $CODEX_HOME/config.toml, read for a clean lane. Missing or unreadable: nothing to turn off. */
export function readCodexSetup(env: NodeJS.ProcessEnv = process.env): CodexSetup {
  try {
    return readCodexSetupText(fs.readFileSync(path.join(codexHome(env), "config.toml"), "utf8"));
  } catch {
    return { ...NO_SETUP.codex };
  }
}

/** The person's setup, for a clean lane of either tool. */
export const readLaneSetup = (env: NodeJS.ProcessEnv = process.env): LaneSetup => ({ claude: readClaudeProvider(env), codex: readCodexSetup(env) });

/** Pure: a TOML inline table that sets `enabled = false` on each name (keys quoted: any name works). */
const allOff = (names: string[]) => `{${names.map((n) => `${JSON.stringify(n)}={enabled=false}`).join(",")}}`;

/**
 * Pure: the `-c` overrides that turn off a clean codex lane's personal MCP servers, plugins and notify command. Codex
 * deep-merges `-c` into config.toml (codex-rs/config/src/merge.rs), so `mcp_servers={}` would clear nothing; each
 * entry's own `enabled = false` does. A `-c` key is split on every dot, so the names go in the value, quoted.
 */
export function codexCleanArgs(c: CodexSetup): string[] {
  return [
    ...(c.mcp.length ? ["-c", `mcp_servers=${allOff(c.mcp)}`] : []),
    ...(c.plugins.length ? ["-c", `plugins=${allOff(c.plugins)}`] : []),
    ...(c.notify ? ["-c", "notify=[]"] : []),
  ];
}

/** Pure: the env a clean claude lane starts with: the person's settings `env` over the inherited one. */
export const claudeLaneEnv = (base: NodeJS.ProcessEnv, p: ClaudeProvider): NodeJS.ProcessEnv => ({ ...base, ...p.env });

/** Pure: doctor's words for the provider a clean lane uses. Key names only, never a value. */
export function providerWords(tool: "claude" | "codex", s: LaneSetup): string {
  if (tool === "codex") {
    const off = [
      s.codex.mcp.length ? `${s.codex.mcp.length} MCP server${s.codex.mcp.length === 1 ? "" : "s"}` : "",
      s.codex.plugins.length ? `${s.codex.plugins.length} plugin${s.codex.plugins.length === 1 ? "" : "s"}` : "",
    ].filter(Boolean);
    const prov = [s.codex.provider && `provider ${s.codex.provider}`, s.codex.profile && `profile ${s.codex.profile}`].filter(Boolean).join(", ");
    return `codex config.toml kept${prov ? ` (${prov})` : ""}${off.length ? `, ${off.join(" and ")} off` : ""}`;
  }
  const keys = [...Object.keys(s.claude.env).map((k) => `env ${k}`), ...Object.keys(s.claude.settings)];
  return keys.length ? `provider from your settings: ${keys.join(", ")}` : "Anthropic sign-in";
}
