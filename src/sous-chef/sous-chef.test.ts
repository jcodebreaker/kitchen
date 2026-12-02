// ADR 0046: Sous-chef's detection rules on fixture repos (quiet, crashed, run-stopped, a move to the person), the
// reminder's timing, the verbs that refuse without the person's words, and the guard hook of its session.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import { handBack, heardIn, overrule, RESTART_LIMIT, restart } from "../engine/control.ts";
import { type Job, streamId } from "../engine/machine.ts";
import { createJob, createStream, findJob, jobDirOf, updateJob } from "../engine/store.ts";
import { appendLedger } from "../ledger/append.ts";
import { processStart } from "../lock.ts";
import { run, type Stopped, stoppedFile, withoutSousChef } from "../run/orchestrator.ts";
import { wake } from "../run/wake.ts";
import { detect, look, NOTHING_SEEN, openQuestions, QUIET_MS, STOPPED_COOLDOWN_MS } from "./events.ts";
import { REMIND_AFTER_MS, reminderDue, waitOf } from "./notify.ts";
import { logSaid, NO_TURN_MS, sousChefStatus, spent, writeBeat } from "./status.ts";

/** The person's stop (kitchen run --stop), with the lanes open then. */
const writeStopped = (repo: string, lanes: string[]) =>
  fs.writeFileSync(stoppedFile(repo), JSON.stringify({ at: new Date().toISOString(), lanes } satisfies Stopped));

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kitchen-sous-chef-test-")));
beforeAll(() => {
  process.env.KITCHEN_HOME = path.join(root, "home");
});
afterAll(() => {
  delete process.env.KITCHEN_HOME;
  fs.rmSync(root, { recursive: true, force: true });
});

let n = 0;
/** A repo with one job, in `stage`, with a build lane open when `session` is given (its stream last written `ago` ms back). */
async function fixture(stage: Job["stage"], o: { session?: { pid: number; start: string | null }; ago?: number; lastLine?: string } = {}) {
  const repo = path.join(root, `r${++n}`);
  fs.mkdirSync(repo, { recursive: true });
  const j = await createJob(repo, { title: "Reserve a book", ticket: { source: "prompt", id: "x" }, body: "x", roundLimit: 3 });
  const dir = jobDirOf(repo, j.id);
  const stream = path.join("activity", "m1-build-1.jsonl");
  const at = new Date(Date.now() - (o.ago ?? 0) - 1000).toISOString();
  if (o.session) {
    fs.mkdirSync(path.join(dir, "activity"), { recursive: true });
    fs.writeFileSync(path.join(dir, stream), `${o.lastLine ?? '{"type":"assistant","message":{"content":[]}}'}\n`);
    const t = new Date(Date.now() - (o.ago ?? 0));
    fs.utimesSync(path.join(dir, stream), t, t);
  }
  await updateJob(repo, j.id, (x) => ({
    ...x,
    stage,
    running: o.session ? { lane: "build", at, key: `${x.id}/m1/build/1`, stream, session: o.session } : null,
  }));
  return { repo, id: j.id };
}
const alive = () => ({ pid: process.pid, start: processStart(process.pid) });
const dead = { pid: 999_999, start: null };

test("quiet: the lane's process lives and its activity had no new line for 10 minutes; said once", async () => {
  const { repo, id } = await fixture("build", { session: alive(), ago: QUIET_MS + 60_000 });
  const l = look(repo);
  assert.equal(l.jobs[0].lane?.state, "quiet");
  const a = detect(NOTHING_SEEN, [l], new Date(), true);
  assert.deepEqual(
    a.events.map((e) => [e.kind, e.job, e.lane]),
    [["quiet", id, "build"]],
  );
  assert.match(a.events[0].text, /no new step for 11 min/);
  assert.deepEqual(detect(a.seen, [look(repo)]).events, [], "the same quiet stretch is said once");
  // Looks a few seconds apart, across a second's edge: still the same stretch (its mark is its last activity).
  const t = Date.now();
  const b = detect(NOTHING_SEEN, [look(repo, t)], new Date(t), true);
  assert.deepEqual(detect(b.seen, [look(repo, t + 7_400)], new Date(t + 7_400)).events, []);
  // Working: written a minute ago.
  const w = await fixture("build", { session: alive(), ago: 60_000 });
  assert.equal(look(w.repo).jobs[0].lane?.state, "working");
});

test("crashed: the process is gone and its stream ends without a result; one that ended with its result is not", async () => {
  const { repo, id } = await fixture("build", { session: dead, ago: 30_000 });
  const a = detect(NOTHING_SEEN, [look(repo)], new Date(), true);
  assert.ok(a.events.some((e) => e.kind === "crashed" && e.job === id));
  assert.ok(!detect(a.seen, [look(repo)]).events.some((e) => e.kind === "crashed"), "said once");
  const done = await fixture("build", { session: dead, lastLine: '{"_t":"x","type":"result","subtype":"success"}' });
  assert.equal(look(done.repo).jobs[0].lane?.state, "ended");
  assert.ok(!detect(NOTHING_SEEN, [look(done.repo)], new Date(), true).events.some((e) => e.kind === "crashed"));
});

test("run-stopped: no kitchen run while a job could move, said once until a run lives again; a queue waiting on the person is no stop", async () => {
  const { repo } = await fixture("intake");
  const l = look(repo);
  assert.ok(!l.runLive && l.couldMove);
  const a = detect(NOTHING_SEEN, [l], new Date(), true);
  assert.deepEqual(
    a.events.map((e) => e.kind),
    ["run-stopped"],
  );
  assert.deepEqual(detect(a.seen, [look(repo)]).events, []);
  // A run lived meanwhile and stopped again with nothing changed: not again for 10 minutes (an API outage can't loop
  // turns); after that, or once a job changed, it is said again.
  const t = Date.now();
  const ran = { ...a.seen, stopped: { [repo]: false } };
  assert.deepEqual(detect(ran, [look(repo, t)], new Date(t)).events, []);
  assert.deepEqual(
    detect(ran, [look(repo, t)], new Date(t + STOPPED_COOLDOWN_MS)).events.map((e) => e.kind),
    ["run-stopped"],
  );
  // The person stopped it themselves: never said.
  writeStopped(repo, []);
  assert.deepEqual(detect(NOTHING_SEEN, [look(repo)], new Date(), true).events, []);
  const waiting = await fixture("needs-human");
  assert.ok(!detect(NOTHING_SEEN, [look(waiting.repo)], new Date(), true).events.length);
});

test("the person's stop: its lanes are stopped, not crashed; Sous-chef can't restart them or start the run", async () => {
  const { repo, id } = await fixture("build", { session: dead, ago: 30_000 });
  writeStopped(repo, [`${id}/m1/build/1`]);
  const l = look(repo);
  assert.equal(l.jobs[0].lane?.state, "stopped");
  assert.ok(l.stoppedByPerson);
  assert.deepEqual(detect(NOTHING_SEEN, [l], new Date(), true).events, [], "no crashed, no run-stopped");
  const said: string[] = [];
  assert.equal(await restart(repo, id, (x) => said.push(x)), 1);
  assert.match(said[0], /stopped by the person/);
  process.env.KITCHEN_SOUS_CHEF = "1";
  try {
    const lines = ["x"];
    await wake(repo, lines, { start: () => assert.fail("a run started") });
    assert.match(lines[0], /the person stopped the run/);
  } finally {
    delete process.env.KITCHEN_SOUS_CHEF;
  }
});

test("a repo Sous-chef never saw is a first look (no storm), and a failed look keeps what was seen", async () => {
  const one = await fixture("intake");
  const seen = detect(NOTHING_SEEN, [look(one.repo)], new Date(), true).seen;
  const two = await fixture("needs-human");
  const e = detect(seen, [look(one.repo), look(two.repo)]).events;
  assert.ok(!e.some((x) => x.kind === "needs-human"), JSON.stringify(e));
  const kept = detect(seen, []).seen;
  assert.deepEqual(kept, { ...seen, said: seen.said ?? {} });
});

/** A build lane whose session is a real process of its own (a restart ends its group), quiet for 11 minutes. */
async function quietLane() {
  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 200));
  const f = await fixture("build", { session: { pid: child.pid as number, start: processStart(child.pid as number) }, ago: QUIET_MS + 60_000 });
  return { ...f, child };
}
const asSousChef = async <T>(f: () => Promise<T>): Promise<T> => {
  process.env.KITCHEN_SOUS_CHEF = "1";
  try {
    return await f();
  } finally {
    delete process.env.KITCHEN_SOUS_CHEF;
  }
};

test("restarts: Sous-chef's two of a lane in a round since the person last answered, then the job goes to the person", async () => {
  const { repo, id, child } = await quietLane();
  const restarted = (t: string, k: string) =>
    appendLedger(repo, { t, job: id, stage: "build", round: 1, event: "restart", key: `${id}/restart/${k}`, detail: { lane: "build" } });
  restarted("2026-01-01T10:00:00.000Z", "a");
  restarted("2026-01-01T10:30:00.000Z", "b");
  // The person answered the job since (it left needs-human): Sous-chef's count starts again.
  appendLedger(repo, { t: "2026-01-01T11:00:00.000Z", job: id, stage: "needs-human", round: 1, event: "move", key: `${id}/m5`, result: "build" });
  assert.equal(await asSousChef(() => restart(repo, id, () => {})), 0, "under the cap again");
  // Its lane open again, quiet; two restarts since the answer: the third goes to the person.
  const again = await quietLane();
  await updateJob(repo, id, (j) => ({ ...j, running: findJob(again.repo, again.id).running }));
  restarted(new Date().toISOString(), "c");
  const said: string[] = [];
  assert.equal(await asSousChef(() => restart(repo, id, (x) => said.push(x))), 1);
  assert.match(said.join("\n"), /2 restarts in round 1 already → needs-human/);
  assert.equal(findJob(repo, id).stage, "needs-human");
  await new Promise((r) => setTimeout(r, 300));
  for (const c of [child, again.child]) assert.ok(c.exitCode !== null || c.signalCode !== null, "its session ended");
});

test("restarts: the person's own are never capped", async () => {
  const { repo, id } = await quietLane();
  for (let k = 0; k < RESTART_LIMIT + 3; k++)
    appendLedger(repo, { job: id, stage: "build", round: 1, event: "restart", key: `${id}/restart/${k}`, detail: { lane: "build" } });
  assert.equal(await restart(repo, id, () => {}), 0);
  assert.equal(findJob(repo, id).stage, "build");
});

test("--person words: by word, across the person's consecutive lines, only since the question; a bare yes only as the answer", () => {
  const said = [
    { at: "2026-01-01T10:00:01Z", text: "Hmm. Let it through —" },
    { at: "2026-01-01T10:00:05Z", text: "and file paging as its own ticket…" },
  ];
  assert.ok(heardIn("let it through, and file paging", said, []), "punctuation, dashes, ellipses and two lines");
  assert.ok(heardIn("Let it through", [], [{ at: "2026-01-01T10:01:00Z", text: "let it through!" }]), "on the job's thread");
  assert.ok(!heardIn("let it go through", said, []));
  assert.ok(!heardIn("yes", said, []), "a bare yes that wasn't their answer");
  assert.ok(heardIn("yes", [{ at: "2026-01-01T10:00:01Z", text: "Yes." }, ...said], []), "their whole first answer");
  assert.ok(heardIn("1", [{ at: "2026-01-01T10:00:01Z", text: "1" }], []));
  assert.ok(!heardIn("1", [{ at: "2026-01-01T10:00:01Z", text: "option 1 please" }], []));
});

test("from Sous-chef's session, --person must be words the person said", async () => {
  const { repo, id } = await fixture("needs-human");
  process.env.KITCHEN_SOUS_CHEF = "1";
  try {
    const said: string[] = [];
    assert.equal(await overrule(repo, id, "RV1-F1", "let it through", (x) => said.push(x)), 1);
    assert.match(said[0], /nothing the person said/);
    assert.equal(await handBack(repo, id, "give up on it", (x) => said.push(x)), 1);
    assert.match(said[1], /nothing the person said/);
    logSaid("1. Let it through, and file paging as its own ticket");
    assert.equal(await overrule(repo, id, "RV1-F1", "let it through", (x) => said.push(x)), 1);
    assert.match(said[2], /none of its open review findings/, "heard: refused only for the finding");
  } finally {
    delete process.env.KITCHEN_SOUS_CHEF;
  }
});

test("Sous-chef's session never starts a run the person stopped; a --stop with nothing to stop marks nothing", async () => {
  const { repo } = await fixture("intake");
  writeStopped(repo, []);
  const said: string[] = [];
  assert.equal(await asSousChef(() => run(repo, { detach: true }, (x) => said.push(x))), 2);
  assert.match(said.join("\n"), /the person stopped/);
  assert.ok(fs.existsSync(stoppedFile(repo)), "the person's stop stays");
  const idle = await fixture("intake");
  assert.equal(await run(idle.repo, { stop: true }, () => {}), 0);
  assert.ok(!fs.existsSync(stoppedFile(idle.repo)), "nothing was stopped");
});

test("a run Sous-chef starts is no Sous-chef: its marker and its kitchen shim stay behind", () => {
  const e = withoutSousChef({
    KITCHEN_SOUS_CHEF: "1",
    KITCHEN_SOUS_CHEF_WRITABLE: "/h",
    PATH: ["/h/.kitchen/sous-chef/bin", "/usr/bin"].join(path.delimiter),
    HOME: "/h",
  });
  assert.deepEqual(e, { PATH: "/usr/bin", HOME: "/h" });
});

test("the heartbeat says when Sous-chef is woken and takes no turn", () => {
  const now = Date.now();
  const beat = { pid: process.pid, start: processStart(process.pid), at: new Date(now).toISOString(), model: "haiku", repos: 1, spend: spent(undefined, 0) };
  writeBeat({ ...beat, waiting: new Date(now - NO_TURN_MS - 60_000).toISOString() });
  const s = sousChefStatus(now);
  assert.ok(s.running && !s.responding);
  assert.match(s.text, /not responding/);
  writeBeat({ ...beat, lastTurn: new Date(now).toISOString() });
  assert.ok(sousChefStatus(now).responding);
  // A long turn still streaming is working: woken long ago, output a minute ago.
  writeBeat({ ...beat, waiting: new Date(now - NO_TURN_MS - 60_000).toISOString(), lastOutput: new Date(now - 60_000).toISOString() });
  assert.ok(sousChefStatus(now).responding);
});

test("work streams: a stream's quiet lane is news that names its job; its restart and note land on the job", async () => {
  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 200));
  const { repo, id } = await fixture("build");
  const parent = await updateJob(repo, id, (j) => ({ ...j, streams: { ids: [streamId(id, 2)], phase: "build" as const } }));
  const sid = streamId(id, 2);
  const stream = "activity/m0-build-1.jsonl";
  createStream(
    repo,
    { ...parent, id: sid, stream: { parent: id, n: 2, name: "api" }, streams: undefined, branch: `kitchen/${sid}`, agentRuns: [], moves: 0 },
    {},
  );
  fs.mkdirSync(path.join(jobDirOf(repo, sid), "activity"), { recursive: true });
  fs.writeFileSync(path.join(jobDirOf(repo, sid), stream), "{}\n");
  const old = new Date(Date.now() - QUIET_MS - 60_000);
  fs.utimesSync(path.join(jobDirOf(repo, sid), stream), old, old);
  await updateJob(repo, sid, (j) => ({
    ...j,
    stage: "build",
    running: {
      lane: "build",
      at: old.toISOString(),
      key: `${sid}/m0/build/1`,
      stream,
      session: { pid: child.pid as number, start: processStart(child.pid as number) },
    },
  }));
  const e = detect(NOTHING_SEEN, [look(repo)], new Date(), true).events.filter((x) => x.kind === "quiet");
  assert.equal(e.length, 1);
  assert.equal(e[0].job, sid);
  assert.equal(e[0].parent, id);
  assert.match(e[0].text, /· 0\d+ "Reserve a book" · work stream s2 "api": the build agent made no new step/);
  process.env.KITCHEN_SOUS_CHEF = "1";
  try {
    assert.equal(await restart(repo, sid, () => {}, { note: "s2 went quiet; restarted it" }), 0);
  } finally {
    delete process.env.KITCHEN_SOUS_CHEF;
  }
  assert.equal(findJob(repo, sid).running, null, "its lane closed, to start again");
  assert.match(fs.readFileSync(path.join(jobDirOf(repo, id), "notes.jsonl"), "utf8"), /s2 went quiet/);
  assert.ok(!fs.existsSync(path.join(jobDirOf(repo, sid), "notes.jsonl")), "never on the stream's own folder");
});

test("moves: needs-human, needs-info, a round and a merge are said when they happen, not on the first look", async () => {
  const { repo, id } = await fixture("build");
  const first = detect(NOTHING_SEEN, [look(repo)], new Date(), true);
  await updateJob(repo, id, (j) => ({ ...j, stage: "needs-human", pausedReason: "the review still blocks (F1) after 3 rounds" }));
  const e = detect(first.seen, [look(repo)]).events.filter((x) => x.kind !== "run-stopped");
  assert.deepEqual(
    e.map((x) => x.kind),
    ["needs-human"],
  );
  assert.match(e[0].text, /review still blocks/);
  await updateJob(repo, id, (j) => ({ ...j, stage: "build", round: 2 }));
  const s2 = detect(first.seen, [look(repo)]).seen;
  await updateJob(repo, id, (j) => ({ ...j, stage: "build", round: 3 }));
  assert.ok(detect(s2, [look(repo)]).events.some((x) => x.kind === "round" && /round 3/.test(x.text)));
});

test("held: a job that passed but waits at Ready for the person is said when held, again for a new hold, and is an open question", async () => {
  const { repo, id } = await fixture("review");
  const first = detect(NOTHING_SEEN, [look(repo)], new Date(), true);
  await updateJob(repo, id, (j) => ({ ...j, stage: "ready", held: "530 changed lines, over 400: a person reviews a change this big" }));
  const d1 = detect(first.seen, [look(repo)]);
  const e = d1.events.filter((x) => x.kind !== "run-stopped");
  assert.deepEqual(
    e.map((x) => x.kind),
    ["held"],
  );
  assert.match(e[0].text, /530 changed lines/);
  assert.deepEqual(
    detect(d1.seen, [look(repo)]).events.filter((x) => x.kind === "held"),
    [],
    "said once",
  );
  // The person clicks Merge; it fails and stays at Ready with a new reason: a new wait.
  await updateJob(repo, id, (j) => ({ ...j, held: "not merged: there is no staging branch (kitchen init creates it)" }));
  const d2 = detect(d1.seen, [look(repo)]);
  assert.ok(d2.events.some((x) => x.kind === "held" && /no staging branch/.test(x.text)));
  assert.ok(openQuestions([look(repo)]).some((l) => /held at Ready: not merged: there is no staging branch/.test(l)));
  // A hold seen by a Sous-chef from before this event (no `held` in what it saw) is said on its next look.
  const { held: _, ...old } = d2.seen.jobs[`${repo}|${id}`];
  assert.ok(detect({ ...d2.seen, jobs: { ...d2.seen.jobs, [`${repo}|${id}`]: old } }, [look(repo)]).events.some((x) => x.kind === "held"));
  // Merged, or a hold Kitchen retries by itself (a busy port), waits on no one.
  await updateJob(repo, id, (j) => ({ ...j, mergeWait: { why: "port 3000 in use", at: new Date().toISOString() } }));
  assert.equal(look(repo).jobs[0].held, undefined);
  assert.deepEqual(openQuestions([look(repo)]), []);
});

test("held: the desktop wait and its reminder cover a job held at Ready, not a plain Ready or a merged one", () => {
  const j = { id: "003-x", title: "x", stage: "ready" as const, moves: 4, held: "not merged: there is no staging branch (kitchen init creates it)" };
  const w = waitOf(j, null);
  assert.equal(w?.key, `held:m4:${j.held}`);
  assert.match(w?.text ?? "", /^waits at Ready: not merged: there is no staging branch/);
  assert.equal(waitOf({ ...j, held: undefined }, null), null, "a Ready job not held (merging on its own)");
  assert.equal(waitOf({ ...j, merged: { at: "t" } as never }, null), null, "merged");
  assert.equal(waitOf({ ...j, mergeWait: { why: "port", at: "t" } }, null), null, "Kitchen tries again by itself");
  assert.notEqual(waitOf({ ...j, held: "530 changed lines" }, null)?.key, w?.key, "a new reason is a new wait");
});

test("the reminder: once, 30 minutes after the person was told, while the same wait is unanswered", () => {
  const j = { id: "004-x", title: "x", stage: "needs-human" as const, moves: 7, pausedReason: "why" };
  const w = waitOf(j, null);
  assert.equal(w?.key, "needs-human:m7");
  const at = Date.parse("2026-12-01T10:00:00Z");
  const told = { key: "needs-human:m7", at: new Date(at).toISOString() };
  assert.ok(!reminderDue(told, w?.key ?? null, at + REMIND_AFTER_MS - 1000), "not yet");
  assert.ok(reminderDue(told, w?.key ?? null, at + REMIND_AFTER_MS));
  assert.ok(!reminderDue({ ...told, reminded: "t" }, w?.key ?? null, at + 2 * REMIND_AFTER_MS), "only one reminder");
  assert.ok(!reminderDue(told, waitOf({ ...j, moves: 9 }, null)?.key ?? null, at + REMIND_AFTER_MS), "a new wait is told anew, not reminded");
  assert.ok(!reminderDue(told, waitOf({ ...j, stage: "build" as never }, null)?.key ?? null, at + REMIND_AFTER_MS), "answered");
  assert.equal(waitOf({ ...j, stage: "build" as never }, { id: "n3", what: "Let it through?" })?.key, "ask:n3", "Sous-chef's question waits too");
});

test("overrule and hand-back refuse without the person's own words, and change nothing", async () => {
  const { repo, id } = await fixture("needs-human");
  const said: string[] = [];
  assert.equal(await overrule(repo, id, "RV1-F1", undefined, (l) => said.push(l)), 1);
  assert.equal(await overrule(repo, id, "RV1-F1", "  ", (l) => said.push(l)), 1);
  assert.equal(await handBack(repo, id, undefined, (l) => said.push(l)), 1);
  assert.ok(
    said.every((l) => /--person/.test(l)),
    said.join("\n"),
  );
  assert.equal(findJob(repo, id).overruled, undefined);
  assert.equal(findJob(repo, id).stage, "needs-human");
  // With the words, an unknown finding is still refused: only the job's own review findings.
  said.length = 0;
  assert.equal(await overrule(repo, id, "RV1-F9", "let it through", (l) => said.push(l)), 1);
  assert.match(said[0], /none of its open review findings/);
});

const GUARD = path.resolve(import.meta.dirname, "..", "..", "hooks", "guard-sous-chef.py");
function guard(payload: Record<string, unknown>, env: Record<string, string> = {}): string | null {
  const r = spawnSync("python3", [GUARD], {
    input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: root, ...payload }),
    encoding: "utf8",
    env: { PATH: process.env.PATH as string, ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? (JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason as string) : null;
}
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });

test("the guard hook: Sous-chef never merges, never pushes to staging or main, and writes only its own files", () => {
  const repo = path.join(root, "guarded");
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "kitchen.yaml"), "staging:\n  branch: integration\n  base: develop\n");
  const env = { KITCHEN_SOUS_CHEF_REPOS: repo, KITCHEN_SOUS_CHEF_WRITABLE: path.join(root, "home") };
  for (const c of [
    "kitchen merge 004",
    "cd /x && kitchen merge 4 --repo /x",
    "npx devkitchen merge 4",
    "node /k/dist/cli.js merge 4",
    "gh pr merge 12 --squash",
    "kitchen promote 006",
    "kitchen job --repo /r start 3 build",
    "kitchen --repo /r job --note start finish 3",
    "kitchen run",
    "kitchen run --detach --repo /r",
    "npx devkitchen --yes run --max-usd 5",
    "gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }'",
    "kitchen merge 004-x.s2",
    "kitchen job start 004-x.s1 build",
    "kitchen job start 004 build",
    "kitchen job finish 004 --key k",
    "kitchen job next --json",
    "gh api -X PUT repos/o/r/pulls/12/merge",
    "gh api repos/o/r/merges -f base=main -f head=x",
    "git push origin staging",
    "git push origin HEAD:main",
    "git push origin kitchen/004-x:integration",
    "git push --delete origin develop",
    "git push --all origin",
  ])
    assert.match(String(guard(bash(c), env)), /Blocked by Kitchen/, c);
  for (const c of [
    "kitchen run --wake --repo /x",
    "kitchen run --stop",
    "kitchen note 4 --note start 'quiet'",
    "kitchen status --repo /x",
    "kitchen job restart 004 --note 'quiet'",
    "kitchen job show 4 --json",
    "git push origin sous-chef/fix-x",
    "gh pr create --fill",
    "echo merge",
  ])
    assert.equal(guard(bash(c), env), null, c);
  const write = (file_path: string) => guard({ tool_name: "Write", tool_input: { file_path, content: "x" } }, env);
  assert.match(String(write(path.join(repo, "src", "app.js"))), /doesn't edit project code/);
  assert.match(String(write(path.join(repo, ".kitchen", "jobs", "001-x", "job.json"))), /Blocked/);
  assert.equal(write(path.join(root, "home", "bugs", "2026-12-01-x.md")), null);
  assert.equal(write(path.join(repo, "GLOSSARY.md")), null, "a refine settles terms");
  assert.equal(write(path.join(repo, "docs", "adr", "0001-x.md")), null);
});
