// ADR 0049: every agent session Kitchen starts (lanes, triage, Sous-chef) runs THIS Kitchen as `kitchen`, whatever
// else is on the person's PATH (an older global install, npx, a dev checkout). A shim, `kitchen`, in a folder of its
// own per build (<KITCHEN_HOME>/bin/<build>/), goes first on the session's PATH, and KITCHEN_BUILD says which build
// started the session: the CLI refuses to act inside a lane when it is another build.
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

/** Writes (or refreshes) this build's `kitchen` shim; its folder. */
export function ownKitchenBin(home = kitchenHome()): string {
  const dir = ownKitchenDir(home);
  const node = [process.execPath, ...process.execArgv.filter((a) => !a.startsWith("--inspect")), OWN_CLI];
  const body = `#!/bin/sh\nexec ${node.map(sh).join(" ")} "$@"\n`;
  const file = path.join(dir, "kitchen");
  try {
    if (fs.readFileSync(file, "utf8") === body) return dir;
  } catch {}
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o755 });
  fs.renameSync(tmp, file);
  return dir;
}

/** The env a session Kitchen starts gets: this build's shim first on PATH (once), and KITCHEN_BUILD. */
export function withOwnKitchen(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const dir = ownKitchenBin();
  const rest = (env.PATH ?? "").split(path.delimiter).filter((d) => d && d !== dir);
  return { ...env, PATH: [dir, ...rest].join(path.delimiter), KITCHEN_BUILD: buildId() };
}

/** Inside a lane, why this build must not act (the lane was started by another), or null. */
export function foreignBuild(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!env.KITCHEN_JOB || !env.KITCHEN_BUILD || env.KITCHEN_BUILD === buildId()) return null;
  return `this kitchen (${OWN_CLI}, ${KITCHEN_VERSION}, build ${buildId()}) is not the Kitchen that started this lane (build ${env.KITCHEN_BUILD}). Nothing done: call \`kitchen\` as this session's PATH gives it, not by another path`;
}
