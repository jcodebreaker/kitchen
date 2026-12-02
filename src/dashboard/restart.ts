// ADR 0032 §1: who holds the dashboard's port, and `kitchen dashboard --restart`, which stops the Kitchen dashboard
// there and starts this build in its place.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { withoutSousChef } from "../run/orchestrator.ts";
import { kitchenHome } from "./repos.ts";

/** What holds the port: a Kitchen dashboard (shared or --private), or something else. */
type Holder = { kitchen: true; private: boolean; pid: number | null; repo: string | null; home: string | null };
export async function whoHolds(port: number): Promise<Holder | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/kitchen.json`, { signal: AbortSignal.timeout(2000) });
    const d = (await r.json()) as { kitchen?: unknown; private?: unknown; pid?: unknown; repo?: unknown; home?: unknown };
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    return d.kitchen === true
      ? { kitchen: true, private: d.private === true, pid: typeof d.pid === "number" ? d.pid : null, repo: str(d.repo), home: str(d.home) }
      : null;
  } catch {
    return null;
  }
}

/** True once the port can be bound (tried at least once, then every 150 ms until `ms` passed). */
export async function portFree(port: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    const free = await new Promise<boolean>((resolve) => {
      const t = http.createServer();
      t.once("error", () => resolve(false));
      t.listen(port, "127.0.0.1", () => t.close(() => resolve(true)));
    });
    if (free) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** The pid LISTENING on the port (lsof), or null. */
function listenerOf(port: number): number | null {
  const r = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8", timeout: 10_000 });
  const pid = Number((r.stdout ?? "").trim().split("\n")[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}
/** A process's command line (ps), or "". */
const commandOf = (pid: number) => (spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000 }).stdout ?? "").trim();
const isDir = (d: string) => {
  try {
    return fs.statSync(d).isDirectory();
  } catch {
    return false;
  }
};

/**
 * ADR 0032 §1: `kitchen dashboard --restart`: stop the Kitchen dashboard on `port` and start this build there,
 * detached, in the same mode and with the same KITCHEN_HOME: shared (serving the list as it is: no repo is added,
 * wherever this runs), or --private for the repo it served.
 * - The pid /kitchen.json gives is stopped only when it is the process listening on the port and its command is a
 *   Kitchen CLI's `dashboard`; the home and repo it reports must be folders.
 * - This build must pass `dashboard --check` (its dashboard modules load, the page is there) before the old one is
 *   stopped.
 * Nothing on the port: start one (shared unless `private`). Something else there, or a Kitchen too old to give its
 * pid: say so and stop.
 */
export async function restartDashboard(
  repo: string,
  port: number,
  print: (l: string) => void,
  o: { private?: boolean; cli: string; execArgv?: string[]; wait?: number },
): Promise<number> {
  const who = await whoHolds(port);
  if (who && !who.pid) {
    print(`port ${port} has a Kitchen dashboard too old to restart itself: stop it (Ctrl-C where it runs), then kitchen dashboard`);
    return 1;
  }
  if (!who && !(await portFree(port, 0))) {
    print(`port ${port} is taken by something that isn't a Kitchen dashboard: stop it, or pick another with --port`);
    return 1;
  }
  if (who?.pid) {
    const listening = listenerOf(port);
    const cmd = commandOf(who.pid);
    if (listening !== who.pid || !/\bdashboard\b/.test(cmd) || !/(cli\.[jt]s|kitchen)\b/.test(cmd)) {
      print(
        `port ${port} says pid ${who.pid} serves it, but ${listening ? `pid ${listening} listens there` : "no process could be seen listening there"}${cmd ? ` (pid ${who.pid}: ${cmd.slice(0, 120)})` : ""}: nothing was stopped`,
      );
      return 1;
    }
    if (who.home && !isDir(who.home)) {
      print(`the running dashboard's KITCHEN_HOME (${who.home}) isn't a folder: nothing was stopped`);
      return 1;
    }
    if (o.private !== undefined && o.private !== who.private)
      print(
        `port ${port} has a ${who.private ? "--private" : "shared"} dashboard: restarting it as it is (${o.private ? "--private" : "shared"} picks the mode only when nothing runs there)`,
      );
  }
  const priv = who ? who.private : !!o.private;
  const served = (priv && who?.repo) || repo;
  const home = path.resolve(who?.home ?? kitchenHome());
  if (priv && !isDir(served)) {
    print(`the repo the dashboard serves is gone (${served}): nothing was stopped; start one with kitchen dashboard`);
    return 1;
  }
  const node = [...(o.execArgv ?? process.execArgv), o.cli];
  const env = { ...withoutSousChef(process.env), KITCHEN_HOME: home };
  fs.mkdirSync(home, { recursive: true });
  // This build's dashboard must load before the old one goes.
  const can = spawnSync(process.execPath, [...node, "dashboard", "--check"], { encoding: "utf8", env, cwd: priv ? served : home, timeout: 60_000 });
  if (can.status !== 0 || !(can.stdout ?? "").includes("dashboard ok")) {
    const why = `${can.stderr ?? ""}${can.error?.message ?? ""}`.trim().split("\n").filter(Boolean).pop() || `exit ${can.status}`;
    print(`this Kitchen build's dashboard doesn't start (${why}): nothing was stopped`);
    return 1;
  }
  fs.mkdirSync(home, { recursive: true });
  const log = path.join(home, "dashboard.log");
  const fd = fs.openSync(log, "a");
  if (who?.pid) {
    try {
      process.kill(who.pid, "SIGTERM");
    } catch (e) {
      fs.closeSync(fd);
      print(`could not stop the dashboard (pid ${who.pid}): ${(e as Error).message}`);
      return 1;
    }
    if (!(await portFree(port, o.wait ?? 5000))) {
      fs.closeSync(fd);
      print(`the dashboard on port ${port} (pid ${who.pid}) didn't stop: stop it by hand, then kitchen dashboard`);
      return 1;
    }
  }
  const child = spawn(process.execPath, [...node, "dashboard", ...(priv ? ["--private", "--repo", served] : ["--list-only"]), "--port", String(port)], {
    cwd: priv ? served : home,
    detached: true,
    stdio: ["ignore", fd, fd],
    env,
  });
  child.unref();
  fs.closeSync(fd);
  for (const end = Date.now() + (o.wait ?? 5000); Date.now() < end; await new Promise((r) => setTimeout(r, 150)))
    if ((await whoHolds(port))?.pid === child.pid) {
      print(`${who ? "restarted" : "started"}: http://127.0.0.1:${port}/ (pid ${child.pid}, log ${log})`);
      return 0;
    }
  print(`the dashboard didn't come up on port ${port}: see ${log}`);
  return 1;
}
