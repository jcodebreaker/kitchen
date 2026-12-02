// `npm run bench -- [--tickets a,b] [--models cheap|haiku|default] [--dry] [--max-usd n] [--repeat n] [--out dir] [--paid]`
// `npm run bench -- --estimate [--models p] [--ledger <ledger.jsonl>]`
//
// Kitchen's benchmark: a fresh copy of fixtures/e-library in a temp dir (never inside this repo), `kitchen init --yes`,
// the model preset, the tickets filed with `kitchen ticket --no-run`, then `kitchen run --max-usd n` until the queue
// drains. Each ticket is then judged by its own oracle (bench/oracles/<key>.mjs) on the merged staging, never by
// Kitchen's QA; a ticket Kitchen held at Ready for a person, on its branch merged onto a scratch copy of staging
// (ready-correct, counted apart). Results: bench/results/<date>-<sha>-<preset>[-dry].json and a row in bench/results/SUMMARY.md.
//
// --repeat n runs all of that n times in a row, each on a fresh fixture copy with its own JSON and row, then adds the
// median of the valid runs (bench/aggregate.ts): one run is noise. A run where a lane lost the API, or a lane session
// ended before doing anything, is invalid: its row says so, it is left out of the median, and the bench exits 1.
//
// --large runs the large tickets (bench/large.ts, ADR 0047) instead of the ten, and --arm says how: as work streams
// (streams, Kitchen's default), one builder each (one: build.streams off), or each part filed as its own ticket, side by
// side (slices). Every result records each lane session's wall-clock time and, per ticket, its span and time in Build.
//
// --dry runs the same pipeline with a stand-in agent (bench/dry/agent.mjs as KITCHEN_CLAUDE_BIN): $0, no model. A real
// run spends money: it needs --paid, which only the owner adds, once per run.
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { aggregate, aggregateRow, oracleCell, oracleRunCell, perTicketCell, type RunResult, usdCell, wall } from "./aggregate.ts";
import { BENCH_LANES, estimate, knownCosts, type LaneCost, ledgerCosts, PRESETS, presetModel, renderEstimate } from "./estimate.ts";
import { ARMS, type Arm, isLarge, LARGE, sliceIntake, sliceOrder, sliceText } from "./large.ts";
import { FIXTURE, TICKETS, type Ticket } from "./tickets.ts";
import { laneSecs, stageSecs, ticketSecs } from "./timing.ts";

const BENCH = import.meta.dirname;
const ROOT = path.dirname(BENCH);
const CLI = path.join(ROOT, "src", "cli.ts");
const RESULTS = path.join(BENCH, "results");

type Args = {
  tickets: Ticket[];
  preset: string;
  dry: boolean;
  estimate: boolean;
  paid: boolean;
  maxUsd: number;
  out?: string;
  ledger?: string;
  timeoutMin: number;
  keep: boolean;
  repeat: number;
  /** ADR 0047: how the large tickets run (bench/large.ts): as work streams, one builder each, or as slices. */
  arm: Arm;
};

function parseArgs(argv: string[]): Args {
  const val = (name: string) => {
    const i = argv.indexOf(name);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
    return v;
  };
  const known = [
    "--tickets",
    "--models",
    "--dry",
    "--estimate",
    "--paid",
    "--max-usd",
    "--out",
    "--ledger",
    "--timeout-min",
    "--keep",
    "--repeat",
    "--large",
    "--arm",
  ];
  const odd = argv.filter(
    (a, i) =>
      a.startsWith("--") &&
      !known.includes(a) &&
      !(i > 0 && ["--tickets", "--models", "--max-usd", "--out", "--ledger", "--timeout-min", "--repeat", "--arm"].includes(argv[i - 1])),
  );
  if (odd.length) throw new Error(`unknown ${odd.join(", ")} (it takes ${known.join(", ")})`);
  const keys = val("--tickets")
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // ADR 0047: --tickets may mix the large tickets with the ten (a full queue).
  const all: Ticket[] = [...TICKETS, ...LARGE];
  const unknown = keys?.filter((k) => !all.some((t) => t.key === k)) ?? [];
  if (unknown.length) throw new Error(`no ticket ${unknown.join(", ")}: the tickets are ${all.map((t) => t.key).join(", ")}`);
  const arm = (val("--arm") ?? "streams") as Arm;
  if (!ARMS.includes(arm)) throw new Error(`--arm is one of ${ARMS.join(", ")}`);
  const preset = val("--models") ?? "cheap";
  if (!(preset in PRESETS)) throw new Error(`--models is one of ${Object.keys(PRESETS).join(", ")}`);
  const maxUsd = Number(val("--max-usd") ?? 10);
  if (!(maxUsd > 0)) throw new Error("--max-usd is a positive number of dollars");
  const repeat = Number(val("--repeat") ?? 1);
  if (!(Number.isInteger(repeat) && repeat >= 1)) throw new Error("--repeat is a whole number of runs, 1 or more");
  const dry = argv.includes("--dry");
  return {
    tickets: keys ? all.filter((t) => keys.includes(t.key)) : argv.includes("--large") ? LARGE : TICKETS,
    preset,
    dry,
    estimate: argv.includes("--estimate"),
    paid: argv.includes("--paid"),
    maxUsd,
    out: val("--out"),
    ledger: val("--ledger"),
    timeoutMin: Number(val("--timeout-min") ?? (dry ? 10 : 120)),
    keep: argv.includes("--keep"),
    repeat,
    arm,
  };
}

/** ADR 0047: a run's name and its preset cell say the arm when it isn't Kitchen's default (streams). */
const armTag = (a: Pick<Args, "arm">) => (a.arm === "streams" ? "" : `-${a.arm}`);

const log = (l: string) => console.log(l);
const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=bench", "-c", "user.email=bench@example.test", "-c", "commit.gpgSign=false", ...a], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** Kitchen's commit, `-dirty` when the tree has changes (the results name what was measured). */
function kitchenSha(): string {
  const sha = git(ROOT, "rev-parse", "--short", "HEAD");
  return git(ROOT, "status", "--porcelain", "--", "src", "roles", "skills", "hooks") ? `${sha}-dirty` : sha;
}

/** `kitchen <args>` in the bench repo, its output to `logFile` and returned. Throws on a non-zero exit unless `ok`. */
function kitchen(repo: string, env: NodeJS.ProcessEnv, args: string[], logFile: string, o: { ok?: boolean } = {}): { code: number; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args, "--repo", repo], { cwd: repo, env, encoding: "utf8", timeout: 600_000 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  fs.appendFileSync(logFile, `$ kitchen ${args.join(" ")}\n${out}\n`);
  if (r.status !== 0 && !o.ok) throw new Error(`kitchen ${args[0]} failed (exit ${r.status}): ${out.trim().split("\n").slice(-3).join(" | ")}`);
  return { code: r.status ?? 1, out };
}

const freePort = () =>
  new Promise<number>((res, rej) => {
    const s = net.createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => res(p));
    });
  });

/** The fixture app from `src` on a free port and fresh seed data; null with why when it doesn't answer /healthz. */
async function startApp(src: string, dataDir: string, logFile: string): Promise<{ url: string; child: ChildProcess } | { why: string }> {
  const port = await freePort();
  const out = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, ["server.js"], {
    cwd: src,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir },
    stdio: ["ignore", out, out],
  });
  fs.closeSync(out);
  const url = `http://127.0.0.1:${port}`;
  for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    if (child.exitCode !== null) break;
    try {
      await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(1000) });
      return { url, child };
    } catch {}
  }
  child.kill("SIGKILL");
  const tail = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").slice(-2).join(" | ") : "";
  return { why: `the app didn't answer /healthz in 10 s${tail ? `: ${tail}` : ""}` };
}

type OracleResult = { pass: boolean; note: string };

/**
 * Every ticket's oracle against `ref` (staging, or a scratch merge) as it is: the tree extracted once, one app per
 * oracle on fresh seed data. Each oracle's output goes to <run>/oracles/<phase>-<key>.log.
 */
async function runOracles(
  run: string,
  repo: string,
  phase: string,
  tickets: Ticket[],
  env: (t: Ticket) => NodeJS.ProcessEnv,
  ref = "staging",
): Promise<Record<string, OracleResult>> {
  const dir = path.join(run, "oracles");
  const src = path.join(dir, `${phase}-tree`);
  fs.mkdirSync(src, { recursive: true });
  const tar = path.join(dir, `${phase}.tar`);
  git(repo, "archive", "-o", tar, ref);
  execFileSync("tar", ["-xf", tar, "-C", src]);
  const out: Record<string, OracleResult> = {};
  for (const t of tickets) {
    const logFile = path.join(dir, `${phase}-${t.key}.log`);
    let app: Awaited<ReturnType<typeof startApp>> | null = null;
    const e: NodeJS.ProcessEnv = { ...process.env, ...env(t) };
    if (t.app) {
      app = await startApp(src, fs.mkdtempSync(path.join(dir, `${phase}-${t.key}-data-`)), path.join(dir, `${phase}-${t.key}-app.log`));
      if ("why" in app) {
        fs.writeFileSync(logFile, `${app.why}\n`);
        out[t.key] = { pass: false, note: app.why };
        continue;
      }
      e.BENCH_URL = app.url;
    }
    const r = spawnSync(process.execPath, [path.join(BENCH, "oracles", `${t.key}.mjs`)], { env: e, encoding: "utf8", timeout: 60_000 });
    if (app && "child" in app) app.child.kill("SIGTERM");
    const text = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    fs.writeFileSync(logFile, text);
    const problems = text
      .split("\n")
      .filter((l) => l.startsWith("PROBLEM: "))
      .map((l) => l.slice(9));
    out[t.key] = {
      pass: r.status === 0,
      note: r.status === 0 ? "" : (problems.join("; ") || text.trim().split("\n").pop() || `exit ${r.status}`).slice(0, 300),
    };
  }
  return out;
}

type Job = {
  id: string;
  stage: string;
  branch: string;
  kind: string | null;
  merged?: { sha: string };
  waits?: { for: string };
  check?: { result?: string; findings?: number };
  agentRuns?: { stage: string; round: number }[];
  streams?: { ids: string[] };
};
type Ledger = { t?: string; event?: string; job?: string; stage?: string; key?: string; result?: string; usd?: number; detail?: { catchUp?: boolean } }[];

const NEEDS_YOU = ["needs-info", "needs-human", "ready", "paused"];

/**
 * Staging with each branch merged onto it, as a commit no branch points at: staging itself never moves. Null with why
 * when a branch doesn't merge cleanly.
 */
function scratchMerge(repo: string, branches: string[]): { sha: string } | { why: string } {
  let tip = git(repo, "rev-parse", "staging");
  for (const b of branches) {
    const r = spawnSync("git", ["-C", repo, "merge-tree", "--write-tree", tip, b], { encoding: "utf8" });
    if (r.status !== 0) return { why: `${b} doesn't merge onto staging cleanly` };
    const tree = r.stdout.trim().split("\n")[0];
    tip = git(repo, "commit-tree", tree, "-p", tip, "-p", b, "-m", `bench: ${b} onto staging`);
  }
  return { sha: tip };
}

/**
 * A ticket Kitchen left at Ready for a person (high risk, a big diff): its job, or in the slices arm every slice, at
 * Ready or merged, one at least at Ready. The branches still to merge, in order; null when it isn't such a ticket.
 */
function readyBranches(jobs: (Pick<Job, "stage" | "branch" | "merged"> | null)[]): string[] | null {
  if (!jobs.every((j) => j && (j.stage === "ready" || (j.stage === "done" && j.merged)))) return null;
  const ready = jobs.flatMap((j) => (j?.stage === "ready" ? [j.branch] : []));
  return ready.length ? ready : null;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const sha = kitchenSha();
  const est = () =>
    renderEstimate(
      estimate(
        a.preset,
        a.tickets.map((t) => t.kind),
        knownCosts(RESULTS, a.ledger),
      ),
      a.tickets.length,
      a.maxUsd,
    );
  if (a.estimate) {
    log(est());
    return 0;
  }
  const total = `${a.repeat} runs × up to $${a.maxUsd.toFixed(2)} = up to $${(a.repeat * a.maxUsd).toFixed(2)}`;
  if (!a.dry && !a.paid) {
    log(est());
    if (a.repeat > 1) log(`--repeat ${a.repeat}: ${total}`);
    log("\nA real run spends money on model calls. The owner approves each one: add --paid to start it (or --dry for a $0 run).");
    return 2;
  }
  if (!a.dry) log(`bench: ${total} (--max-usd caps each run)`);

  const runs: { result: RunResult; file: string }[] = [];
  for (let i = 1; i <= a.repeat; i++) {
    if (a.repeat > 1) log(`\n=== run ${i} of ${a.repeat} ===`);
    runs.push(await benchOnce(a, sha));
  }
  const invalid = runs.filter((r) => r.result.summary.invalid);
  const valid = runs.length - invalid.length;
  const median = a.repeat < 2 ? 0 : writeMedian(a, sha, runs);
  const spent = runs.reduce((sum, r) => sum + r.result.summary.usd, 0);
  log(`\nspent $${spent.toFixed(2)} over ${runs.length} run${runs.length === 1 ? "" : "s"}, ${valid} valid`);
  for (const r of invalid) log(`invalid (${r.result.summary.invalid}): ${r.file}: ${INVALID_WHY[r.result.summary.invalid as keyof typeof INVALID_WHY]}`);
  return invalid.length ? 1 : median;
}

/** The median of `runs`' valid ones: one line, one row in SUMMARY.md, one JSON naming the run files. 1 when there is none. */
function writeMedian(a: Args, sha: string, runs: { result: RunResult; file: string }[]): number {
  const date = new Date().toISOString().slice(0, 10);
  const g = aggregate(runs.map((r) => r.result));
  const valid = g?.valid ?? 0;
  log(`\n=== ${a.repeat} runs, ${valid} valid ===`);
  if (!g) {
    log("no valid run, so no median: nothing here says anything about Kitchen");
    return 1;
  }
  const name = `${date}-${sha}-${a.preset}${armTag(a)}${a.dry ? "-dry" : ""}-x${a.repeat}`;
  let file = path.join(RESULTS, `${name}.json`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(RESULTS, `${name}-${n}.json`);
  const runFiles = runs.map((r) => ({ file: r.file, invalid: r.result.summary.invalid ?? null }));
  fs.writeFileSync(
    file,
    `${JSON.stringify({ date, mode: a.dry ? "dry" : "real", kitchen: sha, preset: a.preset, arm: a.arm, maxUsd: a.maxUsd, repeat: a.repeat, aggregate: g, runs: runFiles }, null, 2)}\n`,
  );
  const summary = path.join(RESULTS, "SUMMARY.md");
  const row = aggregateRow(g, { date, dry: a.dry, kitchen: sha, preset: `${a.preset}${armTag(a)}`, file: path.basename(file) });
  fs.appendFileSync(summary, `${row}\n`);
  const short = valid < COMPARE_MIN ? ` · ${valid} of ${a.repeat} valid: not enough to compare on (that takes ${COMPARE_MIN} valid runs)` : "";
  log(`median of ${valid}: oracle pass ${oracleCell(g)} · ${usdCell(g)} · wall ${wall(g.wallSecs)} · ${perTicketCell(g)}${short}`);
  log(row);
  log(`\naggregate: ${path.relative(ROOT, file)} · row added to ${path.relative(ROOT, summary)}`);
  return 0;
}

/** Two Kitchen versions are compared on medians of at least this many valid runs each (bench/README.md). */
const COMPARE_MIN = 5;

/**
 * Lines in `kitchen run`'s output that make a run invalid; an API line wins over a tool line. `API`: a lane lost the API (network,
 * service, account). `tool`: a lane session ended before doing anything (ADR 0030 §1): a signed-out tool, an unknown
 * model, or Kitchen's own lane command broken. Either way the run says nothing about how well Kitchen works.
 */
const INVALID_MARKS = [
  { mark: ": lost the API (", label: "API" },
  { mark: "ended before doing anything", label: "tool" },
] as const;
const INVALID_WHY = {
  API: "a lane lost the API (network, service or account), not a Kitchen failure",
  tool: "a lane session ended before doing anything: a signed-out tool, an unknown model, or a Kitchen regression in the lane command. Look at it",
};

/** One whole bench run on a fresh fixture copy: its JSON and SUMMARY.md row written, the result returned. */
async function benchOnce(a: Args, sha: string): Promise<{ result: RunResult & { mode: string }; file: string }> {
  const t0 = Date.now();
  const base = a.out ? path.resolve(a.out) : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const run = fs.realpathSync(fs.mkdtempSync(path.join(base, `kitchen-bench-${a.preset}${armTag(a)}${a.dry ? "-dry" : ""}-`)));
  if (!path.relative(ROOT, run).startsWith("..")) throw new Error(`the bench repo must be outside Kitchen's own repo (${run})`);
  const repo = path.join(run, "app");
  const logFile = path.join(run, "bench.log");
  log(
    `bench: ${a.dry ? "DRY (stand-in agent, $0)" : `REAL (preset ${a.preset}, --max-usd ${a.maxUsd})`} · Kitchen ${sha} · ${a.tickets.length} tickets${a.tickets.some(isLarge) ? ` · arm ${a.arm}` : ""} · ${run}`,
  );

  // 1. The fixture, its planted bugs, one commit; Kitchen set up and committed; staging on that commit.
  fs.cpSync(path.join(ROOT, "fixtures", FIXTURE), repo, { recursive: true });
  for (const t of a.tickets.filter((x) => x.plant)) {
    const p = t.plant as NonNullable<Ticket["plant"]>;
    const f = path.join(repo, p.file);
    const text = fs.readFileSync(f, "utf8");
    if (!text.includes(p.from)) throw new Error(`${t.key}: the plant's text is not in ${p.file}`);
    fs.writeFileSync(f, text.replace(p.from, p.to));
  }
  git(repo, "init", "-q", "-b", "main");
  if (path.resolve(git(repo, "rev-parse", "--show-toplevel")) !== repo) throw new Error(`${repo} is not its own git repo`);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "fixture");
  const env: NodeJS.ProcessEnv = { ...process.env, KITCHEN_HOME: path.join(run, "home") };
  for (const k of ["KITCHEN_ORCHESTRATOR", "KITCHEN_JOB", "KITCHEN_CLAUDE_BIN", "KITCHEN_CODEX_BIN"]) delete env[k];
  const dryMap = path.join(run, "dry-map.json");
  if (a.dry) Object.assign(env, { KITCHEN_CLAUDE_BIN: path.join(BENCH, "dry", "agent.mjs"), BENCH_DRY_MAP: dryMap });
  kitchen(repo, env, ["init", "--yes"], logFile);
  const preset = PRESETS[a.preset];
  if (preset) for (const [lane, model] of Object.entries(preset)) kitchen(repo, env, ["models", "set", lane, model], logFile);
  // ADR 0047: the one-builder and slices arms run with work streams off.
  if (a.arm !== "streams") fs.appendFileSync(path.join(repo, "kitchen.yaml"), "\nbuild:\n  streams: off\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "Set up Kitchen");
  git(repo, "branch", "-f", "staging");
  const mainBefore = git(repo, "rev-parse", "main");
  log(
    `  set up: kitchen init --yes, models ${a.preset}${
      preset
        ? ` (${Object.entries(preset)
            .map(([l, m]) => `${l} ${m}`)
            .join(", ")})`
        : ""
    }, staging at ${mainBefore.slice(0, 7)}`,
  );

  // 2. Every code oracle must fail before any work, or it proves nothing.
  const codeTickets = a.tickets.filter((t) => t.app);
  const baseline = await runOracles(run, repo, "base", codeTickets, () => ({ BENCH_REPO: repo, BENCH_MAIN_BEFORE: mainBefore }));
  const vacuous = codeTickets.filter((t) => baseline[t.key].pass).map((t) => t.key);
  log(
    `  baseline: ${codeTickets.length - vacuous.length} of ${codeTickets.length} code oracles fail before any work${vacuous.length ? ` (PASS already: ${vacuous.join(", ")}: those oracles prove nothing)` : ""}`,
  );

  // 3. The tickets, filed only.
  // ADR 0047: in the slices arm a large ticket is filed as its parts, each a ticket of its own (`slices`).
  const ids: Record<string, string> = {};
  const slices: Record<string, string[]> = {};
  const dry: Record<string, { key: string; intake: string }> = {};
  const fileTicket = (text: string, check?: boolean) => {
    const r = kitchen(repo, env, ["ticket", "--no-run", ...(check ? ["--check"] : []), text], logFile);
    const id = /^(?:ticket|check) (\S+)/m.exec(r.out)?.[1];
    if (!id) throw new Error(`no job id in: ${r.out.trim()}`);
    return id;
  };
  for (const t of a.tickets) {
    if (isLarge(t) && a.arm === "slices") {
      // Each slice after the one before it (AFTER:), so its criteria can be reached: the honest way to slice today.
      slices[t.key] = [];
      for (const n of sliceOrder(t)) {
        const after = slices[t.key].at(-1)?.split("-")[0];
        const id = fileTicket(sliceText(t, n, after));
        dry[id] = { key: `${t.key}#${n}`, intake: sliceIntake(t, n, after) };
        slices[t.key].push(id);
      }
      ids[t.key] = slices[t.key][0];
      continue;
    }
    ids[t.key] = fileTicket(t.text, t.check);
    dry[ids[t.key]] = { key: t.key, intake: t.dryIntake };
  }
  fs.writeFileSync(dryMap, JSON.stringify(dry, null, 2));
  log(`  filed: ${a.tickets.map((t) => `${t.key} ${(slices[t.key] ?? [ids[t.key]]).map((x) => x.split("-")[0]).join("+")}`).join(", ")}`);

  // 4. The queue, headless, until it drains (or the timeout stops it).
  const tRun = Date.now();
  const runLog = path.join(run, "run.log");
  const child = spawn(process.execPath, [CLI, "run", "--max-usd", String(a.maxUsd), "--repo", repo], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  const runOut = fs.createWriteStream(runLog);
  let runText = "";
  for (const s of [child.stdout, child.stderr])
    s.on("data", (d: Buffer) => {
      runOut.write(d);
      runText += d.toString();
      for (const l of d.toString().split("\n").filter(Boolean)) log(`  | ${l}`);
    });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    log(`  timeout: ${a.timeoutMin} min; stopping the run`);
    kitchen(repo, env, ["run", "--stop"], logFile, { ok: true });
  }, a.timeoutMin * 60_000);
  const runCode = await new Promise<number>((res) => child.on("close", (c) => res(c ?? 1)));
  clearTimeout(timer);
  await new Promise((r) => runOut.end(r));
  const runSecs = Math.round((Date.now() - tRun) / 1000);
  const lines = runText.split("\n");
  const hit = INVALID_MARKS.flatMap((m) => {
    const line = lines.find((l) => l.includes(m.mark));
    return line ? [{ label: m.label, line: line.trim() }] : [];
  })[0];
  if (hit) log(`  INVALID (${hit.label}): ${INVALID_WHY[hit.label]}; left out of any median. ${hit.line}`);

  // 5. Judge each ticket by its oracle on the merged staging (one held at Ready, on its branch too), and read what
  // Kitchen did from its job files and ledger.
  const jobFile = (key: string) => (ids[key] ? path.join(repo, ".kitchen", "jobs", ids[key], "job.json") : "");
  const oracleEnv = (t: Ticket) => ({ BENCH_REPO: repo, BENCH_MAIN_BEFORE: mainBefore, BENCH_JOB: jobFile(t.key) });
  const oracles = await runOracles(run, repo, "final", a.tickets, oracleEnv);
  const readJob = (id: string): Job | null => {
    const f = path.join(repo, ".kitchen", "jobs", id, "job.json");
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
  };
  // A ticket held at Ready is judged again by the same oracle on its branch (every Ready slice's, in order) merged
  // onto a scratch copy of staging: ready-correct, counted apart from what passed on staging.
  const ready: Record<string, OracleResult> = {};
  for (const t of a.tickets) {
    if (oracles[t.key].pass) continue;
    const branches = readyBranches((slices[t.key] ?? [ids[t.key]]).map(readJob));
    if (!branches) continue;
    const m = scratchMerge(repo, branches);
    ready[t.key] = "why" in m ? { pass: false, note: m.why } : (await runOracles(run, repo, `ready-${t.key}`, [t], oracleEnv, m.sha))[t.key];
  }
  const ledgerPath = path.join(repo, ".kitchen", "ledger.jsonl");
  const ledgerText = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, "utf8") : "";
  const ledger: Ledger = ledgerText
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
  const lanes: LaneCost[] = ledgerCosts(ledgerText);
  const perTicket = a.tickets.map((t) => {
    // ADR 0047: a ticket's jobs: its job (or every slice's), and their work streams.
    const top = slices[t.key] ?? [ids[t.key]];
    const tops = top.map(readJob);
    const kids = tops.flatMap((j) => j?.streams?.ids ?? []);
    const family = new Set([...top, ...kids]);
    const j = tops[0];
    const moves = ledger.filter((l) => l.event === "move" && l.job && top.includes(l.job));
    const usd = ledger.filter((l) => l.event === "session" && l.job && family.has(l.job) && typeof l.usd === "number").reduce((s, l) => s + (l.usd ?? 0), 0);
    const stage = tops.every((x) => x?.stage === "done") ? "done" : (tops.find((x) => x?.stage !== "done")?.stage ?? "missing");
    return {
      key: t.key,
      kind: t.kind,
      job: ids[t.key],
      ...(slices[t.key] ? { slices: slices[t.key] } : {}),
      expect: t.expect,
      oracle: oracles[t.key].pass ? "PASS" : "FAIL",
      note: oracles[t.key].note,
      // Held at Ready: the oracle on its branch merged onto a scratch staging.
      ...(ready[t.key] ? { readyOracle: ready[t.key].pass ? "PASS" : "FAIL", readyNote: ready[t.key].note } : {}),
      baseline: t.app ? (baseline[t.key].pass ? "PASS (vacuous)" : "FAIL") : "n/a",
      stage,
      waits: tops.find((x) => x?.waits)?.waits?.for,
      merged: tops.every((x) => !!x?.merged),
      rounds: moves.filter((m) => m.result === "build" && !m.detail?.catchUp).length,
      catchUps: moves.filter((m) => m.detail?.catchUp).length,
      lanes: [...new Set(tops.flatMap((x) => (x?.agentRuns ?? []).map((r) => r.stage)))],
      usd: Number(usd.toFixed(4)),
      // ADR 0047 §7: where its time went. `streams`: the work streams intake split it into; `joinLanes`: builders on the
      // job branch in its first round (a join lane each); `secs`: filed to its last move; `buildSecs`: wall-clock in
      // Build (streams and slices side by side count once); `laneSecs`: each lane's sessions summed.
      streams: kids.length,
      joinLanes: kids.length ? (j?.agentRuns ?? []).filter((r) => r.stage === "build" && r.round === 1).length : 0,
      secs: ticketSecs(ledger, family),
      buildSecs: stageSecs(ledger, family, "build"),
      laneSecs: laneSecs(lanes, family),
    };
  });
  const spent = lanes.reduce((s, l) => s + l.usd, 0);
  const date = new Date().toISOString().slice(0, 10);
  const result = {
    date,
    mode: a.dry ? "dry" : "real",
    kitchen: sha,
    preset: a.preset,
    arm: a.arm,
    models: Object.fromEntries(BENCH_LANES.map((l) => [l, presetModel(a.preset, l)])),
    fixture: FIXTURE,
    maxUsd: a.maxUsd,
    summary: {
      tickets: a.tickets.length,
      oraclePass: perTicket.filter((p) => p.oracle === "PASS").length,
      readyCorrect: perTicket.filter((p) => p.readyOracle === "PASS").length,
      merged: perTicket.filter((p) => p.merged).length,
      needsYou: perTicket.filter((p) => NEEDS_YOU.includes(p.stage)).length,
      rounds: perTicket.reduce((s, p) => s + p.rounds, 0),
      catchUps: perTicket.reduce((s, p) => s + p.catchUps, 0),
      wallSecs: Math.round((Date.now() - t0) / 1000),
      runSecs,
      usd: Number(spent.toFixed(4)),
      runExit: runCode,
      timedOut,
      vacuousOracles: vacuous,
      ...(hit ? { invalid: hit.label, invalidLine: hit.line } : {}),
    },
    tickets: perTicket,
    lanes,
    run: path.basename(run),
  };

  // 6. The results: one JSON per run, one row per run in SUMMARY.md.
  fs.mkdirSync(RESULTS, { recursive: true });
  const name = `${date}-${sha}-${a.preset}${armTag(a)}${a.dry ? "-dry" : ""}`;
  let file = path.join(RESULTS, `${name}.json`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(RESULTS, `${name}-${n}.json`);
  fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
  const row = summaryRow({ ...result, preset: `${a.preset}${armTag(a)}` }, path.basename(file));
  const summary = path.join(RESULTS, "SUMMARY.md");
  if (!fs.existsSync(summary)) fs.writeFileSync(summary, SUMMARY_HEAD);
  fs.appendFileSync(summary, `${row}\n`);
  log("");
  for (const p of perTicket) {
    const pass = p.oracle === "PASS" || p.readyOracle === "PASS";
    const why =
      p.oracle === "PASS"
        ? ""
        : p.readyOracle
          ? `${p.readyOracle === "PASS" ? "ready-correct" : "ready, wrong"}${p.readyNote ? `: ${p.readyNote}` : ""}`
          : p.note;
    log(
      `  ${pass ? "pass" : "FAIL"}  ${p.key.padEnd(16)} ${p.stage}${p.waits ? `(${p.waits})` : ""}${p.merged ? " merged" : ""} · rounds ${p.rounds}${p.catchUps ? ` · catch-ups ${p.catchUps}` : ""}${p.streams ? ` · ${p.streams} streams, ${p.joinLanes} join lane${p.joinLanes === 1 ? "" : "s"}` : ""}${p.buildSecs !== null ? ` · build ${wall(p.buildSecs)}` : ""}${why ? ` · ${why}` : ""}`,
    );
  }
  log(`  oracle ${oracleRunCell(result.summary)}`);
  log("");
  log(SUMMARY_HEAD.trim().split("\n").slice(-2).join("\n"));
  log(row);
  log(
    `\nresults: ${path.relative(ROOT, file)} · row added to ${path.relative(ROOT, summary)} · run folder ${run}${a.keep ? "" : " (removed; --keep keeps it)"}`,
  );
  if (!a.keep) fs.rmSync(run, { recursive: true, force: true });
  return { result, file: path.basename(file) };
}

const SUMMARY_HEAD = `# Bench results

One row per run of \`npm run bench\` (bench/README.md says what each column means). \`dry\` rows ran the stand-in agent: they prove the pipeline and the oracles, never Kitchen's quality.

| date | mode | Kitchen | preset | oracle pass | merged | needs you | rounds | wall | $ | per ticket | file |
|---|---|---|---|---|---|---|---|---|---|---|---|
`;

function summaryRow(
  r: {
    date: string;
    mode: string;
    kitchen: string;
    preset: string;
    summary: RunResult["summary"] & { timedOut: boolean };
    tickets: { key: string; oracle: string; readyOracle?: string }[];
  },
  file: string,
): string {
  const s = r.summary;
  const took = `${wall(s.wallSecs)}${s.timedOut ? " (timed out)" : ""}`;
  const each = r.tickets.map((t) => `${t.key} ${t.oracle === "PASS" ? "ok" : t.readyOracle === "PASS" ? "ready-ok" : "FAIL"}`).join(", ");
  return `| ${r.date} | ${s.invalid ? `invalid (${s.invalid})` : r.mode} | ${r.kitchen} | ${r.preset} | ${oracleRunCell(s)} | ${s.merged} | ${s.needsYou} | ${s.rounds} | ${took} | $${s.usd.toFixed(2)} | ${each} | ${file} |`;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`bench: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
