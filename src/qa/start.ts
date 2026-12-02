// The app's process from a checkout: started as kitchen.yaml `app:` says, on a free or fixed port, and stopped with
// its whole group. Shared by `kitchen qa up`, the merge gate's `needs_app` checks and `kitchen doctor`.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { runShell } from "../checks/run-checks.ts";
import type { AppConfig, Config } from "../config.ts";
import { join } from "./target.ts";

export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

export async function healthy(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(3000) });
    return r.status < 400;
  } catch {
    return false;
  }
}

/** A setup step `kitchen qa up` is on (`of`: the health wait's limit in seconds), or null when it is over. */
export type Step = { cmd: string; of?: number } | null;

/**
 * ADR 0021 §4: the compose project a job's app runs in (`kq<job number>`, `kq-<run>` for a verify run), or null when
 * `app.start` doesn't run `docker compose` / `docker-compose`. Containers, networks and volumes are then per job.
 */
export const COMPOSE = /(?<![\w-])(docker[ \t]+compose|docker-compose)(?![\w-])/;
export function composeProject(app: Pick<AppConfig, "start">, id: string): string | null {
  if (!COMPOSE.test(app.start)) return null;
  const num = /^(\d+)-/.exec(id)?.[1];
  return (num ? `kq${num}` : `kq-${id}`).toLowerCase().replace(/[^a-z0-9_-]/g, "-");
}

/** Pure: the port kitchen.yaml fixes (app.port, when neither app.start nor app.url takes `{port}`), or null: a free one. */
export function fixedPort(app: Pick<AppConfig, "port" | "start" | "url">): number | null {
  if (app.start.includes("{port}") || (app.url ?? "").includes("{port}")) return null;
  if (app.port) return app.port;
  // ADR 0033: an app.url with its own port fixes it too (the app serves there, whatever $PORT says).
  const m = /^https?:\/\/[^/]*:(\d+)(\/|$)/.exec(app.url ?? "");
  return m ? Number(m[1]) : null;
}

/** ADR 0033: the words for a fixed port someone else answers on (QA's app.log, the merge gate, doctor). */
export const portWords = (port: number) => `port ${port} is in use (another job's app or yours)`;

/** ADR 0033: the fixed port kitchen.yaml names, when something answers on it now; else null. */
export async function fixedPortBusy(app: AppConfig): Promise<number | null> {
  const p = fixedPort(app);
  if (!p) return null;
  const url = (app.url ?? "http://127.0.0.1:{port}").replaceAll("{port}", String(p));
  return (await portInUse(p, join(url, app.health))) ? p : null;
}

/** A TCP connect to host:port succeeds. */
const answers = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(1000, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });

/**
 * ADR 0033: something already answers on a fixed port: the health URL, or a TCP connect on 127.0.0.1 or ::1 (a
 * server on `::` or 0.0.0.0, the default `listen(port)`, answers one of them). Kitchen then starts nothing there.
 */
export async function portInUse(port: number, healthUrl: string): Promise<boolean> {
  return (await healthy(healthUrl)) || (await answers("127.0.0.1", port)) || (await answers("::1", port));
}

/** Pure: what the app's commands (start, reset, stop) get on top of Kitchen's environment. */
export function appEnv(o: { port: number; project: string | null }): Record<string, string> {
  return { PORT: String(o.port), ...(o.project ? { COMPOSE_PROJECT_NAME: o.project } : {}) };
}

/** Pure: what runs after the app's process ends: `app.stop`, else a compose app's `docker compose -p <project> down -v`. */
export function stopCommand(app: Pick<AppConfig, "stop">, project: string | null): string | null {
  return app.stop ?? (project ? `docker compose -p ${project} down -v` : null);
}

/** A started app: what stopping it needs. `stop` and `env` are filled at start, so a later config edit can't strand it. */
export type Started = { pid?: number; port: number; url: string; at: string; project?: string; wt: string; stop?: string; env?: Record<string, string> };

/**
 * Start the app from `wt` as kitchen.yaml `app:` says: `app.reset`, then `app.start` on a free port (in $PORT and
 * `{port}`), then wait for the health check. `onSpawn` gets the state as soon as there is a process to stop; `onStep`
 * each step as it begins (ADR 0029 §4).
 * Shared by `kitchen qa up` and the merge gate's `needs_app` checks.
 */
export async function startApp(
  cfg: Config,
  o: { wt: string; log: string; project: string | null; port?: number; onSpawn?: (s: Started) => void; onStep?: (s: Step) => Promise<void> },
): Promise<{ ok: true; app: Started } | { ok: false; why: string; app?: Started; step: "port" | "reset" | "start" | "health" }> {
  const fixed = fixedPort(cfg.app);
  const port = o.port ?? fixed ?? (await freePort());
  const extra = appEnv({ port, project: o.project });
  const env = { ...process.env, ...extra };
  const fill = (s: string) => s.replaceAll("{port}", String(port));
  // ADR 0033: a fixed port something already answers on is someone else's app (the person's own dev server): never
  // reset, start or stop anything there.
  if (port === fixed && (await portInUse(port, join(fill(cfg.app.url ?? "http://127.0.0.1:{port}"), cfg.app.health)))) {
    const why = portWords(port);
    fs.mkdirSync(path.dirname(o.log), { recursive: true });
    fs.appendFileSync(o.log, `kitchen: ${why}: nothing was reset, started or stopped\n`);
    return { ok: false, why, step: "port" };
  }
  const stop = stopCommand(cfg.app, o.project);
  if (cfg.app.reset) {
    await o.onStep?.({ cmd: "Resetting data" });
    const r = await runShell(fill(cfg.app.reset), { cwd: o.wt, timeoutSec: 300, log: o.log, env });
    if (!r.ok) return { ok: false, why: `app.reset failed (exit ${r.exit ?? "timeout"})`, step: "reset" };
  }
  await o.onStep?.({ cmd: "Starting the app" });
  const fd = fs.openSync(o.log, "a");
  const child = spawn("/bin/sh", ["-c", fill(cfg.app.start)], { cwd: o.wt, env, detached: true, stdio: ["ignore", fd, fd] });
  child.unref();
  fs.closeSync(fd);
  let exit: number | null | undefined;
  child.on("exit", (code) => {
    exit = code;
  });
  const url = fill(cfg.app.url ?? "http://127.0.0.1:{port}");
  const st: Started = {
    pid: child.pid,
    port,
    url,
    at: new Date().toISOString(),
    wt: o.wt,
    ...(o.project ? { project: o.project } : {}),
    ...(stop ? { stop: fill(stop), env: extra } : {}),
  };
  o.onSpawn?.(st);
  await o.onStep?.({ cmd: `Waiting for ${cfg.app.health}`, of: cfg.app.ready_timeout_sec });
  const end = Date.now() + cfg.app.ready_timeout_sec * 1000;
  while (Date.now() < end) {
    if (await healthy(join(url, cfg.app.health))) return { ok: true, app: st };
    // A start command that exits 0 (`docker compose up -d`) leaves the app running: keep waiting for the health check.
    if (exit !== undefined && exit !== 0)
      return { ok: false, why: `app.start exited (exit ${exit ?? "signal"}) before ${cfg.app.health} answered`, app: st, step: "start" };
    await new Promise((r) => setTimeout(r, 300));
  }
  return { ok: false, why: `not healthy at ${join(url, cfg.app.health)} within ${cfg.app.ready_timeout_sec}s`, app: st, step: "health" };
}

/** Stop what `startApp` started: its process group, then `app.stop` (or the compose project's down). False: that stop command failed. */
export async function stopApp(s: Partial<Pick<Started, "pid" | "stop" | "env" | "wt">>, log?: string): Promise<boolean> {
  if (s.pid) {
    try {
      process.kill(-s.pid, "SIGTERM");
    } catch {}
    for (let i = 0; i < 30 && alive(s.pid); i++) await new Promise((r) => setTimeout(r, 100));
    try {
      process.kill(-s.pid, "SIGKILL");
    } catch {}
  }
  if (!s.stop) return true;
  return (await runShell(s.stop, { cwd: s.wt && fs.existsSync(s.wt) ? s.wt : process.cwd(), timeoutSec: 300, log, env: s.env })).ok;
}
