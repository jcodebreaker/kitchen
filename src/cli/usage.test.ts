// The command line's usage errors and per-command help: what `kitchen` says when a command is called wrong.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-usage-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const CLI = path.resolve(import.meta.dirname, "..", "cli.ts");
const kitchen = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args, "--repo", root], { cwd: root, encoding: "utf8" });
execFileSync("git", ["init", "-q", "-b", "main", root]);
fs.writeFileSync(path.join(root, "kitchen.yaml"), "checks: []\n");

test("kitchen job and kitchen qa with no verb print their verbs, as --help does, and fail as a usage error", () => {
  for (const name of ["job", "qa"]) {
    const help = kitchen(name, "--help")
      .stdout.replace(/^usage: /, "")
      .trim();
    const r = kitchen(name);
    assert.equal(r.status, 2, name);
    assert.ok(r.stderr.includes(help), `${name}: ${r.stderr}`);
    assert.ok(!r.stderr.includes("needs <id>"), name);
  }
});

test("kitchen run --max-usd takes a number of dollars above 0: anything else is refused and nothing starts", () => {
  for (const bad of ["abc", "0", "-5", "Infinity"]) {
    // --print: were it let through, the run would only print its lane commands.
    const r = kitchen("run", "--print", "--max-usd", bad);
    assert.equal(r.status, 2, bad);
    assert.match(r.stderr, /--max-usd/, bad);
    assert.equal(r.stderr.trim().split("\n").length, 1, bad);
    assert.equal(r.stdout, "", bad);
  }
});

test("kitchen status --help names --all, the removed jobs too", () => {
  const r = kitchen("status", "--help");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^usage: kitchen status \[--json\] \[--all\]/);
  assert.match(r.stdout, /\n {2}--all +.*removed/);
});
