// ADR 0047: work streams. The parser's rules (pure), then a split job on a real git repo: it waits in Build for its
// streams, the join merges them and runs the checks, a conflict starts a join lane that is no round, and a stream that
// stops sends its job to a person. No agent: each test writes what a lane agent would.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { report } from "../cli/commands.ts";
import { loadConfig } from "../config.ts";
import { snapshot } from "../dashboard/data.ts";
import { detail } from "../dashboard/detail.ts";
import { readLedger } from "../ledger/append.ts";
import * as control from "./control.ts";
import { finish, next, start } from "./jobs.ts";
import { intakeFile } from "./lanes.ts";
import type { Job } from "./machine.ts";
import { planWave } from "./plan.ts";
import { ensureStaging } from "./staging.ts";
import { findJob, jobDirOf } from "./store.ts";
import { filesOverlap, parseStreams, streamBrief } from "./streams.ts";

const STREAMS = (a = "a.txt", b = "b.txt", contract = "- a.txt's first line is `A`\n- b.txt's first line is `B`") =>
  `## Work streams\n\n### s1: alpha\nGOAL: write a.txt\nOWNS: ${a}\n\n### s2: beta\nGOAL: write b.txt\nOWNS: ${b}\n\n### Contract\n${contract}\n`;

test("parseStreams: a valid split, its streams in order and the contract as written", () => {
  const ws = parseStreams(`DECISION: ACCEPT\nFILES: a.txt\n\n## Criteria\n- C1 (cmd): x\n\n${STREAMS("a.txt, lib/", "b.txt")}\n## Later\n`);
  assert.ok(ws && "streams" in ws, JSON.stringify(ws));
  assert.deepEqual(
    ws.streams.map((s) => [s.name, s.goal, s.owns]),
    [
      ["alpha", "write a.txt", ["a.txt", "lib/"]],
      ["beta", "write b.txt", ["b.txt"]],
    ],
  );
  assert.equal(ws.contract, "- a.txt's first line is `A`\n- b.txt's first line is `B`");
  assert.equal(parseStreams("DECISION: ACCEPT\n\n## Criteria\n- C1 (cmd): x\n"), null, "no section: one stream, no note");
});

test("parseStreams refuses a split that breaks a rule: 2-5 streams, a file owned twice, no goal, no files, no contract", () => {
  const why = (text: string) => {
    const r = parseStreams(text);
    return r && "invalid" in r ? r.invalid : "valid";
  };
  assert.match(why("## Work streams\n\n### only\nGOAL: all\nOWNS: a.txt\n\n### Contract\nx\n"), /1 stream: a split has 2 to 5/);
  const six = Array.from({ length: 6 }, (_, i) => `### s${i + 1}\nGOAL: g\nOWNS: f${i}.txt\n`).join("\n");
  assert.match(why(`## Work streams\n\n${six}\n### Contract\nx\n`), /6 streams/);
  assert.match(why(STREAMS("a.txt", "a.txt")), /a\.txt owned by both "alpha" and "beta"/);
  assert.match(why(STREAMS("src/", "src/api/b.ts")), /src\/ and src\/api\/b\.ts owned by both/);
  assert.match(why(STREAMS("src/**/*.ts", "src/x/y.ts")), /owned by both/);
  assert.match(why(STREAMS("a.txt", "b.txt", "")), /no ### Contract/);
  assert.match(why("## Work streams\n\n### a\nOWNS: a.txt\n\n### b\nGOAL: g\nOWNS: b.txt\n\n### Contract\nx\n"), /"a" has no GOAL/);
  assert.match(why("## Work streams\n\n### a\nGOAL: g\n\n### b\nGOAL: g\nOWNS: b.txt\n\n### Contract\nx\n"), /"a" owns no files/);
  assert.equal(filesOverlap("src/a.ts", "src/ab.ts"), false);
  assert.equal(filesOverlap("./lib/x.js", "lib/x.js"), true);
  // A glob and a folder meet when either's fixed start is the start of the other's.
  assert.equal(filesOverlap("src/**/*.ts", "src/lib/"), true);
  assert.equal(filesOverlap("src/lib", "src/**/*.ts"), true);
  assert.equal(filesOverlap("src/**/*.ts", "README.md"), false);
  assert.equal(filesOverlap("lib/*.js", "src/"), false);
});

test("streamBrief: each stream gets its part, the others' names and files, and the same contract word for word", () => {
  const ws = parseStreams(STREAMS());
  assert.ok(ws && "streams" in ws);
  const [one, two] = [streamBrief(ws, 1), streamBrief(ws, 2)];
  assert.match(one, /s1 of 2, "alpha"[\s\S]*Your part: write a\.txt[\s\S]*s2 "beta": write b\.txt · owns b\.txt/);
  assert.match(two, /s2 of 2, "beta"[\s\S]*s1 "alpha": write a\.txt · owns a\.txt/);
  const contract = (s: string) => s.slice(s.indexOf("### The shared contract"));
  assert.equal(contract(one), contract(two));
  assert.ok(contract(one).includes(ws.contract));
});

test("planWave: a split job waits in Build; its streams start, each taking room (parallel)", () => {
  const job = (id: string, o: Partial<Job> = {}) => ({ id, stage: "build", base: "abc", running: null, after: [], agentRuns: [], ...o }) as unknown as Job;
  const jobs = [
    job("001-big", { streams: { ids: ["001-big.s1", "001-big.s2", "001-big.s3"], phase: "build" } }),
    job("001-big.s1", { stream: { parent: "001-big", n: 1, name: "a" } }),
    job("001-big.s2", { stream: { parent: "001-big", n: 2, name: "b" } }),
    job("001-big.s3", { stream: { parent: "001-big", n: 3, name: "c" }, stage: "done" }),
    job("002-other"),
  ];
  const p = planWave(jobs, { parallel: 2 });
  assert.deepEqual(
    p.start.map((x) => x.id),
    ["001-big.s1", "001-big.s2"],
  );
  assert.deepEqual(
    p.held.map((x) => [x.id, x.why]),
    [
      ["001-big", "its 3 work streams are building (1 of 3 done)"],
      ["002-other", "waits for room (parallel: 2)"],
    ],
  );
  // A stream whose job is paused (or needs a person) doesn't start.
  const paused = planWave([{ ...jobs[0], stage: "paused" } as Job, jobs[1]], { parallel: 4 });
  assert.deepEqual([paused.start, paused.held.map((x) => x.why)], [[], ["its job 001-big is paused"]]);
  // Every stream done: the join (Kitchen's merge and checks) takes a lane's room.
  const done = (k: Job) => ({ ...k, stage: "done" }) as Job;
  const joining = planWave([jobs[0], done(jobs[1]), done(jobs[2]), jobs[3], jobs[4]], { parallel: 1 });
  assert.deepEqual([joining.running.map((x) => `${x.id} ${x.lane}`), joining.start, joining.held.map((x) => x.id)], [["001-big build"], [], ["002-other"]]);
});

const root = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-streams-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const g = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@x", "-c", "commit.gpgSign=false", ...args], { encoding: "utf8" }).trim();
const quiet = () => {};
let n = 0;

async function repo(yaml = ""): Promise<string> {
  const r = path.join(root, `r${++n}`);
  fs.mkdirSync(r);
  g(r, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(r, "README"), "one\n");
  fs.writeFileSync(path.join(r, "kitchen.yaml"), `checks: [{ name: guard, run: "test ! -e BROKEN" }]\n${yaml}`);
  fs.writeFileSync(path.join(r, ".gitignore"), ".kitchen/\n.worktrees/\n");
  g(r, "add", "-A");
  g(r, "commit", "-qm", "base");
  await ensureStaging(r, loadConfig(r), quiet);
  return r;
}
const INTAKE = (streams = STREAMS()) =>
  `DECISION: ACCEPT\nTITLE: Two files\nKIND: feature\nRISK: low\nSURFACES: none\nFILES: a.txt, b.txt\n\n## Criteria\n- C1 (cmd): a.txt and b.txt exist\n\n${streams}`;
const fin = async (r: string, id: string) => {
  const f = await finish(r, id);
  assert.ok("line" in f, JSON.stringify(f));
  return f;
};
/** A ticket through intake, then the wave that splits it: its id and the plan. */
async function split(r: string, intake = INTAKE()) {
  await control.ticket(r, "write a.txt and b.txt", quiet);
  const id = findJob(r, "1").id;
  assert.ok("brief" in (await start(r, id, "intake")));
  fs.writeFileSync(intakeFile(jobDirOf(r, id)), intake);
  await fin(r, id);
  return { id, plan: await next(r) };
}
/** A stream's Build: its file written and committed in its own worktree. */
async function buildStream(r: string, id: string, files: Record<string, string>) {
  const s = await start(r, id, "build");
  assert.ok("brief" in s, JSON.stringify(s));
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(s.cwd, f), text);
  g(s.cwd, "add", "-A");
  g(s.cwd, "commit", "-qm", `stream ${id}`);
  return { started: s, done: await fin(r, id) };
}

test("a split job waits in Build until every stream is done; the join merges them, runs the checks, and goes to QA", async () => {
  const r = await repo();
  const { id, plan } = await split(r);
  const [s1, s2] = [`${id}.s1`, `${id}.s2`];
  assert.match(plan.merges.join("\n"), new RegExp(`${id}  split into 2 work streams, built at once: s1 alpha, s2 beta`));
  assert.deepEqual(
    plan.start.map((x) => `${x.id} ${x.lane}`),
    [`${s1} build`, `${s2} build`],
  );
  assert.match(plan.held.find((h) => h.id === id)?.why ?? "", /its 2 work streams are building \(0 of 2 done\)/);
  assert.match(String(((await start(r, id, "build")) as { refused: string }).refused), /its work streams are building/);
  assert.equal(findJob(r, "1").id, id, "a number names the job, never a stream");
  // The dashboard: one card, its streams nested under the Build step.
  const snap = await snapshot(r);
  assert.deepEqual(
    snap.jobs.map((c) => [c.id, c.streams?.map((x) => `s${x.n} ${x.name} ${x.st} ${x.files.join(",")}`)]),
    [[id, ["s1 alpha wait a.txt", "s2 beta wait b.txt"]]],
  );
  const d = await detail(r, id);
  assert.deepEqual(
    d.tl.find((s) => s.stage === "build")?.streams?.map((x) => x.id),
    [s1, s2],
  );
  const job = findJob(r, id);
  // Every stream from the same base, on its own branch and worktree, with its part and the contract in its brief.
  const b1 = await buildStream(r, s1, { "a.txt": "A\n" });
  assert.equal(findJob(r, s1).base, job.base);
  assert.equal(findJob(r, s1).branch, `kitchen/${s1}`);
  assert.equal(b1.started.cwd, path.join(r, ".worktrees", s1));
  const brief = fs.readFileSync(b1.started.brief, "utf8");
  assert.match(brief, /Your work stream: s1 of 2, "alpha"[\s\S]*s2 "beta": write b\.txt · owns b\.txt[\s\S]*The shared contract/);
  assert.match(b1.done.line, new RegExp(`${s1}  built \\(1 commit\\) → done: work stream s1`));
  assert.deepEqual([findJob(r, s1).stage, findJob(r, id).stage, findJob(r, id).streams?.phase], ["done", "build", "build"]);
  assert.match((await next(r)).held.find((h) => h.id === id)?.why ?? "", /\(1 of 2 done\)/);
  const b2 = await buildStream(r, s2, { "b.txt": "B\n" });
  assert.match(b2.done.line, new RegExp(`${id}  joined its 2 work streams, checks pass → qa`));
  const j = findJob(r, id);
  assert.deepEqual([j.stage, j.round, j.streams?.phase], ["qa", 1, "joined"]);
  assert.equal(g(r, "show", `${j.branch}:a.txt`), "A");
  assert.equal(g(r, "show", `${j.branch}:b.txt`), "B");
  assert.ok(fs.existsSync(path.join(jobDirOf(r, id), "rounds", "1", "checks.json")), "the checks ran on the join");
  // Joined: the streams' worktrees and branches are gone; each stream's sessions still open from the job's Build step.
  assert.match(b2.done.line, /its 2 work streams' worktrees and branches removed/);
  assert.ok(!fs.existsSync(path.join(r, ".worktrees", s1)) && !fs.existsSync(path.join(r, ".worktrees", s2)));
  assert.equal(g(r, "branch", "--list", `kitchen/${id}.s*`), "");
  const runs = (await detail(r, id)).tl.find((s) => s.stage === "build")?.streams?.map((x) => x.runs.map((k) => `${k.job} ${k.nm} ${k.st}`));
  assert.deepEqual(runs, [[`${s1} Builder 1 · alpha ok`], [`${s2} Builder 2 · beta ok`]]);
  // A stream is rejected or removed only with its job.
  for (const [verb, act] of [
    ["reject", control.reject],
    ["remove", control.remove],
  ] as const) {
    const said: string[] = [];
    assert.equal(await act(r, s1, (l: string) => said.push(l)), 1);
    assert.match(said.join(""), new RegExp(`a work stream of ${id}: act on its job: kitchen ${verb} 001`));
  }
});

test("a join conflict starts a join lane on the job branch: not a round; past the limit it goes to a person", async () => {
  const r = await repo();
  const { id } = await split(r);
  const [s1, s2] = [`${id}.s1`, `${id}.s2`];
  // Both streams also change README, which neither owns: their merges conflict there.
  await buildStream(r, s1, { "a.txt": "A\n", README: "alpha\n" });
  const last = await buildStream(r, s2, { "b.txt": "B\n", README: "beta\n" });
  assert.match(last.done.line, new RegExp(`${id}  s2 "beta" conflicts in README → a join lane \\(1 of 2, not a round\\)`));
  let j = findJob(r, id);
  assert.deepEqual([j.stage, j.round, j.streams?.phase], ["build", 1, "join"]);
  assert.deepEqual(
    (await next(r)).start.map((x) => `${x.id} ${x.lane}`),
    [`${id} build`],
  );
  const s = await start(r, id, "build");
  assert.ok("brief" in s, JSON.stringify(s));
  assert.match(
    fs.readFileSync(s.brief, "utf8"),
    /Join the work streams \(join lane 1 of 2: not a new round\)[\s\S]*s1 "alpha".*: merged[\s\S]*s2 "beta".*its merge conflicts\*\* in README[\s\S]*The shared contract/,
  );
  // The join builder resolves the merge Kitchen left in progress.
  fs.writeFileSync(path.join(s.cwd, "README"), "alpha\nbeta\n");
  g(s.cwd, "add", "-A");
  g(s.cwd, "commit", "-q", "--no-edit");
  assert.match((await fin(r, id)).line, /joined its work streams \(\d+ commits\), checks pass → qa/);
  j = findJob(r, id);
  assert.deepEqual([j.stage, j.round, j.streams?.phase, j.streams?.joins], ["qa", 1, "joined", 1]);
  assert.equal(readLedger(r).filter((l) => l.job === id && l.event === "move" && l.result === "build").length, 1, "one Build round in all");

  // A second job whose join lanes never fix it: two join lanes, then a person.
  const r2 = await repo();
  const { id: id2 } = await split(r2, INTAKE().replace("## Criteria", "## Criteria"));
  await buildStream(r2, `${id2}.s1`, { "a.txt": "A\n" });
  await buildStream(r2, `${id2}.s2`, { "b.txt": "B\n", BROKEN: "x" });
  assert.equal(findJob(r2, id2).streams?.phase, "join", "red checks on the join start a join lane");
  for (const k of [1, 2]) {
    const sk = await start(r2, id2, "build");
    assert.ok("brief" in sk);
    assert.match(fs.readFileSync(sk.brief, "utf8"), new RegExp(`join lane ${k} of 2[\\s\\S]*checks fail on the whole`));
    const f = await fin(r2, id2);
    if (k === 1) {
      assert.match(f.line, /another join lane \(2 of 2, not a round\): the checks failed: guard/);
      // The next join lane's brief is told the truth: nothing in progress, the checks red.
      const js = JSON.parse(fs.readFileSync(path.join(jobDirOf(r2, id2), "rounds", "1", "join.json"), "utf8"));
      assert.deepEqual([js.conflict, js.checks?.ok, js.checks?.name], [null, false, "guard"]);
    } else assert.deepEqual([f.to, findJob(r2, id2).pausedReason?.startsWith("the join lane failed 2 times")], ["needs-human", true]);
  }
});

test("a stream refused three times sends its job to a person; once answered, the stream builds again", async () => {
  const r = await repo();
  const { id } = await split(r);
  const s1 = `${id}.s1`;
  for (let t = 1; t <= 3; t++) {
    assert.ok("brief" in (await start(r, s1, "build")));
    await fin(r, s1); // nothing committed: refused
  }
  assert.equal(findJob(r, s1).stage, "needs-human");
  const j = findJob(r, id);
  assert.deepEqual([j.stage, j.escalatedFrom], ["needs-human", "build"]);
  assert.match(j.pausedReason ?? "", /work stream s1 "alpha" stopped: the build lane failed 3 times/);
  // Counted once, on the job: the stream's own escalation isn't the report's.
  const rep: string[] = [];
  report(r, (l) => rep.push(l), { json: true });
  assert.equal(JSON.parse(rep.join("\n")).escalations, 1);
  // Its streams aren't joined: the person's answer can't send it past Build.
  const no: string[] = [];
  assert.equal(await control.feedback(r, id, "go on", (l) => no.push(l), { to: "qa" }), 1);
  assert.match(no.join(""), /its work streams aren't joined yet/);
  // The other stream doesn't start while its job waits for the person.
  assert.ok(!(await next(r)).start.some((x) => x.id.startsWith(id)));
  assert.equal(await control.feedback(r, id, "a.txt may be empty", quiet), 0);
  const p = await next(r);
  assert.equal(findJob(r, s1).stage, "build", "the stopped stream builds again");
  assert.deepEqual(
    p.start.map((x) => x.id),
    [s1, `${id}.s2`],
  );
  assert.match(
    fs.readFileSync((await start(r, s1, "build")) && path.join(jobDirOf(r, s1), "rounds", "1", `brief-build-m${findJob(r, s1).moves}.md`), "utf8"),
    /a\.txt may be empty/,
  );
});

test("stop and resume carry a split job's streams; build.streams: off and a bad split keep one stream", async () => {
  const r = await repo();
  const { id } = await split(r);
  assert.equal(await control.stop(r, id, quiet), 0);
  assert.deepEqual([findJob(r, `${id}.s1`).stage, findJob(r, `${id}.s2`).stage], ["paused", "paused"]);
  assert.equal(await control.resume(r, id, quiet), 0);
  assert.deepEqual([findJob(r, id).stage, findJob(r, `${id}.s1`).stage], ["build", "build"]);

  const off = await repo("build: { streams: off }\n");
  const a = await split(off);
  assert.deepEqual([a.plan.start.map((x) => x.id), findJob(off, a.id).streams], [[a.id], undefined]);

  const bad = await repo();
  const b = await split(bad, INTAKE(STREAMS("a.txt", "a.txt")));
  assert.match(b.plan.merges.join("\n"), /one stream: Kitchen refused intake's work streams \(a\.txt owned by both/);
  assert.match(findJob(bad, b.id).streamsNote ?? "", /weren't used/);
  assert.deepEqual(
    b.plan.start.map((x) => x.id),
    [b.id],
  );
});
