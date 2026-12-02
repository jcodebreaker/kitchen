// ADR 0046 (Codex): Sous-chef's Kitchen verbs run in its host, outside Codex's sandbox. A command Codex runs stays in
// the sandbox with everything it starts (macOS seatbelt: "child processes inherit the policy of their parent";
// Linux: the namespaces), and the sandbox may signal and inspect only its own processes (`signal (target
// same-sandbox)`, `process-info* (target same-sandbox)`, codex-rs/sandboxing/src/seatbelt_base_policy.sbpl). So a
// `kitchen run --wake` started there would run its lanes sandboxed, unable to edit a checkout, and `kitchen job
// restart` could neither see nor end the lane it restarts. Inside the session, `kitchen` hands its argv to the host
// through files in a folder of its own (`forward`); the host checks it with the guard and runs it (`serve`), its
// output going back the same way.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The variable that tells `kitchen` inside the session to hand its verb to the host: the folder they share. */
export const BROKER_ENV = "KITCHEN_SOUS_CHEF_BROKER";
/** How long `forward` waits for the host to take a verb before it says so. */
export const TAKE_MS = 15_000;
const POLL_MS = 100;

const files = (dir: string, id: string) => ({
  req: path.join(dir, `${id}.req`),
  run: path.join(dir, `${id}.run`),
  out: path.join(dir, `${id}.out`),
  exit: path.join(dir, `${id}.exit`),
});

/**
 * Inside the session: hand `argv` (and this folder) to the host, write what the verb prints as it prints it, and end
 * with its exit code. A host that never takes it (gone): 1, and why.
 */
export async function forward(dir: string, argv: string[], o: { takeMs?: number; write?: (s: string) => void } = {}): Promise<number> {
  const write = o.write ?? ((s: string) => process.stdout.write(s));
  const id = `${process.pid}-${randomUUID()}`;
  const f = files(dir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${f.req}.tmp`, JSON.stringify({ argv, cwd: process.cwd() }));
  fs.renameSync(`${f.req}.tmp`, f.req);
  let at = 0;
  const drain = () => {
    try {
      const b = fs.readFileSync(f.out);
      if (b.length > at) write(b.subarray(at).toString("utf8"));
      at = b.length;
    } catch {}
  };
  const start = Date.now();
  try {
    for (;;) {
      drain();
      if (fs.existsSync(f.exit)) {
        drain();
        return Number(fs.readFileSync(f.exit, "utf8")) || 0;
      }
      if (fs.existsSync(f.req) && Date.now() - start > (o.takeMs ?? TAKE_MS)) {
        write("kitchen: Sous-chef's host didn't take this command (is kitchen sous-chef still running?)\n");
        return 1;
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } finally {
    for (const p of Object.values(f)) fs.rmSync(p, { force: true });
  }
}

/** What the host runs a verb with: the guard's refusal (null: allowed), and the verb itself. */
export type Runner = {
  refuse: (argv: string[], cwd: string) => string | null;
  start: (argv: string[], cwd: string, out: number) => ChildProcess;
};

/**
 * The host's runner: `python3 <guard> --argv kitchen …`, then this build's `kitchen` in `env`, as Sous-chef's (its
 * marker stays: a verb knows who calls it), less the broker's variable and the session's shims (Kitchen's own git).
 */
export function runner(o: { guard: string; cli: string; env: () => NodeJS.ProcessEnv }): Runner {
  const env = () => {
    const e = { ...o.env() };
    delete e[BROKER_ENV];
    if (e.PATH)
      e.PATH = e.PATH.split(path.delimiter)
        .filter((d) => !/[\\/]sous-chef[\\/]bin$/.test(d))
        .join(path.delimiter);
    return e;
  };
  return {
    refuse: (argv, cwd) => {
      const r = spawnSync("python3", [o.guard, "--argv", "kitchen", ...argv], { cwd, env: env(), encoding: "utf8" });
      return r.status === 1 ? r.stdout.trim() || "Blocked by Kitchen." : null;
    },
    start: (argv, cwd, out) => spawn(process.execPath, [o.cli, ...argv], { cwd, env: env(), stdio: ["ignore", out, out] }),
  };
}

/**
 * The host: every POLL_MS, take each verb handed over (`<id>.req` renamed to `<id>.run`, so once), run it with `run`
 * in its caller's folder (or the folder itself when that is gone), and write its exit code when it ends. A refused
 * verb never starts: its reason is its output, exit 1. `stop()` ends the watch; verbs that run finish on their own.
 * The folder starts empty.
 */
export function serve(dir: string, run: Runner): { stop: () => void; idle: () => Promise<void> } {
  // What an earlier host left (its session is gone with it).
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const running = new Set<Promise<void>>();
  const take = () => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith(".req"));
    } catch {}
    for (const n of names) {
      const id = n.slice(0, -".req".length);
      const f = files(dir, id);
      try {
        fs.renameSync(f.req, f.run);
      } catch {
        continue;
      }
      const p = (async () => {
        let code = 1;
        const fd = fs.openSync(f.out, "a");
        try {
          const req = JSON.parse(fs.readFileSync(f.run, "utf8")) as { argv?: unknown; cwd?: unknown };
          const argv = Array.isArray(req.argv) ? req.argv.map(String) : [];
          const cwd = typeof req.cwd === "string" && fs.statSync(req.cwd, { throwIfNoEntry: false })?.isDirectory() ? req.cwd : dir;
          const no = run.refuse(argv, cwd);
          if (no) fs.writeSync(fd, `${no}\n`);
          else
            code = await new Promise<number>((res) => {
              const c = run.start(argv, cwd, fd);
              c.on("error", (e) => {
                fs.writeSync(fd, `kitchen: could not start: ${e.message}\n`);
                res(127);
              });
              c.on("close", (x) => res(x ?? 1));
            });
        } catch (e) {
          fs.writeSync(fd, `kitchen: ${(e as Error).message}\n`);
        } finally {
          fs.closeSync(fd);
          fs.rmSync(f.run, { force: true });
          fs.writeFileSync(f.exit, String(code));
        }
      })();
      running.add(p);
      void p.finally(() => running.delete(p));
    }
  };
  const timer = setInterval(take, POLL_MS);
  take();
  return {
    stop: () => clearInterval(timer),
    idle: async () => {
      while (running.size) await Promise.all([...running]);
    },
  };
}
