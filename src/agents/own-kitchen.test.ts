// ADR 0049: sessions run this Kitchen; inside a lane, a kitchen that is not the build that started it refuses to act.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { buildId, foreignBuild, installOwnKitchen, OWN_CLI, ownKitchenDir, shimFlags, stableNode, withOwnKitchen } from "./own-kitchen.ts";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-own-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
process.env.KITCHEN_HOME = path.join(root, "home");
const OTHER = "0123456789ab";
const lane = (o: NodeJS.ProcessEnv = {}) => ({ KITCHEN_JOB: "001-x", KITCHEN_BUILD: OTHER, ...o });

test("inside a lane, another build's kitchen refuses with why; this build's, or outside a lane, acts", () => {
  assert.equal(foreignBuild({ KITCHEN_JOB: "001-x", KITCHEN_BUILD: buildId() }, root), null);
  assert.equal(foreignBuild({ KITCHEN_BUILD: OTHER }, root), null, "outside a lane");
  assert.equal(foreignBuild({ KITCHEN_JOB: "001-x" }, root), null, "a lane started before ADR 0049 says no build");
  assert.match(foreignBuild(lane({ KITCHEN_CLI: "/opt/old/dist/cli.js" }), root) ?? "", /not the Kitchen that started this lane \(\/opt\/old\/dist\/cli\.js\)/);
  assert.notEqual(buildId("/elsewhere/dist/cli.js"), buildId(), "two installs of one version are two builds");

  const env = { ...process.env, ...lane() };
  const r = spawnSync(process.execPath, [OWN_CLI, "status", "--repo", root], { env, encoding: "utf8", cwd: root });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^kitchen: this kitchen \(.+\) is not the Kitchen that started this lane .*Nothing done/);
});

test("the same Kitchen at another version: the run was going when it was upgraded", () => {
  const upgraded = lane({ KITCHEN_BUILD: buildId(OWN_CLI, "0.0.1"), KITCHEN_CLI: fs.realpathSync(OWN_CLI) });
  assert.match(foreignBuild(upgraded, root) ?? "", /^Kitchen was upgraded while this run was going .*stop the run and start it again/);
});

test("Kitchen working on its own repo: the checkout the lane stands in runs its own CLI", () => {
  const wt = path.join(root, "kitchen-wt");
  fs.mkdirSync(path.join(wt, "src", "deep"), { recursive: true });
  execFileSync("git", ["init", "-q", wt]);
  const cli = path.join(wt, "src", "cli.ts");
  fs.writeFileSync(cli, "");
  assert.equal(foreignBuild(lane(), wt, cli), null, "from the checkout");
  assert.equal(foreignBuild(lane(), path.join(wt, "src", "deep"), cli), null, "from a folder in it");
  assert.match(foreignBuild(lane(), root, cli) ?? "", /Nothing done/, "from outside it");
  const dep = path.join(wt, "node_modules", "devkitchen", "dist", "cli.js");
  fs.mkdirSync(path.dirname(dep), { recursive: true });
  fs.writeFileSync(dep, "");
  assert.match(foreignBuild(lane(), wt, dep) ?? "", /Nothing done/, "a Kitchen installed as the project's dependency is another one");
});

test("the shim is written at a start only; without it (KITCHEN_HOME unwritable) a session's env is as it was", () => {
  const env = { PATH: "/bin" };
  assert.deepEqual(withOwnKitchen(env), env, "nothing written yet");
  assert.ok(!fs.existsSync(ownKitchenDir()), "building an env writes nothing");
  const ro = path.join(root, "ro");
  fs.mkdirSync(ro, { mode: 0o500 });
  const no = installOwnKitchen(ro);
  assert.ok("why" in no && /can't write/.test(no.why));
  const yes = installOwnKitchen();
  assert.ok("dir" in yes);
  assert.equal(withOwnKitchen(env).PATH, `${yes.dir}${path.delimiter}/bin`);
});

test("the shim's node outlives a brew upgrade, and the modules its flags load are absolute", () => {
  const cellar = "/opt/homebrew/Cellar/node/26.9.0/bin/node";
  assert.equal(
    stableNode(cellar, (p) => p === "/opt/homebrew/opt/node/bin/node"),
    "/opt/homebrew/opt/node/bin/node",
  );
  assert.equal(
    stableNode(cellar, () => false),
    cellar,
  );
  assert.equal(
    stableNode("/usr/local/bin/node", () => true),
    "/usr/local/bin/node",
  );
  const resolve = (s: string) => `file:///k/node_modules/${s}/dist/loader.mjs`;
  assert.deepEqual(shimFlags(["--import", "tsx", "--require=./pre.cjs", "--inspect=9229", "--max-old-space-size=4096"], "/w", resolve), [
    "--import",
    "file:///k/node_modules/tsx/dist/loader.mjs",
    "--require=/w/pre.cjs",
    "--max-old-space-size=4096",
  ]);
  assert.deepEqual(shimFlags(["--import", "file:///a/loader.mjs", "--require", "/a/pre.cjs"], "/w", resolve), [
    "--import",
    "file:///a/loader.mjs",
    "--require",
    "/a/pre.cjs",
  ]);
});
