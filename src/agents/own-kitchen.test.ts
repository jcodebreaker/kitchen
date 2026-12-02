// ADR 0049: inside a lane, a kitchen that is not the build that started it refuses to act.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { buildId, foreignBuild, OWN_CLI } from "./own-kitchen.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-own-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test("inside a lane, another build's kitchen refuses with why; this build's, or outside a lane, acts", () => {
  assert.equal(foreignBuild({ KITCHEN_JOB: "001-x", KITCHEN_BUILD: buildId() }), null);
  assert.equal(foreignBuild({ KITCHEN_BUILD: "0123456789ab" }), null, "outside a lane");
  assert.equal(foreignBuild({ KITCHEN_JOB: "001-x" }), null, "a lane started before ADR 0049 says no build");
  assert.match(foreignBuild({ KITCHEN_JOB: "001-x", KITCHEN_BUILD: "0123456789ab" }) ?? "", /not the Kitchen that started this lane \(build 0123456789ab\)/);
  assert.notEqual(buildId("/elsewhere/dist/cli.js"), buildId(), "two installs of one version are two builds");

  const env = { ...process.env, KITCHEN_HOME: path.join(root, "home"), KITCHEN_JOB: "001-x", KITCHEN_BUILD: "0123456789ab" };
  const r = spawnSync(process.execPath, [OWN_CLI, "status", "--repo", root], { env, encoding: "utf8", cwd: root });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^kitchen: this kitchen \(.+\) is not the Kitchen that started this lane .*Nothing done/);
});
