// ADR 0041: what a clean lane keeps of the person's provider setup.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { codexCleanArgs, pickClaudeProvider, readClaudeProvider, readCodexSetup, readCodexSetupText } from "./provider.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-provider-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test("claude: only the env block and the sign-in helpers, nothing else of the user settings", () => {
  const p = pickClaudeProvider({
    env: { ANTHROPIC_BASE_URL: "https://gw", CLAUDE_CODE_USE_BEDROCK: 1, AWS_REGION: "eu-west-1", BAD: { x: 1 } },
    apiKeyHelper: "/bin/key",
    awsAuthRefresh: "aws sso login",
    awsCredentialExport: "/bin/creds",
    hooks: { Stop: [] },
    enabledPlugins: { "x@y": true },
    permissions: { allow: ["Bash"] },
    model: "opus",
  });
  assert.deepEqual(p, {
    env: { ANTHROPIC_BASE_URL: "https://gw", CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-1" },
    settings: { apiKeyHelper: "/bin/key", awsAuthRefresh: "aws sso login", awsCredentialExport: "/bin/creds" },
  });
  for (const bad of [null, [], "x", { env: ["a"], apiKeyHelper: 3 }]) assert.deepEqual(pickClaudeProvider(bad), { env: {}, settings: {} });
});

test("claude: read from $CLAUDE_CONFIG_DIR/settings.json; missing or broken is nothing, never a crash", () => {
  const dir = path.join(root, "claude");
  fs.mkdirSync(dir);
  assert.deepEqual(readClaudeProvider({ CLAUDE_CONFIG_DIR: dir }), { env: {}, settings: {} });
  fs.writeFileSync(path.join(dir, "settings.json"), "{ not json");
  assert.deepEqual(readClaudeProvider({ CLAUDE_CONFIG_DIR: dir }), { env: {}, settings: {} });
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } }));
  assert.deepEqual(readClaudeProvider({ CLAUDE_CONFIG_DIR: dir }).env, { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" });
});

test("codex: the MCP servers, plugins and notify of a config.toml, and the provider kept", () => {
  const toml = [
    'model = "gpt-5.4"',
    'model_provider = "corp"',
    "profile = 'work'",
    'notify = ["/bin/notify", "turn-ended"]',
    "[mcp_servers.codegraph]",
    'command = "codegraph"',
    "[mcp_servers.node_repl.env]",
    'X = "1"',
    '[mcp_servers."odd.name"]',
    'url = "https://x"',
    "[ mcp_servers . 'lit' ]",
    'command = "x"',
    '[plugins."caveman@caveman"]',
    "enabled = true",
    "[mcp_servers]",
    'inline = { command = "y" }',
    'dotted.command = "z"',
    "[profiles.work]",
    'model_provider = "corp"',
    'instructions = """',
    "[mcp_servers.not_a_server]",
    '"""',
    "[model_providers.corp]",
    'base_url = "https://gw"',
  ].join("\n");
  const c = readCodexSetupText(`${toml}\nmcp_servers.top.command = "w"\n`);
  assert.deepEqual(c.mcp.sort(), ["codegraph", "dotted", "inline", "lit", "node_repl", "odd.name"].sort());
  assert.deepEqual(c.plugins, ["caveman@caveman"]);
  assert.equal(c.notify, true);
  assert.equal(c.provider, "corp");
  assert.equal(c.profile, "work");
  assert.deepEqual(readCodexSetupText(""), { mcp: [], plugins: [], notify: false });
  assert.deepEqual(readCodexSetupText('mcp_servers = { a = { command = "x", env = { B = "1" } } }').mcp, [], "inline: never a wrong name");
});

test("codex: each entry off by its own enabled = false, names quoted in the value; nothing to turn off, no -c", () => {
  assert.deepEqual(codexCleanArgs({ mcp: ["a", 'q"x'], plugins: [], notify: false }), ["-c", 'mcp_servers={"a"={enabled=false},"q\\"x"={enabled=false}}']);
  assert.deepEqual(codexCleanArgs({ mcp: [], plugins: [], notify: false }), []);
  const home = path.join(root, "codex");
  fs.mkdirSync(home);
  assert.deepEqual(readCodexSetup({ CODEX_HOME: home }), { mcp: [], plugins: [], notify: false });
  fs.writeFileSync(path.join(home, "config.toml"), "[mcp_servers.x]\ncommand = 'x'\n");
  assert.deepEqual(readCodexSetup({ CODEX_HOME: home }).mcp, ["x"]);
});
