// ADR 0049: every agent session Kitchen starts (lanes, triage, Sous-chef) runs THIS Kitchen as `kitchen`, whatever
// else is on the person's PATH (an older global install, npx, a dev checkout). A shim, `kitchen`, in a folder of its
// own per build (<KITCHEN_HOME>/bin/<build>/), goes first on the session's PATH, with KITCHEN_BUILD and KITCHEN_CLI
// saying which build started the session: the CLI refuses to act inside a lane when it is another build.
//
// The shim is written once, when a run, a triage or Sous-chef starts (installOwnKitchen); building a session's env or
// command only reads whether it is there, so it never writes and never throws.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { kitchenHome } from "../dashboard/repos.ts";
import { KITCHEN_VERSION } from "../version.ts";

/** This build's CLI: dist/cli.js once built, src/cli.ts when Kitchen runs from source. */
export const OWN_CLI = path.resolve(import.meta.dirname, "..", `cli${path.extname(import.meta.filename)}`);

const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

/** Which Kitchen this is: its CLI file and its version (two installs of one version are two builds). */
export const buildId = (cli = OWN_CLI, version = KITCHEN_VERSION): string =>
  createHash("sha256")
    .update(`${real(cli)}\0${version}`)
    .digest("hex")
    .slice(0, 12);

/** Where this build's shim lives. */
export const ownKitchenDir = (home = kitchenHome()) => path.join(home, "bin", buildId());

const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Pure: Homebrew's node by its `opt` link, which outlives a `brew upgrade` (the Cellar path doesn't); else as is. */
export function stableNode(execPath: string, exists: (p: string) => boolean = fs.existsSync): string {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/(.+)$/.exec(execPath);
  const opt = m && `${m[1]}/opt/${m[2]}/${m[3]}`;
  return opt && exists(opt) ? opt : execPath;
}

/**
 * Pure: the node flags the shim passes on, every module a flag loads made absolute (`--import tsx`, run from
 * anywhere, would look for tsx in the session's folder). Inspector flags are dropped.
 */
export function shimFlags(execArgv: string[], cwd: string, resolve: (spec: string) => string = (s) => import.meta.resolve(s)): string[] {
  const loads = /^--(import|require|loader|experimental-loader)$/;
  const abs = (v: string) => {
    if (/^(file|data|node):/.test(v) || path.isAbsolute(v)) return v;
    if (v.startsWith(".")) return path.resolve(cwd, v);
    try {
      return resolve(v);
    } catch {
      return v;
    }
  };
  const out: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const a = execArgv[i];
    if (a.startsWith("--inspect")) continue;
    const eq = /^(--(?:import|require|loader|experimental-loader))=(.+)$/.exec(a);
    if (eq) out.push(`${eq[1]}=${abs(eq[2])}`);
    else if (loads.test(a) && i + 1 < execArgv.length) out.push(a, abs(execArgv[++i]));
    else out.push(a);
  }
  return out;
}

/** Writes (or refreshes) this build's `kitchen` shim: its folder, or why it couldn't (KITCHEN_HOME missing, read-only). */
export function installOwnKitchen(home = kitchenHome()): { dir: string } | { why: string } {
  const dir = ownKitchenDir(home);
  const node = [stableNode(process.execPath), ...shimFlags(process.execArgv, process.cwd()), OWN_CLI];
  const body = `#!/bin/sh\nexec ${node.map(sh).join(" ")} "$@"\n`;
  const file = path.join(dir, "kitchen");
  try {
    if (fs.readFileSync(file, "utf8") === body) return { dir };
  } catch {}
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body, { mode: 0o755 });
    fs.renameSync(tmp, file);
    return { dir };
  } catch (e) {
    return { why: `can't write ${file}: ${(e as Error).message}` };
  }
}

/**
 * The env a session Kitchen starts gets: this build's shim first on PATH (once), KITCHEN_BUILD and KITCHEN_CLI. Only
 * when the shim is there (installOwnKitchen wrote it); otherwise `env` as it is, and the session's `kitchen` is PATH's.
 */
export function withOwnKitchen(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const dir = ownKitchenDir();
  if (!fs.existsSync(path.join(dir, "kitchen"))) return env;
  const rest = (env.PATH ?? "").split(path.delimiter).filter((d) => d && d !== dir);
  return { ...env, PATH: [dir, ...rest].join(path.delimiter), KITCHEN_BUILD: buildId(), KITCHEN_CLI: real(OWN_CLI) };
}

/** The git checkout `dir` is in (where `.git` is, a folder or a worktree's file), or null. */
function checkoutOf(dir: string): string | null {
  for (let d = real(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    if (path.dirname(d) === d) return null;
  }
}

/**
 * Inside a lane, why this build must not act (another Kitchen started the lane), or null. Kitchen working on its own
 * repo is let through: the CLI run lives in the checkout the lane stands in (never in its node_modules).
 */
export function foreignBuild(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd(), cli = OWN_CLI): string | null {
  if (!env.KITCHEN_JOB || !env.KITCHEN_BUILD || env.KITCHEN_BUILD === buildId(cli)) return null;
  const top = checkoutOf(cwd);
  const rel = top && path.relative(top, real(cli));
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !rel.split(path.sep).includes("node_modules")) return null;
  if (env.KITCHEN_CLI === real(cli))
    return `Kitchen was upgraded while this run was going (${real(cli)} is ${KITCHEN_VERSION} now): stop the run and start it again (kitchen run --stop, then kitchen run). Nothing done`;
  return `this kitchen (${cli}, ${KITCHEN_VERSION}) is not the Kitchen that started this lane (${env.KITCHEN_CLI ?? `build ${env.KITCHEN_BUILD}`}). Nothing done: call \`kitchen\` as this session's PATH gives it, not by another path`;
}
