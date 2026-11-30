// ADR 0042: Kitchen's own commits and merges are by the person's git identity, wherever git resolves it, and fall
// back to Kitchen only when git knows no one; they are never signed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, test } from "vitest";
import { commitArgs, git } from "./git.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-git-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

// No identity anywhere: an empty HOME, no global or system config, no identity in the environment.
const IDENTITY_ENV = [
  "HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "EMAIL",
];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(IDENTITY_ENV.map((k) => [k, process.env[k]]));
  for (const k of IDENTITY_ENV) delete process.env[k];
  process.env.HOME = fs.mkdtempSync(path.join(root, "home-"));
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
});

let n = 0;
function repo(config: string[][] = []): string {
  const r = path.join(root, `r${++n}`);
  execFileSync("git", ["init", "-q", r]);
  for (const [k, v] of config) execFileSync("git", ["-C", r, "config", k, v]);
  return r;
}

/** Kitchen's commit in `r`, as staging and the map make it; its author and committer. */
async function commitIn(r: string) {
  await git(r, [...(await commitArgs(r)), "commit", "-q", "--allow-empty", "-m", "Kitchen's commit"]);
  return (await git(r, ["log", "-1", "--format=%an <%ae>|%cn <%ce>"])).stdout.trim();
}

test("a repo's identity: the commit is the person's", async () => {
  const r = repo([
    ["user.name", "Ada Person"],
    ["user.email", "ada@corp.example"],
  ]);
  assert.deepEqual(await commitArgs(r), ["-c", "commit.gpgSign=false"]);
  assert.equal(await commitIn(r), "Ada Person <ada@corp.example>|Ada Person <ada@corp.example>");
});

test("an identity from the environment counts too", async () => {
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: "Env Person",
    GIT_AUTHOR_EMAIL: "env@corp.example",
    GIT_COMMITTER_NAME: "Env Person",
    GIT_COMMITTER_EMAIL: "env@corp.example",
  });
  assert.equal(await commitIn(repo()), "Env Person <env@corp.example>|Env Person <env@corp.example>");
});

test("no identity anywhere: Kitchen's fallback, never a guessed user@host, and the commit still lands", async () => {
  const r = repo();
  assert.deepEqual(await commitArgs(r), ["-c", "user.name=Kitchen", "-c", "user.email=kitchen@localhost", "-c", "commit.gpgSign=false"]);
  assert.equal(await commitIn(r), "Kitchen <kitchen@localhost>|Kitchen <kitchen@localhost>");
});

test("a person who signs commits: Kitchen's commit isn't signed, so no prompt can hang it", async () => {
  const r = repo([
    ["user.name", "Ada Person"],
    ["user.email", "ada@corp.example"],
    ["commit.gpgSign", "true"],
    ["gpg.program", "false"],
  ]);
  assert.equal(await commitIn(r), "Ada Person <ada@corp.example>|Ada Person <ada@corp.example>");
});
