// The orchestrator's verbs on a real git repo: every lane's files in, Kitchen's moves out, and every illegal move
// refused. No agent: each test writes what a lane agent would.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { report, stageLabel } from "../cli/commands.ts";
import { loadConfig } from "../config.ts";
import { checkingOf, critOf, snapshot, waitingOf } from "../dashboard/data.ts";
import { listItems } from "../inbox/store.ts";
import { readLedger } from "../ledger/append.ts";
import { processStart } from "../lock.ts";
import { appDown, appUp } from "../qa/app.ts";
import { runFile } from "../run/orchestrator.ts";
import * as control from "./control.ts";
import { finish, mergeHeld, next, start } from "./jobs.ts";
import { intakeFile, qaDir, reviewFile } from "./lanes.ts";
import type { Plan } from "./plan.ts";
import { refine } from "./refine.ts";
import { renderReport } from "./report.ts";
import { ensureStaging } from "./staging.ts";
import { findJob, jobDirOf, updateJob } from "./store.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-jobs-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const g = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@x", "-c", "commit.gpgSign=false", ...args], { encoding: "utf8" }).trim();
const quiet = () => {};
let n = 0;

async function repo(yaml = ""): Promise<string> {
  const r = path.join(root, `r${++n}`);
  fs.mkdirSync(r);
  g(r, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(r, "app.txt"), "one\ntwo\nthree\n");
  fs.writeFileSync(path.join(r, "kitchen.yaml"), `checks: [{ name: guard, run: "test ! -e BROKEN" }]\n${yaml}`);
  fs.writeFileSync(path.join(r, ".gitignore"), ".kitchen/\n.worktrees/\n");
  g(r, "add", "-A");
  g(r, "commit", "-qm", "base");
  await ensureStaging(r, loadConfig(r), quiet);
  return r;
}
const dirOf = (r: string, id: string) => jobDirOf(r, findJob(r, id).id);
const open = async (r: string, id: string, lane: string) => {
  const s = await start(r, id, lane);
  assert.ok("brief" in s, JSON.stringify(s));
  return s;
};
const fin = async (r: string, id: string) => {
  const f = await finish(r, id);
  assert.ok("line" in f, JSON.stringify(f));
  return f;
};
const INTAKE = (risk = "low", files = "app.txt") =>
  `DECISION: ACCEPT\nTITLE: Add four\nKIND: feature\nRISK: ${risk}\nSURFACES: none\nFILES: ${files}\n\n## Criteria\n- C1 (cmd): app.txt has a fourth line\n`;
async function toBuild(r: string, text = "add a fourth line", intake = INTAKE()) {
  await control.ticket(r, text, quiet);
  const id = findJob(r, String(findJobsCount(r))).id;
  await open(r, id, "intake");
  fs.writeFileSync(intakeFile(dirOf(r, id)), intake);
  await fin(r, id);
  return id;
}
const findJobsCount = (r: string) => fs.readdirSync(path.join(r, ".kitchen", "jobs")).filter((x) => /^\d/.test(x)).length;
async function build(r: string, id: string, content = "one\ntwo\nthree\nfour\n") {
  const s = await open(r, id, "build");
  fs.writeFileSync(path.join(s.cwd, "app.txt"), content);
  g(s.cwd, "commit", "-qam", "four");
  return fin(r, id);
}
async function qa(r: string, id: string, result: "PASS" | "FAIL") {
  await open(r, id, "qa");
  const j = findJob(r, id);
  const d = qaDir(jobDirOf(r, j.id), j.round);
  fs.writeFileSync(path.join(d, "c1.txt"), "four\n");
  fs.writeFileSync(path.join(d, "verdict.json"), JSON.stringify({ verdict: result, criteria: [{ id: "C1", result, evidence: ["c1.txt"], note: "x" }] }));
  return fin(r, id);
}
async function review(r: string, id: string, findings: unknown[] = []) {
  await open(r, id, "review");
  const j = findJob(r, id);
  fs.writeFileSync(reviewFile(jobDirOf(r, j.id), j.round), JSON.stringify({ summary: "ok", findings }));
  return fin(r, id);
}

test("a ticket through every lane merges into staging: main untouched, the Report written, every move in the ledger", async () => {
  const r = await repo();
  const id = await toBuild(r);
  assert.equal(findJob(r, id).stage, "build");
  assert.equal(findJob(r, id).title, "Add four", "intake's title");
  assert.match((await build(r, id)).line, /built \(1 commit\), checks pass → qa/);
  assert.match((await qa(r, id, "PASS")).line, /QA PASS/);
  const done = await review(r, id, [{ id: "F1", blocks: false, why: "fine" }]);
  assert.match(done.line, /merged into staging/);
  const j = findJob(r, id);
  assert.equal(j.stage, "done");
  // ADR 0022: the review's non-blocking note is a Kitchen finding in the outer loop's inbox.
  assert.deepEqual(
    listItems(r).map((i) => [i.key, i.text]),
    [[`kitchen:${id}:review:1.F1`, "fine"]],
  );
  assert.equal(g(r, "show", "staging:app.txt"), "one\ntwo\nthree\nfour");
  assert.equal(g(r, "show", "main:app.txt"), "one\ntwo\nthree");
  assert.equal(j.merged?.sha, g(r, "rev-parse", "staging"));
  assert.ok(fs.existsSync(path.join(dirOf(r, id), "report.html")));
  assert.match(fs.readFileSync(path.join(dirOf(r, id), "report.html"), "utf8"), /Merged into staging/);
  assert.deepEqual(
    readLedger(r)
      .filter((l) => l.event === "move")
      .map((l) => `${l.stage}→${l.result}`),
    ["intake→build", "build→qa", "qa→review", "review→done"],
  );
  assert.ok(fs.existsSync(path.join(r, ".kitchen", "orchestrator.json")) || (await next(r)).drained);
});

test("refusals: no lane open, the wrong lane, uncommitted work, red checks; three refusals go to a person", async () => {
  const r = await repo();
  const id = await toBuild(r);
  assert.match(String(((await finish(r, id)) as { refused: string }).refused), /no lane open/);
  assert.match(String(((await start(r, id, "qa")) as { refused: string }).refused), /is in build, not qa/);
  const s = await open(r, id, "build");
  assert.match(String(((await start(r, id, "build")) as { refused: string }).refused), /works since/, "one agent per lane");
  fs.writeFileSync(path.join(s.cwd, "app.txt"), "changed\n");
  const f1 = await fin(r, id);
  assert.match(f1.line, /uncommitted changes/);
  assert.equal(findJob(r, id).stage, "build");
  g(s.cwd, "commit", "-qam", "x");
  fs.writeFileSync(path.join(s.cwd, "BROKEN"), "");
  g(s.cwd, "add", "-A");
  g(s.cwd, "commit", "-qm", "broken");
  await open(r, id, "build");
  assert.match((await fin(r, id)).line, /the checks failed: guard/);
  assert.match(fs.readFileSync((await open(r, id, "build")).brief, "utf8"), /This round's checks FAILED \(guard\)/, "the next builder reads why");
  const f3 = await fin(r, id);
  assert.equal(f3.to, "needs-human");
  assert.match(String(findJob(r, id).pausedReason), /build lane failed 3 times/);
});

test("a build with no commit spends a try; one that ends BLOCKED goes to a person with the builder's words, no try spent", async () => {
  const r = await repo();
  const id = await toBuild(r);
  const said = (text: string) => {
    const j = findJob(r, id);
    fs.writeFileSync(path.join(dirOf(r, id), String(j.running?.stream)), `${JSON.stringify({ _t: 1, type: "result", result: text })}\n`);
  };
  await open(r, id, "build");
  said("READY: done, I think");
  assert.match((await fin(r, id)).line, /nothing was built/);
  assert.deepEqual([findJob(r, id).stage, findJob(r, id).tries], ["build", 1]);
  await open(r, id, "build");
  said("Tried the seed twice.\nBLOCKED: couldn't make it happen: GET /books/6 already says 1 on a fresh seed");
  const f = await fin(r, id);
  assert.equal(f.to, "needs-human");
  assert.match(f.line, /the builder stopped: couldn't make it happen: GET \/books\/6/);
  assert.equal(findJob(r, id).pausedReason, "the builder stopped: couldn't make it happen: GET /books/6 already says 1 on a fresh seed");
});

test("QA FAIL sends the job back for another round with QA's notes in the brief; out of rounds it goes to a person", async () => {
  const r = await repo("round_limit: 2\n");
  const id = await toBuild(r);
  await build(r, id);
  assert.match((await qa(r, id, "FAIL")).line, /→ build \(round 2\)/);
  const b = await open(r, id, "build");
  assert.match(fs.readFileSync(b.brief, "utf8"), /Round 1: QA FAILED[\s\S]*C1: x/);
  fs.writeFileSync(path.join(b.cwd, "app.txt"), "one\ntwo\nthree\nfour!\n");
  g(b.cwd, "commit", "-qam", "again");
  await fin(r, id);
  assert.equal((await qa(r, id, "FAIL")).to, "needs-human");
  await control.feedback(r, id, "try with a capital F", quiet, { to: "build" });
  assert.deepEqual([findJob(r, id).stage, findJob(r, id).roundStart], ["build", 2]);
});

test("ADR 0044: a blocking review finding becomes a QA row RV<round>-<id>: QA's brief names it, a verdict without it is refused, its FAIL goes back to Build", async () => {
  const r = await repo();
  const id = await toBuild(r);
  await build(r, id);
  await qa(r, id, "PASS");
  assert.match((await review(r, id, [{ id: "F1", blocks: true, at: "app.txt:4", why: "four is lower-case" }])).line, /review BLOCKING F1 → build \(round 2\)/);
  await build(r, id, "one\ntwo\nthree\nFour\n");
  const brief = fs.readFileSync((await open(r, id, "qa")).brief, "utf8");
  assert.match(brief, /## Review findings to check[\s\S]*- RV1-F1 \(app\.txt:4\): four is lower-case/);
  const d = qaDir(dirOf(r, id), 2);
  fs.writeFileSync(path.join(d, "c1.txt"), "Four\n");
  const verdict = (rows: unknown[], v: string) =>
    fs.writeFileSync(
      path.join(d, "verdict.json"),
      JSON.stringify({ verdict: v, criteria: [{ id: "C1", result: "PASS", evidence: ["c1.txt"], note: "x" }, ...rows] }),
    );
  verdict([], "PASS");
  assert.match((await fin(r, id)).line, /no row for RV1-F1/);
  await open(r, id, "qa");
  verdict([{ id: "RV1-F1", result: "FAIL", evidence: ["c1.txt"], note: "still lower-case on the second line" }], "FAIL");
  assert.match((await fin(r, id)).line, /QA FAIL RV1-F1 → build \(round 3\)/);
  assert.deepEqual(
    critOf(dirOf(r, id), 2).map((c) => [c.id, c.st]),
    [
      ["C1", "ok"],
      ["RV1-F1", "bad"],
    ],
    "the dashboard card shows the finding's row",
  );
  const b = await open(r, id, "build");
  assert.match(fs.readFileSync(b.brief, "utf8"), /Round 2: QA FAILED[\s\S]*RV1-F1: still lower-case/);
  assert.match(fs.readFileSync(b.brief, "utf8"), /## Review findings QA checks[\s\S]*seen failing: RV1-F1 by[\s\S]*- RV1-F1 \(app\.txt:4\)/);
  fs.writeFileSync(path.join(b.cwd, "app.txt"), "one\ntwo\nthree\nFOUR\n");
  g(b.cwd, "commit", "-qam", "upper");
  await fin(r, id);
  await open(r, id, "qa");
  const d3 = qaDir(dirOf(r, id), 3);
  fs.writeFileSync(path.join(d3, "c1.txt"), "FOUR\n");
  fs.writeFileSync(
    path.join(d3, "verdict.json"),
    JSON.stringify({ verdict: "PASS", criteria: ["C1", "RV1-F1"].map((x) => ({ id: x, result: "PASS", evidence: ["c1.txt"], note: "x" })) }),
  );
  assert.match((await fin(r, id)).line, /QA PASS \(1 criteria, 1 review finding\)/);
  const rb = fs.readFileSync((await open(r, id, "review")).brief, "utf8");
  assert.match(rb, /## Earlier blocking findings[\s\S]*- RV1-F1 \(app\.txt:4\)[\s\S]*## QA's verdict: PASS[\s\S]*- RV1-F1 PASS/);
});

test("high risk, high-risk paths or a big diff stop at Ready for a person: nothing merges", async () => {
  const r = await repo("staging: { max_lines: 3 }\n");
  const hi = await toBuild(r, "auth change", INTAKE("high"));
  await build(r, hi);
  await qa(r, hi, "PASS");
  const f = await review(r, hi);
  assert.equal(f.to, "ready");
  assert.match(String(findJob(r, hi).held), /high risk/);
  const big = await toBuild(r, "big", INTAKE("low"));
  await build(r, big, `${"x\n".repeat(10)}`);
  await qa(r, big, "PASS");
  await review(r, big);
  assert.match(String(findJob(r, big).held), /changed lines, over 3/);
  assert.equal(g(r, "rev-parse", "staging"), g(r, "rev-parse", "main"), "staging never moved");
});

test("kitchen merge: refuses a job not held at Ready; a held one merges through the gate, by you; a conflict goes back to Build", async () => {
  const r = await repo("staging: { max_lines: 3 }\n");
  const id = await toBuild(r);
  const b = await toBuild(r, "big too");
  assert.match(String(((await mergeHeld(r, id)) as { refused: string }).refused), /is build: kitchen merge takes a job held at Ready/);
  // Both held (over max_lines), both built on the same staging, on the same lines.
  for (const [x, ch] of [
    [id, "x"],
    [b, "y"],
  ]) {
    await build(r, x, `${`${ch}\n`.repeat(10)}`);
    await qa(r, x, "PASS");
    await review(r, x);
    assert.equal(findJob(r, x).stage, "ready");
  }
  const m = await mergeHeld(r, id);
  assert.ok("line" in m, JSON.stringify(m));
  assert.equal(m.to, "done");
  const j = findJob(r, id);
  assert.equal(j.mergedBy, "person");
  assert.equal(j.merged?.sha, g(r, "rev-parse", "staging"));
  assert.equal(g(r, "show", "staging:app.txt"), "x\n".repeat(10).trim());
  assert.equal(g(r, "show", "main:app.txt"), "one\ntwo\nthree", "never main");
  assert.match(fs.readFileSync(path.join(dirOf(r, id), "report.html"), "utf8"), /Merged by you on \d{4}-\d\d-\d\d into staging/);
  assert.deepEqual(
    readLedger(r)
      .filter((l) => l.event === "move" && l.job === id)
      .at(-1)?.detail,
    { who: "person" },
  );
  assert.match(String(((await mergeHeld(r, id)) as { refused: string }).refused), /is done/);
  // The second one's trial merge on staging's new tip conflicts: back to Build, nothing merged, not by you.
  const c = await mergeHeld(r, b);
  assert.ok("line" in c, JSON.stringify(c));
  assert.match(c.line, /conflicts with staging in app\.txt → build/);
  assert.equal(findJob(r, b).stage, "build");
  assert.equal(findJob(r, b).mergedBy, undefined);
  assert.equal(g(r, "show", "staging:app.txt"), "x\n".repeat(10).trim(), "staging kept the first job only");
});

test("a review whose branch is gone (no head recorded) is refused: nothing reviewed, nothing merged", async () => {
  const r = await repo();
  const a = await toBuild(r);
  await build(r, a);
  await qa(r, a, "PASS");
  await open(r, a, "review");
  const tip = g(r, "rev-parse", "staging");
  await updateJob(r, a, (j) => {
    if (j.running) delete j.running.head;
    return j;
  });
  g(r, "update-ref", "-d", `refs/heads/${findJob(r, a).branch}`);
  fs.writeFileSync(reviewFile(dirOf(r, a), 1), JSON.stringify({ summary: "ok", findings: [] }));
  assert.match((await fin(r, a)).line, /review again \(try 2 of 3\): .* is gone/);
  const j = findJob(r, a);
  assert.deepEqual([j.stage, j.reviewed, j.running], ["review", undefined, null]);
  assert.equal(g(r, "rev-parse", "staging"), tip);
});

test("a review whose branch moved is refused; a conflict with staging sends the job back to build", async () => {
  const r = await repo();
  const a = await toBuild(r);
  await build(r, a);
  await qa(r, a, "PASS");
  const s = await open(r, a, "review");
  fs.writeFileSync(path.join(s.cwd, "app.txt"), "sneaky\n");
  g(s.cwd, "commit", "-qam", "sneak");
  fs.writeFileSync(reviewFile(dirOf(r, a), 1), JSON.stringify({ findings: [] }));
  assert.match((await fin(r, a)).line, /moved during review/);
  // Staging moves under it (another job merged), touching the same line.
  const wt = path.join(root, `side${n}`);
  g(r, "worktree", "add", "-q", wt, "staging");
  fs.writeFileSync(path.join(wt, "app.txt"), "other\n");
  g(wt, "commit", "-qam", "other");
  g(r, "worktree", "remove", "--force", wt);
  const f = await review(r, a);
  assert.match(f.line, /conflicts with staging in app\.txt → build \(catch-up 1 of 3, no round spent\)/);
  assert.match(fs.readFileSync((await open(r, a, "build")).brief, "utf8"), /the merge into staging failed: it conflicts/);
});

test("two jobs on one file run at once; the one that conflicts is rebuilt on staging as it is now, then merges", async () => {
  const r = await repo();
  const a = await toBuild(r, "add a fourth line");
  const b = await toBuild(r, "shout the third line");
  assert.deepEqual(
    (await next(r)).start.map((s) => [s.id, s.lane]),
    [
      [a, "build"],
      [b, "build"],
    ],
    "both touch app.txt; neither waits",
  );
  await build(r, a);
  await build(r, b, "one\ntwo\nTHREE\n");
  await qa(r, a, "PASS");
  await qa(r, b, "PASS");
  assert.match((await review(r, a)).line, /merged into staging/);
  assert.match((await review(r, b)).line, /conflicts with staging in app\.txt → build \(catch-up 1 of 3, no round spent\)/);
  const reviewed = findJob(r, b).reviewed?.head as string;
  assert.deepEqual([findJob(r, b).round, findJob(r, b).roundStart, findJob(r, b).catchUps], [2, 2, 1], "a catch-up spends no round");
  const tip = g(r, "rev-parse", "staging");
  const s = await open(r, b, "build");
  assert.match(
    fs.readFileSync(s.brief, "utf8"),
    /resolve the merge first[\s\S]*conflicts in app\.txt[\s\S]*A catch-up, not a new round[\s\S]*Change nothing else/,
  );
  assert.equal(findJob(r, b).base, tip, "the round starts from staging's tip");
  assert.match(fs.readFileSync(path.join(s.cwd, "app.txt"), "utf8"), /<<<<<<<[\s\S]*four[\s\S]*>>>>>>>/);
  // A builder that aborts Kitchen's merge is refused: the branch must contain staging.
  g(s.cwd, "merge", "--abort");
  assert.match((await fin(r, b)).line, /doesn't contain staging's/);
  const again = await open(r, b, "build");
  assert.match(fs.readFileSync(again.brief, "utf8"), /conflicts in app\.txt/);
  fs.writeFileSync(path.join(s.cwd, "app.txt"), "one\ntwo\nTHREE\nfour\n");
  g(s.cwd, "add", "app.txt");
  g(s.cwd, "commit", "-q", "--no-edit");
  assert.match((await fin(r, b)).line, /checks pass → qa/);
  assert.match(fs.readFileSync((await open(r, b, "qa")).brief, "utf8"), /Re-drive, don't re-explore/);
  const qd = qaDir(dirOf(r, b), 2);
  fs.writeFileSync(path.join(qd, "c1.txt"), "four\n");
  fs.writeFileSync(
    path.join(qd, "verdict.json"),
    JSON.stringify({ verdict: "PASS", criteria: [{ id: "C1", result: "PASS", evidence: ["c1.txt"], note: "x" }] }),
  );
  await fin(r, b);
  // ADR 0044: a catch-up's review reads only the resolution: no earlier findings to re-check (here, one made up).
  const was = fs.readFileSync(reviewFile(dirOf(r, b), 1), "utf8");
  fs.writeFileSync(reviewFile(dirOf(r, b), 1), JSON.stringify({ findings: [{ id: "F1", blocks: true, why: "made up" }] }));
  const rb = fs.readFileSync((await open(r, b, "review")).brief, "utf8");
  fs.writeFileSync(reviewFile(dirOf(r, b), 1), was);
  assert.doesNotMatch(rb, /^## Earlier blocking findings/m);
  assert.match(rb, new RegExp(`A catch-up: review what changed since the last review[\\s\\S]*git diff ${reviewed} `));
  fs.writeFileSync(reviewFile(dirOf(r, b), 2), JSON.stringify({ summary: "ok", findings: [] }));
  assert.match((await fin(r, b)).line, /merged into staging/);
  assert.equal(g(r, "show", "staging:app.txt"), "one\ntwo\nTHREE\nfour");
  assert.equal(findJob(r, b).catchUps, undefined, "landing clears the catch-ups");
  const lines: string[] = [];
  report(r, (l) => lines.push(l), { json: true });
  const rep = JSON.parse(lines.join("\n"));
  assert.deepEqual([rep.firstPass, rep.caughtUp, rep.reviewBlocks], [2, 1, 0], "both landed on their first real round; one catch-up");
});

test("a later round with staging moved but no conflict: Kitchen merges staging in and the builder builds on it", async () => {
  const r = await repo();
  const id = await toBuild(r);
  await build(r, id, "one\ntwo\nthree\nfour\n");
  await qa(r, id, "FAIL");
  const wt = path.join(root, `side${n}`);
  g(r, "worktree", "add", "-q", wt, "staging");
  fs.writeFileSync(path.join(wt, "other.txt"), "x\n");
  g(wt, "add", "other.txt");
  g(wt, "commit", "-qm", "other job");
  g(r, "worktree", "remove", "--force", wt);
  const s = await open(r, id, "build");
  assert.match(fs.readFileSync(s.brief, "utf8"), /## staging moved\n\nKitchen merged staging/);
  assert.ok(fs.existsSync(path.join(s.cwd, "other.txt")));
  assert.equal(findJob(r, id).base, g(r, "rev-parse", "staging"));
});

test("staging checked out somewhere: Kitchen won't move it, the job waits at Ready", async () => {
  const r = await repo();
  const id = await toBuild(r);
  await build(r, id);
  await qa(r, id, "PASS");
  g(r, "checkout", "-q", "staging");
  const f = await review(r, id);
  assert.equal(f.to, "ready");
  assert.match(String(findJob(r, id).held), /staging is checked out/);
});

test("steering reaches the next lane; pause parks after the lane; stop drops the lane's result; needs-info and its answer", async () => {
  const r = await repo();
  const id = await toBuild(r);
  await control.steer(r, id, "keep it to one line", quiet);
  const s = await open(r, id, "build");
  // ADR 0045 §4: a steer is the person's instruction within the ticket (build, QA and review read every one).
  assert.match(fs.readFileSync(s.brief, "utf8"), /## What the person told this job's agents[\s\S]*> keep it to one line/);
  const m = fs.readFileSync(path.join(dirOf(r, id), "messages.jsonl"), "utf8");
  assert.match(m, /"status":"read","stage":"build","by":"build agent"/);
  assert.equal(await control.pause(r, id, quiet), 0);
  fs.writeFileSync(path.join(s.cwd, "app.txt"), "one\ntwo\nthree\nfour\n");
  g(s.cwd, "commit", "-qam", "four");
  assert.match((await fin(r, id)).line, /then paused, as you asked/);
  assert.deepEqual([findJob(r, id).stage, findJob(r, id).pausedFrom], ["paused", "qa"]);
  await control.resume(r, id, quiet);
  await open(r, id, "qa");
  await control.stop(r, id, quiet);
  assert.match(String(((await finish(r, id)) as { refused: string }).refused), /stopped by the person: this lane's result is dropped/);

  await control.ticket(r, "make it better", quiet);
  const q = findJob(r, "2").id;
  await open(r, q, "intake");
  fs.writeFileSync(intakeFile(dirOf(r, q)), "DECISION: NEEDS-INFO\nQUESTION: Better how?\n");
  assert.equal((await fin(r, q)).to, "needs-info");
  await control.feedback(r, q, "faster", quiet);
  const again = await open(r, q, "intake");
  assert.match(fs.readFileSync(again.brief, "utf8"), /Better how\?[\s\S]*> faster/);
});

test("intake sees the other jobs: accepted ones by criteria and FILES, ones still in intake by their ticket; AFTER from it holds the job, and the builder sees what it builds on", async () => {
  const r = await repo();
  const a = await toBuild(r, "add a fourth line");
  await control.ticket(r, "let people search books by title or author", quiet);
  await control.ticket(r, "on the page show my overdue loans in red and add a search box above the book list", quiet);
  const [b, c] = [findJob(r, "2").id, findJob(r, "3").id];
  await open(r, b, "intake");
  const s = await open(r, c, "intake");
  const text = fs.readFileSync(s.brief, "utf8");
  const section = text.slice(text.indexOf("## Other jobs in the queue"));
  assert.ok(text.includes("## Other jobs in the queue"), text);
  assert.match(section, /- 001 "Add four" · build\n {2}- C1 \(cmd\): app\.txt has a fourth line\n {2}- FILES: app\.txt/);
  assert.match(section, /- 002 "[^"]*" · intake\n {2}- ticket \(intake not accepted yet\): "let people search books by title or author"/);
  assert.doesNotMatch(section.slice(0, section.indexOf("# Role: intake")), /- 003 /, "not itself");
  fs.writeFileSync(intakeFile(dirOf(r, c)), INTAKE("low", "app.txt").replace("FILES: app.txt", "FILES: app.txt\nAFTER: 001"));
  await fin(r, c);
  assert.deepEqual(findJob(r, c).after, ["001"]);
  assert.match((await next(r)).held.find((h) => h.id === c)?.why ?? "", /waits for 001-.* \(build\): named on its AFTER: line/);
  await build(r, a);
  await qa(r, a, "PASS");
  await review(r, a);
  const bc = fs.readFileSync((await open(r, c, "build")).brief, "utf8");
  assert.match(
    bc,
    /## Jobs this one builds on[\s\S]*- 001 "Add four" · done \(merged into staging, [0-9a-f]{7}\)[\s\S]*its change is in your branch: reuse its code/,
  );
});

const REFINE = (reason = "readings") =>
  `DECISION: REFINE\nTITLE: Overdue loans\nREASON: ${reason}\n\n## Refine\n- A: a red flag on each loan\n- B: a page of overdue loans\n`;

test("ADR 0020: REFINE waits for you marked refine; your refined ticket goes back to intake as your words; the same reason isn't sent back twice", async () => {
  const r = await repo();
  await control.ticket(r, "show overdue loans", quiet);
  const id = findJob(r, "1").id;
  await open(r, id, "intake");
  fs.writeFileSync(intakeFile(dirOf(r, id)), REFINE());
  assert.match((await fin(r, id)).line, /needs-info: refine with you \(readings\)/);
  const j = findJob(r, id);
  assert.equal(j.stage, "needs-info");
  assert.equal(j.waits?.for === "refine" && j.waits.reason, "readings");
  assert.equal(stageLabel(j), "needs-info(refine: readings)");
  assert.equal(await control.approve(r, id, quiet), 1, "approve is only for a confirm job");
  const lines: string[] = [];
  assert.equal(await refine(r, id, (l) => lines.push(l)), 0);
  const brief = fs.readFileSync(path.join(dirOf(r, id), "refine", "brief.md"), "utf8");
  assert.match(brief, /show overdue loans[\s\S]*- A: a red flag on each loan[\s\S]*grill-with-docs[\s\S]*kitchen feedback 001 "<the refined ticket>"/);
  assert.match(lines.join("\n"), /refine brief: .*refine\/brief\.md/);

  await control.feedback(r, id, "Problem: … In: the red flag (A). Out: the page.", quiet);
  const back = findJob(r, id);
  assert.equal(back.stage, "intake");
  assert.equal(back.waits, undefined, "the marker is cleared");
  assert.deepEqual(
    back.refined?.map((x) => x.reason),
    ["readings"],
  );
  assert.equal(await refine(r, id, quiet), 1, "nothing to refine in intake");
  const again = await open(r, id, "intake");
  assert.match(fs.readFileSync(again.brief, "utf8"), /Refine with you \(readings\)[\s\S]*> Problem: … In: the red flag \(A\)/);
  // A reply that settles nothing (on 2026-11-23 a pasted chat line) goes back to refine, never to a guess.
  fs.writeFileSync(intakeFile(dirOf(r, id)), REFINE());
  assert.equal((await fin(r, id)).to, "needs-info");
  assert.equal(findJob(r, id).waits?.for, "refine");
  await control.feedback(r, id, "Say yes to take the recommendation", quiet);
  await open(r, id, "intake");
  fs.writeFileSync(intakeFile(dirOf(r, id)), REFINE());
  assert.equal((await fin(r, id)).to, "needs-human", "after two refinements a person decides");
});

test("ADR 0020: an ACCEPT with later slices files each as a ticket, each after the one before, when it goes to build; never twice", async () => {
  const r = await repo();
  await control.ticket(r, "show members their overdue loans better, and let lena do something about them", quiet);
  const id = findJob(r, "1").id;
  await open(r, id, "intake");
  const split = `${INTAKE()}\n## Later slices\n- Lena can mark an overdue loan returned.\n- Members get an email when a loan is overdue (still needs refining)\n`;
  fs.writeFileSync(intakeFile(dirOf(r, id)), split);
  assert.match((await fin(r, id)).line, /→ build; filed 002, 003$/);
  const [two, three] = [findJob(r, "2"), findJob(r, "3")];
  assert.match(fs.readFileSync(path.join(dirOf(r, two.id), "ticket.md"), "utf8"), /Lena can mark an overdue loan returned\. Comes after job 001\./);
  assert.match(fs.readFileSync(path.join(dirOf(r, three.id), "ticket.md"), "utf8"), /still needs refining\)\. Comes after job 002\./);
  assert.deepEqual(
    findJob(r, id).slices?.map((x) => x.id),
    [two.id, three.id],
  );
  assert.match(renderReport(r, findJob(r, id)), /Split with you: the rest is filed as 002 “[^”]+”, 003 “[^”]+”/);
});

test("ADR 0020: with intake.confirm, the later slices are filed on approve, from intake.md as it stands then; never twice", async () => {
  const r = await repo("intake: { confirm: true }\n");
  await control.ticket(r, "show members their overdue loans better, and let lena do something about them", quiet);
  const id = findJob(r, "1").id;
  await open(r, id, "intake");
  fs.writeFileSync(intakeFile(dirOf(r, id)), `${INTAKE()}\n## Later slices\n- Lena can mark an overdue loan returned\n`);
  assert.match((await fin(r, id)).line, /→ waits for your approval$/);
  assert.equal(findJobsCount(r), 1, "nothing filed before you approve");
  // Asked for changes, intake rewrites the split: the approved one is what gets filed.
  await control.feedback(r, id, "two later slices: Lena's button, then the email", quiet);
  await open(r, id, "intake");
  fs.writeFileSync(intakeFile(dirOf(r, id)), `${INTAKE()}\n## Later slices\n- Lena can mark an overdue loan returned\n- Members get an email\n`);
  await fin(r, id);
  assert.equal(findJobsCount(r), 1);
  const lines: string[] = [];
  assert.equal(await control.approve(r, id, (l) => lines.push(l)), 0);
  assert.match(lines.join("\n"), /approved → build; filed 002, 003$/);
  assert.match(fs.readFileSync(path.join(dirOf(r, findJob(r, "3").id), "ticket.md"), "utf8"), /Members get an email\. Comes after job 002\./);
  assert.equal(await control.approve(r, id, quiet), 1, "only while it waits");
  assert.equal(await control.fileSlices(r, findJob(r, id), ["Lena can mark an overdue loan returned", "Members get an email"]), "; already filed 002, 003");
  assert.equal(findJobsCount(r), 3, "a re-run files nothing new");
});

test("ADR 0020 §3: intake.confirm holds an accepted job for your approval; feedback sends it back to intake, approve to build", async () => {
  const r = await repo("intake: { confirm: true }\n");
  await control.ticket(r, "add a fourth line", quiet);
  const id = findJob(r, "1").id;
  await open(r, id, "intake");
  fs.writeFileSync(intakeFile(dirOf(r, id)), INTAKE().replace("\n\n## Criteria", "\nLEFT OUT: a fifth line\n\n## Criteria"));
  assert.match((await fin(r, id)).line, /waits for your approval/);
  assert.equal(findJob(r, id).waits?.for, "confirm");
  assert.match(fs.readFileSync(path.join(dirOf(r, id), "question.md"), "utf8"), /C1 \(cmd\): app\.txt has a fourth line[\s\S]*Left out: a fifth line/);
  assert.equal(await refine(r, id, quiet), 1, "refine is only for a refine job");
  await control.feedback(r, id, "also a fifth line", quiet);
  assert.equal(findJob(r, id).stage, "intake");
  await open(r, id, "intake");
  fs.writeFileSync(intakeFile(dirOf(r, id)), INTAKE());
  await fin(r, id);
  assert.equal(findJob(r, id).stage, "needs-info");
  assert.equal(await control.approve(r, id, quiet), 0);
  const j = findJob(r, id);
  assert.deepEqual([j.stage, j.kind, typeof j.approved], ["build", "feature", "string"]);
  assert.equal(await control.approve(r, id, quiet), 1, "only while it waits");
  assert.match((await build(r, id)).line, /→ qa/);
});

test("kitchen remove: a job in Build has its lane stopped, is rejected, archived and its worktree removed; the plan, status and finish leave it be; restore shows it again", async () => {
  const r = await repo();
  const id = await toBuild(r);
  const s = await open(r, id, "build");
  assert.ok(fs.existsSync(s.cwd));
  const lines: string[] = [];
  assert.equal(await control.remove(r, id, (l) => lines.push(l)), 0);
  assert.match(lines[0], /removed \(the build agent was stopped\), rejected, its worktree removed/);
  const j = findJob(r, id);
  assert.equal(j.stage, "rejected");
  assert.equal(j.archived?.by, "person");
  assert.equal(j.running, null);
  assert.equal(j.agentRuns.at(-1)?.ok, false, "the lane's run is closed");
  assert.ok(!fs.existsSync(s.cwd), "the worktree is gone");
  assert.ok(g(r, "branch", "--list", j.branch), "the branch stays");
  assert.ok(fs.existsSync(dirOf(r, id)), "the job folder stays");
  // The agent's late finish is refused quietly; the plan and status don't show it; --all does; report counts it.
  const f = await finish(r, id);
  assert.ok("refused" in f && /removed by the person/.test(f.refused));
  assert.ok(!(await next(r)).start.some((x) => x.id === id) && !(await next(r)).you.some((x) => x.id === id));
  const plain: string[] = [];
  report(r, (l) => plain.push(l));
  assert.match(plain[0], /jobs 1: .* rejected 1/);
  const st: string[] = [];
  (await import("../cli/commands.ts")).status(r, (l) => st.push(l));
  assert.ok(!st.some((l) => l.startsWith(id)));
  st.length = 0;
  (await import("../cli/commands.ts")).status(r, (l) => st.push(l), { all: true });
  assert.ok(st.some((l) => l.startsWith(id) && l.endsWith("(removed)")));
  assert.equal(await control.restore(r, id, quiet), 0);
  assert.equal(findJob(r, id).archived, undefined);
  assert.equal(findJob(r, id).stage, "rejected", "restored as it was left");
});

test("kitchen remove on a merged job only hides it: staging untouched", async () => {
  const r = await repo();
  const id = await toBuild(r);
  await build(r, id);
  await qa(r, id, "PASS");
  await review(r, id);
  const tip = g(r, "rev-parse", "staging");
  const lines: string[] = [];
  await control.remove(r, id, (l) => lines.push(l));
  assert.match(lines[0], /removed from view \(it stays merged into staging\)/);
  assert.equal(findJob(r, id).stage, "done");
  assert.ok(findJob(r, id).archived);
  assert.equal(g(r, "rev-parse", "staging"), tip);
});

test("ADR 0025 §1: intake reads a checkout of staging's tip, not the person's branch; it goes when the lane finishes or the job is removed", async () => {
  const r = await repo();
  g(r, "checkout", "-qb", "mine");
  fs.writeFileSync(path.join(r, "only-mine.txt"), "x\n");
  g(r, "add", "-A");
  g(r, "commit", "-qm", "mine");
  await control.ticket(r, "add a fourth line", quiet);
  const id = findJob(r, "1").id;
  const s = await open(r, id, "intake");
  assert.equal(s.cwd, path.join(r, ".kitchen", "intake", id));
  assert.equal(g(s.cwd, "rev-parse", "HEAD"), g(r, "rev-parse", "staging"));
  assert.ok(fs.existsSync(path.join(s.cwd, "app.txt")) && !fs.existsSync(path.join(s.cwd, "only-mine.txt")));
  assert.match(fs.readFileSync(s.brief, "utf8"), /Never read .* \(the person's checkout\)/);
  assert.match(s.prompt, new RegExp(`cd ${s.cwd}`));
  fs.writeFileSync(intakeFile(dirOf(r, id)), "no decision\n");
  assert.ok("line" in (await finish(r, id)));
  assert.ok(!fs.existsSync(s.cwd), "a refused intake's checkout is gone");
  const again = await open(r, id, "intake");
  assert.ok(fs.existsSync(again.cwd), "made again for the next try");
  await control.remove(r, id, quiet);
  assert.ok(!fs.existsSync(again.cwd), "removed with the job");
  assert.ok(!g(r, "worktree", "list").includes(".kitchen/intake"));
});

test("ADR 0025 §4: while Build's checks run the job names the command; the log fills as it runs; cleared after", async () => {
  const r = await repo();
  fs.writeFileSync(path.join(r, "kitchen.yaml"), `checks: [{ name: slow, run: "echo started; sleep 1; echo done" }]\n`);
  g(r, "commit", "-qam", "slow check");
  g(r, "branch", "-f", "staging", "main");
  const id = await toBuild(r);
  const s = await open(r, id, "build");
  fs.writeFileSync(path.join(s.cwd, "app.txt"), "one\ntwo\nthree\nfour\n");
  g(s.cwd, "commit", "-qam", "four");
  const done = finish(r, id);
  const log = path.join(dirOf(r, id), "rounds", "1", "checks.log");
  let seen: { cmd: string; log: string } | undefined;
  for (let i = 0; i < 40 && !seen; i++) {
    await new Promise((res) => setTimeout(res, 25));
    seen = findJob(r, id).checking;
  }
  assert.equal(seen?.cmd, "echo started; sleep 1; echo done");
  assert.equal(seen?.log, path.join("rounds", "1", "checks.log"));
  await new Promise((res) => setTimeout(res, 400));
  assert.equal(fs.readFileSync(log, "utf8"), "$ echo started; sleep 1; echo done\nstarted\n", "written as it arrives");
  assert.match(((await done) as { line: string }).line, /checks pass → qa/);
  assert.equal(fs.readFileSync(log, "utf8"), "$ echo started; sleep 1; echo done\nstarted\ndone\n[exit 0]\n\n", "the same file as before");
  assert.equal(findJob(r, id).checking, undefined);
});

test("ADR 0029 §1: a criterion intake wrote with two kinds refuses the intake, and intake runs again with the line and the fix", async () => {
  const r = await repo();
  await control.ticket(r, "show the list and its API", quiet);
  const id = findJob(r, "1").id;
  await open(r, id, "intake");
  fs.writeFileSync(
    intakeFile(dirOf(r, id)),
    INTAKE().replace("- C1 (cmd): app.txt has a fourth line", "- C1 (cmd): app.txt has four lines\n- C2 (page + http): both show it"),
  );
  const f = await fin(r, id);
  assert.match(f.line, /intake again \(try 2 of 3\): intake\.md: C2 \(page \+ http\): one kind per criterion: split it into C2 \(page\) and C3 \(http\)/);
  assert.equal(findJob(r, id).stage, "intake");
  assert.match(fs.readFileSync((await open(r, id, "intake")).brief, "utf8"), /split it into C2 \(page\) and C3 \(http\)/);
});

test("ADR 0029 §2, ADR 0036: a round with C2 NOT_RUN: all of QA again on fresh seed data, no Build round; still not run it goes to you, and Resume runs QA", async () => {
  const marker = path.join(root, `reset-${n + 1}.txt`);
  const start = `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(+process.env.PORT)"`;
  const r = await repo(`round_limit: 2\napp: { start: ${JSON.stringify(start)}, health: "/", reset: "echo reset >> ${marker}" }\n`);
  const TWO = INTAKE().replace("- C1 (cmd): app.txt has a fourth line", "- C1 (cmd): app.txt has a fourth line\n- C2 (http): GET /members/4 → 200");
  const qaRound = async (rows: Record<string, unknown>[], files: Record<string, string>) => {
    const s = await open(r, id, "qa");
    const d = qaDir(dirOf(r, id), findJob(r, id).round);
    for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(d, f), t);
    fs.writeFileSync(path.join(d, "verdict.json"), JSON.stringify({ verdict: "FAIL", criteria: rows }));
    return { brief: fs.readFileSync(s.brief, "utf8"), f: await fin(r, id) };
  };
  const C1 = { id: "C1", result: "PASS", evidence: ["c1.txt"], note: "four lines" };
  const C2 = { id: "C2", result: "NOT_RUN", why: "the seed has no member 4", evidence: ["c2.txt"] };
  const id = await toBuild(r, "add a fourth line", TWO);
  await build(r, id);
  try {
    // The mixed round: C1 passes, C2 can't be tested.
    const { f } = await qaRound([C1, C2], { "c1.txt": "four\n", "c2.txt": "404 no member 4\n" });
    assert.match(f.line, /QA couldn't test C2 \(the seed has no member 4\) → qa again on everything, on fresh seed data \(round 2, no Build round\)$/);
    assert.ok(!fs.existsSync(path.join(dirOf(r, id), "app.json")) && !fs.existsSync(marker), "finish starts nothing: the app is down");
    const j = findJob(r, id);
    assert.deepEqual([j.stage, j.round, j.roundStart, j.qaRetry], ["qa", 2, 2, { from: 1, ids: ["C2"], reset: true }]);
    const card = (await snapshot(r)).jobs[0];
    assert.deepEqual([card.round, card.proof], [1, null], "no round counted, never a fail");
    // A pause in the middle keeps the retry (no extra retry).
    await control.stop(r, id, quiet);
    await control.resume(r, id, quiet);
    assert.deepEqual(findJob(r, id).qaRetry, { from: 1, ids: ["C2"], reset: true });
    // The lane's first `kitchen qa up` starts the app on fresh seed data, once.
    assert.equal(await appUp(r, id, quiet), 0);
    assert.ok(fs.existsSync(marker), "app.reset ran");
    assert.deepEqual(findJob(r, id).qaRetry, { from: 1, ids: ["C2"] });
    // The retry drives every criterion again; nothing from round 1 stands.
    const ok = await qaRound([C1, { id: "C2", result: "PASS", evidence: ["c2.txt"], note: "200" }], { "c1.txt": "four\n", "c2.txt": "200\n" });
    assert.match(
      ok.brief,
      /## QA again\n\nRound 1's QA couldn't test C2 \(the seed has no member 4\)\. Your first `kitchen qa up` starts the app on fresh seed data/,
    );
    assert.match(ok.brief, /Drive every criterion again, as your role says: nothing from that round stands/);
    assert.doesNotMatch(ok.brief, /## Re-drive, don't re-explore/);
    assert.match(ok.f.line, /QA PASS \(2 criteria\) → review/);
    assert.ok(!fs.existsSync(path.join(qaDir(dirOf(r, id), 2), "from-round-1")), "nothing carried");
    assert.match(
      renderReport(r, findJob(r, id)),
      /<h2>What was checked<\/h2>.*<td class="ok">✓<\/td><td>guard<\/td><td class="st">passed<\/td>/,
      "Build's checks from round 1, not 'not run'",
    );
  } finally {
    await appDown(r, id).catch(() => {});
  }
  // Another job: C2 still not run after the retry goes to you, naming C2.
  const id2 = await toBuild(r, "add a fourth line again", TWO);
  await build(r, id2, "one\ntwo\nthree\nfour\nfive\n");
  const again = async () => {
    await open(r, id2, "qa");
    const d = qaDir(dirOf(r, id2), findJob(r, id2).round);
    fs.writeFileSync(path.join(d, "c1.txt"), "four\n");
    fs.writeFileSync(path.join(d, "c2.txt"), "404\n");
    fs.writeFileSync(path.join(d, "verdict.json"), JSON.stringify({ verdict: "FAIL", criteria: [C1, C2] }));
    return fin(r, id2);
  };
  try {
    await again();
    assert.match((await again()).line, /QA still couldn't test C2 \(the seed has no member 4\) → needs-human/);
    const k = findJob(r, id2);
    assert.deepEqual([k.stage, k.escalatedFrom, k.pausedReason], ["needs-human", "qa", "QA couldn't test C2: the seed has no member 4"]);
    assert.ok(!fs.existsSync(path.join(dirOf(r, id2), "app.json")), "needs-human stopped the app");
    const html = fs.readFileSync(path.join(dirOf(r, id2), "report.html"), "utf8");
    assert.match(html, /class="st">not tested<\/td><td>the seed has no member 4/);
    assert.match(html, /<td class="ok">PASS<\/td>/, "C1's pass in this round's Report");
    assert.doesNotMatch(html, /class="bad">(FAIL|not checked)/, "never a fail");
    const lines: string[] = [];
    assert.equal(await control.resume(r, id2, (l) => lines.push(l)), 0);
    assert.match(lines.join("\n"), /resumed → qa/);
    // QA again in the same round folder starts clean: no old verdict (it drives everything).
    const qd = qaDir(dirOf(r, id2), findJob(r, id2).round);
    assert.ok(fs.existsSync(path.join(qd, "verdict.json")));
    await open(r, id2, "qa");
    assert.ok(!fs.existsSync(path.join(qd, "verdict.json")));
  } finally {
    await appDown(r, id2).catch(() => {});
  }
});

test("ADR 0029 §3: the dashboard says what a waiting job waits for: the jobs using the lanes, the job on its AFTER: line, an orchestrator", async () => {
  const r = await repo("parallel: 2\n");
  const [a, b, c] = [await toBuild(r, "one"), await toBuild(r, "two"), await toBuild(r, "three")];
  const d = await toBuild(r, "four", INTAKE().replace("FILES: app.txt", "FILES: app.txt\nAFTER: 001"));
  const card = async (id: string) => (await snapshot(r)).jobs.find((j) => j.id === id)?.waiting;
  assert.equal(await card(c), "Waiting for the orchestrator (kitchen run)");
  // A kitchen run works the queue (ADR 0046 §10: only a run counts; in-session orchestrators are retired).
  fs.writeFileSync(runFile(r), JSON.stringify({ pid: process.pid, start: processStart(process.pid), at: new Date().toISOString(), log: "", command: [] }));
  await open(r, a, "build");
  await open(r, b, "build");
  assert.equal(await card(c), "Waiting for a free lane · 001 and 002 are using both (parallel: 2)");
  assert.equal(await card(d), "Waiting for 001 to merge first (named on its AFTER: line)");
  assert.equal(await card(a), null, "an agent works on it");
});

test("ADR 0029 §3: the waiting line, pure: one, three, more than three jobs using the lanes", () => {
  const plan = (ids: string[], held = "waits for room (parallel: 9)"): Plan => ({
    start: [],
    running: ids.map((id) => ({ id, lane: "build" as const, since: "" })),
    held: [{ id: "099-x", lane: "build" as const, why: held }],
    you: [],
    drained: false,
  });
  assert.equal(waitingOf("099-x", plan(["009-a"]), { parallel: 1, orchestrator: true }), "Waiting for a free lane · 009 is using it (parallel: 1)");
  assert.equal(
    waitingOf("099-x", plan(["007-a", "009-b", "010-c"]), { parallel: 3, orchestrator: true }),
    "Waiting for a free lane · 007, 009 and 010 are using all 3 (parallel: 3)",
  );
  assert.equal(
    waitingOf("099-x", plan(["1-a", "2-b", "3-c", "4-d"].map((x) => `00${x}`)), { parallel: 4, orchestrator: true }),
    "Waiting for a free lane · 4 jobs are using all 4",
  );
  assert.equal(waitingOf("099-x", plan([]), { parallel: 4, orchestrator: false }), "Waiting for the orchestrator (kitchen run)");
  // Intake starts past parallel; it doesn't count as the room the job waits for.
  const p2 = plan(["009-a", "010-b"]);
  p2.start = [{ id: "011-c", lane: "intake" }];
  assert.equal(waitingOf("099-x", p2, { parallel: 2, orchestrator: true }), "Waiting for a free lane · 009 and 010 are using both (parallel: 2)");
});

test("ADR 0029 §4: the card gets a setup step as one (setup, the health wait's limit), with the log's last line", () => {
  const dir = fs.mkdtempSync(path.join(root, "ck-"));
  fs.writeFileSync(path.join(dir, "app.log"), "listening on 4100\n");
  const at = new Date().toISOString();
  assert.deepEqual(checkingOf({ checking: { cmd: "Waiting for /health", at, log: "app.log", setup: true, of: 120 } }, dir), {
    cmd: "Waiting for /health",
    at,
    log: "app.log",
    last: "listening on 4100",
    setup: true,
    of: 120,
  });
  assert.deepEqual(checkingOf({ checking: { cmd: "npm test", at, log: "app.log" } }, dir), { cmd: "npm test", at, log: "app.log", last: "listening on 4100" });
});
