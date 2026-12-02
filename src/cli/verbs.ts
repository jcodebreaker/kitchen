// The commands with verbs or options of their own (init, dashboard, job, models, verify, qa), called from cli.ts.
// Each loads what it calls when it runs. `cli` is cli.ts's own path, for what starts Kitchen again.
import fs from "node:fs";
import path from "node:path";
import { type Flags, toolFlag } from "./flags.ts";

type Out = (l: string) => void;

export async function initVerb(repo: string, f: Flags, out: Out): Promise<number> {
  if (f.flags.has("--skill")) {
    const { installSkill } = await import("../init/files.ts");
    for (const p of installSkill(repo)) out(`installed ${p}`);
    return 0;
  }
  const tool = toolFlag(f.vals.tool?.[0]);
  const tty = process.stdin.isTTY && process.stdout.isTTY && !f.flags.has("--yes");
  const ask = tty
    ? async (q: string) => {
        const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
        try {
          return await rl.question(q);
        } finally {
          rl.close();
        }
      }
    : undefined;
  const code = await (await import("../init/quick.ts")).init({ repo, tool, ask }, out);
  // On the dashboard's list (ADR 0019): needs .kitchen/, which init doesn't always make.
  if (code === 0) {
    fs.mkdirSync(path.join(repo, ".kitchen"), { recursive: true });
    (await import("../dashboard/repos.ts")).addRepo(repo);
  }
  return code;
}

export async function dashboardVerb(repo: string, f: Flags, cli: string, out: Out): Promise<number> {
  if (f.flags.has("--forget")) {
    const gone = (await import("../dashboard/repos.ts")).forgetRepo(repo);
    out(gone ? `${path.basename(repo)} is off the dashboard's list` : `${path.basename(repo)} wasn't on the dashboard's list`);
    return 0;
  }
  const p = f.vals.port?.[0];
  // --port implies --private, except with --restart (which keeps the running one's mode) and --list-only.
  const restart = f.flags.has("--restart");
  const listOnly = f.flags.has("--list-only");
  const priv = f.flags.has("--private") || (p !== undefined && !restart && !listOnly);
  // KITCHEN_DASHBOARD_PORT moves the shared dashboard (a second one, for trying Kitchen out beside your own).
  const port = Number(p ?? process.env.KITCHEN_DASHBOARD_PORT ?? 7357);
  const dash = await import("../dashboard/server.ts");
  // ADR 0032 §1: `--restart` asks a build this before stopping the running dashboard.
  if (f.flags.has("--check")) {
    out(dash.checkBuild());
    return 0;
  }
  // ADR 0032 §1: the running one stops, and this build starts on its port, detached.
  if (restart) return dash.restartDashboard(repo, port, out, { private: f.flags.has("--private") || undefined, cli });
  const s = await dash.serveDashboard(repo, port, out, { private: priv, listOnly });
  return s ? await new Promise<number>(() => {}) : 0;
}

export async function jobVerb(repo: string, f: Flags, json: boolean, out: Out): Promise<number> {
  const jobs = await import("../engine/jobs.ts");
  const [verb, id, lane] = f.pos;
  if (verb === "next") {
    const p = await jobs.next(repo, { restartStranded: f.flags.has("--restart-stranded") });
    if (json) out(JSON.stringify(p, null, 2));
    else {
      for (const l of p.prs) out(`pr     ${l}`);
      for (const l of p.proposals) out(`inbox  ${l}`);
      for (const l of p.refiled) out(`check  ${l}`);
      for (const l of p.merges) out(`merge  ${l}`);
      for (const s of p.start) out(`start  ${s.id}  ${s.lane}${s.restart ? " (restart: its last agent is gone)" : ""}`);
      for (const r of p.running) out(`busy   ${r.id}  ${r.lane} since ${r.since}`);
      for (const h of p.held) out(`held   ${h.id}  ${h.lane}: ${h.why}`);
      for (const y of p.you) out(`you    ${y.id}  ${y.stage}: ${y.why}`);
      if (p.drained) out(p.you.length ? "drained: what is left waits on the person" : "drained: nothing to do");
    }
    return 0;
  }
  if (!id) throw new Error(`kitchen job ${verb ?? ""} needs <id>`);
  if (verb === "start") {
    if (!lane) throw new Error("kitchen job start needs <id> <lane>");
    const r = await jobs.start(repo, id, lane, { restart: f.flags.has("--restart") });
    if (json) out(JSON.stringify(r, null, 2));
    else if ("refused" in r) out(`refused: ${r.refused}`);
    else if ("parked" in r) out(r.parked);
    else
      for (const l of [`lane ${r.lane} open for ${r.id}`, `model: ${r.model}`, `cwd: ${r.cwd}`, `brief: ${r.brief}`, `key: ${r.key}`, `prompt: ${r.prompt}`])
        out(l);
    return "refused" in r ? 1 : 0;
  }
  if (verb === "finish") {
    const r = await jobs.finish(repo, id, { key: f.vals.key?.[0] });
    if (json) out(JSON.stringify(r, null, 2));
    else out("refused" in r ? `refused: ${r.refused}` : r.line);
    return "refused" in r ? 1 : 0;
  }
  if (verb === "show") {
    const r = jobs.show(repo, id);
    if (json) out(JSON.stringify(r, null, 2));
    else for (const [k, x] of Object.entries(r)) out(`${k}: ${typeof x === "string" ? x : JSON.stringify(x)}`);
    return 0;
  }
  throw new Error(`kitchen job: next, start, finish, show, restart, overrule or hand-back (got ${verb ?? "nothing"})`);
}

export async function modelsVerb(repo: string, f: Flags, json: boolean, out: Out): Promise<number> {
  const m = await import("../models/models.ts");
  const [verb, lane, value] = f.pos;
  const tool = toolFlag(f.vals.tool?.[0]);
  if (verb === "set") {
    const role = lane ? m.roleOf(lane) : null;
    if (!role || !value) throw new Error("kitchen models set <intake|build|qa|review> <model or tier>");
    const r = m.setModel(repo, role, value, tool);
    out(`${m.TOOL_NAMES[r.tool]} · ${m.LANE_NAMES[r.role]} runs on ${r.model} from the next lane a job starts (kitchen.yaml models.${r.tool}.${r.role})`);
    return 0;
  }
  if (verb === "check") {
    const rs = await m.checkModels(repo);
    if (json) out(JSON.stringify(rs, null, 2));
    else for (const r of rs) out(`${r.ok ? "ok  " : "FAIL"}  ${r.model} (${r.lanes.join(", ")})${r.ok ? "" : `: ${r.why}`}`);
    return rs.every((r) => r.ok) ? 0 : 1;
  }
  if (verb !== undefined) throw new Error(`kitchen models: set or check, or nothing to list (got ${verb})`);
  const l = await m.listModels(repo, { tool });
  if (json) {
    out(JSON.stringify(l, null, 2));
    return 0;
  }
  out(`${m.TOOL_NAMES[l.tool]}: ${l.lanes.map((x) => `${x.lane} ${x.model}${x.want !== x.model ? ` (${x.want})` : ""}`).join(" · ")}`);
  out(`choices: ${l.choices.map((c) => c.id).join(", ")}; tiers: ${l.tiers.join(", ")}`);
  for (const n of l.notes) out(`note: ${n}`);
  return 0;
}

export async function verifyVerb(repo: string, f: Flags, json: boolean, out: Out): Promise<number> {
  const v = await import("../verify/run.ts");
  const [verb, id] = f.pos;
  if (verb === "sweep" || verb === "maintain") {
    const url = f.vals.url?.[0];
    const r = await v.prepare(repo, verb, json ? () => {} : out, new Date(), url !== undefined ? { url } : {});
    if (json) out(JSON.stringify(r, null, 2));
    else for (const l of [`run: ${r.id}`, `model: ${r.model}`, `cwd: ${r.cwd}`, `brief: ${r.brief}`, `prompt: ${r.prompt}`]) out(l);
    return 0;
  }
  if (verb === "finish") {
    if (!id) throw new Error("kitchen verify finish needs <run> (kitchen verify sweep printed it)");
    return v.finishRun(repo, id, out);
  }
  throw new Error(`kitchen verify: sweep, maintain or finish (got ${verb ?? "nothing"})`);
}

export async function qaVerb(repo: string, f: Flags, out: Out): Promise<number> {
  const qa = await import("../qa/app.ts");
  const [verb, id, a, b] = f.pos;
  if (!id) throw new Error(`kitchen qa ${verb ?? ""} needs <id>`);
  const name = f.vals.name?.[0];
  if (verb === "up") return qa.appUp(repo, id, out);
  if (verb === "down") return qa.appDown(repo, id, out);
  if (verb === "reset") return qa.appReset(repo, id, out);
  if (verb === "page") {
    if (!a || !name) throw new Error("kitchen qa page <id> <path> --name <name> [--script f.mjs]");
    return qa.page(repo, id, a, { name, script: f.vals.script?.[0] }, out);
  }
  if (verb === "http") {
    if (!a || !b || !name) throw new Error("kitchen qa http <id> <METHOD> <path> --name <name> [--header 'K: v']… [--data '<json>']");
    return qa.http(repo, id, a, b, { name, headers: f.vals.header ?? [], data: f.vals.data?.[0] }, out);
  }
  // ADR 0033 §1-§2.
  if (verb === "scenario") {
    if (!a) throw new Error("kitchen qa scenario <id> <name> (the names: kitchen.yaml app.scenarios)");
    return (await import("../qa/scenario.ts")).scenario(repo, id, a, out);
  }
  if (verb === "whoami") return (await import("../qa/scenario.ts")).whoami(repo, id, { headers: f.vals.header ?? [], as: f.vals.as?.[0], name }, out);
  throw new Error(`kitchen qa: up, down, reset, page, http, scenario or whoami (got ${verb ?? "nothing"})`);
}
