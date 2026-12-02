// runShell on a folder that is gone (a worktree removed under it): a failed run that says why, never a crash or a hang.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { runShell } from "./run-checks.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-run-checks-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test("a command in a folder that doesn't exist fails once, saying the folder is gone", async () => {
  const gone = path.join(root, "gone");
  const log = path.join(root, "checks.log");
  const r = await runShell("echo hi", { cwd: gone, timeoutSec: 5, log });
  assert.equal(r.ok, false);
  assert.ok(r.exit !== null && r.exit !== 0, `a failed exit, not a timeout: ${r.exit}`);
  assert.match(r.tail, new RegExp(`no folder ${gone}`));
  const text = fs.readFileSync(log, "utf8");
  assert.match(text, /^\$ echo hi\n/);
  assert.equal(text.match(/\[exit /g)?.length, 1, text);
});
