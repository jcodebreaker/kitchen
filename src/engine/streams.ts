// ADR 0047: work streams. Intake may split a ticket into 2-5 streams (`## Work streams` in intake.md). Each stream is
// a child job `<id>.s<n>` with its own branch (`kitchen/<id>.s<n>`), worktree and lane, built at once by its own
// builder from the same base; the job waits in Build. When every stream is done, Kitchen merges their branches onto
// the job branch and runs the checks there (the join). A conflict or red checks start a join lane: a builder on the job
// branch, not a round. After the join nothing changes: QA, review and later rounds run on the job branch as today.
//
// Pure: parseStreams, filesOverlap, streamBrief, joinBrief. The rest reads and writes the repo.
import fs from "node:fs";
import path from "node:path";
import { branchExists, commitArgs, git, revParse } from "./git.ts";
import { matchPath } from "./lanes.ts";
import { JOIN_LIMIT, type Job, streamId } from "./machine.ts";
import { dropTrial } from "./staging.ts";
import { createStream, jobDirOf, kitchenMoves, roundDir, shortTitle, streamsOf, updateJob, worktreeOf, writeAtomic } from "./store.ts";

export type Stream = { name: string; goal: string; owns: string[] };
/** Intake's split: the streams, in order, and the shared contract every stream's brief quotes word for word. */
export type WorkStreams = { streams: Stream[]; contract: string };
export const STREAMS_MIN = 2;
export const STREAMS_MAX = 5;

const header = (text: string, k: string) => new RegExp(`^(?:[-*][ \\t]+)?${k}:[ \\t]*(.*)$`, "mi").exec(text)?.[1].trim() ?? "";
const list = (v: string) =>
  v
    .split(/[,\s]+/)
    .map((x) => x.replace(/^[`'"]+|[`'".;]+$/g, ""))
    .filter((x) => x && !/^(none|-|n\/a)$/i.test(x));
const fence = (s: string) => {
  let f = "~~~~";
  while (s.includes(f)) f += "~";
  return f;
};

const GLOB = /[*?[]/;
const norm = (f: string) => f.replace(/^\.\//, "").replace(/\/+$/, "");
/** Pure: two owned paths name a file in common: the same file, a folder and a file in it, or a glob matching it. */
export function filesOverlap(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  if (x === y) return true;
  const gx = GLOB.test(x);
  const gy = GLOB.test(y);
  if (!gx && !gy) return y.startsWith(`${x}/`) || x.startsWith(`${y}/`);
  // Two globs: they may meet when one's fixed start is the start of the other's (refused when unsure).
  if (gx && gy) {
    const [px, py] = [x.split(GLOB)[0], y.split(GLOB)[0]];
    return px.startsWith(py) || py.startsWith(px);
  }
  // A glob and a path: a file it matches; a folder (`src/lib/`, or a last part with no dot) when either's fixed start
  // is the start of the other's (`src/**/*.ts` and `src/lib/` meet).
  const [g, f, raw] = gx ? [x, y, b] : [y, x, a];
  const fixed = g.split(GLOB)[0];
  const folder = raw.endsWith("/") || !(f.split("/").pop() ?? "").includes(".");
  return matchPath(g, f) || (folder && (`${f}/`.startsWith(fixed) || fixed.startsWith(`${f}/`)));
}

/**
 * Pure: intake's `## Work streams` section: `### <name>` per stream, each with `GOAL:` and `OWNS:` (the files only it
 * changes), and a `### Contract` (the routes, signatures and data shapes the streams rely on). Null without the section;
 * `invalid` when it breaks a rule: 2 to 5 streams, each named with a goal and its files, no file owned twice, a contract.
 */
export function parseStreams(text: string): WorkStreams | { invalid: string } | null {
  const body = /^##[ \t]+work[ \t]+streams\b[^\n]*\n([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/im.exec(text)?.[1];
  if (body === undefined) return null;
  const streams: Stream[] = [];
  let contract = "";
  for (const m of body.matchAll(/^###[ \t]+(.+)\n([\s\S]*?)(?=^###[ \t]|(?![\s\S]))/gm)) {
    const title = m[1].replace(/[`*]/g, "").trim();
    if (/^(shared[ \t]+)?contract\b/i.test(title)) {
      contract = m[2].trim();
      continue;
    }
    const name = title.replace(/^s?\d+[ \t]*[.:)\-–—]?[ \t]*/i, "").trim() || title;
    streams.push({ name, goal: header(m[2], "GOAL"), owns: list(header(m[2], "OWNS") || header(m[2], "FILES")) });
  }
  if (streams.length < STREAMS_MIN || streams.length > STREAMS_MAX)
    return { invalid: `${streams.length} stream${streams.length === 1 ? "" : "s"}: a split has ${STREAMS_MIN} to ${STREAMS_MAX}` };
  const noGoal = streams.find((s) => !s.goal);
  if (noGoal) return { invalid: `stream "${noGoal.name}" has no GOAL: line` };
  const noFiles = streams.find((s) => !s.owns.length);
  if (noFiles) return { invalid: `stream "${noFiles.name}" owns no files (an OWNS: line)` };
  const names = streams.map((s) => s.name.toLowerCase());
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) return { invalid: `two streams are named "${twice}"` };
  for (const [i, s] of streams.entries())
    for (const t of streams.slice(i + 1))
      for (const f of s.owns) {
        const g = t.owns.find((x) => filesOverlap(f, x));
        if (g) return { invalid: `${f === g ? f : `${f} and ${g}`} owned by both "${s.name}" and "${t.name}": a file two parts share makes them one stream` };
      }
  if (!contract) return { invalid: "no ### Contract: what the streams rely on from each other" };
  return { streams, contract };
}

/** Pure: the shared contract, fenced, word for word the same in every brief. */
const contractBlock = (ws: WorkStreams) => {
  const f = fence(ws.contract);
  return `### The shared contract (the same words in every stream's brief)\n\n${f}\n${ws.contract}\n${f}\n`;
};

/** Pure, ADR 0047 §3: stream `n`'s part of its Build brief: the whole picture, its own part, the shared contract. */
export function streamBrief(ws: WorkStreams, n: number): string {
  const me = ws.streams[n - 1];
  const others = ws.streams.flatMap((s, i) => (i === n - 1 ? [] : [`- s${i + 1} "${s.name}": ${s.goal} · owns ${s.owns.join(", ")}`]));
  return [
    `## Your work stream: s${n} of ${ws.streams.length}, "${me.name}"`,
    "",
    `Kitchen split this ticket into ${ws.streams.length} work streams. Each is built at the same time by its own builder, in its own worktree, from the same commit. When all are done, Kitchen merges them onto the job's branch and runs the checks on the whole; QA then checks the whole ticket.`,
    "",
    `- Your part: ${me.goal}`,
    `- Your files: ${me.owns.join(", ")}. Change only these. Another stream owns every file listed below; a file no stream lists, change only if your part can't work without it, and as little as you can.`,
    "- Code against the contract below as if the other streams' parts already exist: call what it names exactly as it names it, and build exactly what it says your part provides. Never write another stream's part, not even a stand-in.",
    "- The criteria are the whole ticket's: build what your part needs. Kitchen runs the checks only once the streams are joined (your part alone may not pass them); run the tests of your own part when you can.",
    "- When your part can't be built as the contract says, stop and say why on your final line (`BLOCKED: <why>`): don't change the contract.",
    "",
    "### The other streams",
    "",
    ...others,
    "",
    contractBlock(ws),
  ].join("\n");
}

/** What the join found, kept in the job's round folder (join.json): the join lane's brief and the dashboard read it. */
export type JoinState = {
  at: string;
  merged: number[];
  /** The stream whose merge conflicts, left in progress on the job branch for the join lane. */
  conflict: { n: number; name: string; branch: string; files: string[] } | null;
  /** Streams that also failed to merge: Kitchen merges them once the conflict is concluded. */
  pending: number[];
  /** The checks on the joined branch, when the merge went through. */
  checks: { ok: boolean; name?: string; exit?: number | null } | null;
};
export const joinFile = (dir: string, round: number) => path.join(roundDir(dir, round), "join.json");
export function readJoin(dir: string, round: number): JoinState | null {
  try {
    return JSON.parse(fs.readFileSync(joinFile(dir, round), "utf8")) as JoinState;
  } catch {
    return null;
  }
}

/** Pure: what went wrong at the join, in a few words (the finish line, needs-human's reason). */
export function joinProblem(s: Pick<JoinState, "conflict" | "checks">): string {
  if (s.conflict) return `s${s.conflict.n} "${s.conflict.name}" conflicts in ${s.conflict.files.join(", ") || "some files"}`;
  if (s.checks && !s.checks.ok)
    return `the checks fail on the joined branch (${s.checks.name ?? "?"}${s.checks.exit !== undefined ? `, exit ${s.checks.exit ?? "timeout"}` : ""})`;
  return "";
}

/** Pure, ADR 0047 §4: the join lane's brief: what Kitchen merged, what conflicts or fails, and the contract. */
export function joinBrief(ws: WorkStreams, ids: string[], s: JoinState, lane: number): string {
  const line = (n: number) => {
    const st = ws.streams[n - 1];
    const branch = `kitchen/${ids[n - 1]}`;
    if (s.merged.includes(n)) return `- s${n} "${st.name}" (${branch}): merged`;
    if (s.conflict?.n === n) return `- s${n} "${st.name}" (${branch}): **its merge conflicts** in ${s.conflict.files.join(", ")}: left in progress for you`;
    if (s.pending.includes(n)) return `- s${n} "${st.name}" (${branch}): conflicts too: Kitchen merges it once you concluded the one in progress`;
    return `- s${n} "${st.name}" (${branch}): merged before`;
  };
  return [
    `## Join the work streams (join lane ${lane} of ${JOIN_LIMIT}: not a new round)`,
    "",
    `This ticket was built as ${ws.streams.length} work streams, each by its own builder on its own branch. Kitchen merged them into your branch:`,
    "",
    ...ws.streams.map((_, i) => line(i + 1)),
    "",
    s.conflict
      ? `A merge is in progress in your worktree: resolve every conflict so both streams' work stays and fits the contract below, then \`git add\` the files and \`git commit --no-edit\` to conclude it. Never abort it: Kitchen refuses a branch without every stream.`
      : s.checks && !s.checks.ok
        ? 'Every stream is merged, but the checks fail on the whole (the failing check is under "Earlier rounds"). The fault is most likely where the streams meet: a name, a signature or a data shape one side uses differently from the contract.'
        : "",
    "",
    "Make the joined change work as the ticket says, and change only what the join needs: no stream rebuilt, no new behaviour, no clean-ups. Commit on your branch; Kitchen runs the checks again, then QA checks the whole ticket.",
    "",
    contractBlock(ws),
  ].join("\n");
}

/** Reads a split job's streams from its intake.md (as the split read them), or null. */
export function streamsIn(dir: string): WorkStreams | null {
  try {
    const ws = parseStreams(fs.readFileSync(path.join(dir, "intake.md"), "utf8"));
    return ws && "streams" in ws ? ws : null;
  } catch {
    return null;
  }
}

/** The files a stream's job folder starts with: the job's ticket, intake and clarifications, and its part (stream.md). */
const STREAM_COPIES = ["ticket.md", "intake.md", "clarifications.json"];
export const streamPart = (dir: string) => {
  try {
    return fs.readFileSync(path.join(dir, "stream.md"), "utf8");
  } catch {
    return "";
  }
};

/**
 * ADR 0047 §2: the job's work streams as child jobs `<id>.s<n>`, in Build, each from `base` on its own branch. Its
 * ticket, kind, risk and target are the job's; one round (it never comes back to Build: later rounds are the job's).
 */
export function createStreams(repo: string, job: Job, ws: WorkStreams, base: string, now = new Date()): Job[] {
  const dir = jobDirOf(repo, job.id);
  const at = now.toISOString();
  const copies: Record<string, string> = {};
  for (const f of STREAM_COPIES) if (fs.existsSync(path.join(dir, f))) copies[f] = fs.readFileSync(path.join(dir, f), "utf8");
  return ws.streams.map((s, i) => {
    const n = i + 1;
    const id = streamId(job.id, n);
    const child: Job = {
      id,
      title: shortTitle(`${s.name} · ${job.title}`) ?? job.title,
      ticket: job.ticket,
      stage: "build",
      round: 1,
      roundStart: 1,
      roundLimit: 1,
      risk: job.risk,
      surfaces: job.surfaces,
      kind: job.kind,
      base,
      branch: `kitchen/${id}`,
      worktree: "",
      ...(job.target ? { target: job.target } : {}),
      pr: null,
      files: s.owns,
      running: null,
      agentRuns: [],
      moves: 0,
      filed: [],
      stream: { parent: job.id, n, name: s.name },
      startedAt: at,
      updatedAt: at,
    };
    return createStream(repo, child, { ...copies, "stream.md": streamBrief(ws, n) });
  });
}

/** The job branch's worktree for the join (made from the branch the split created), recorded on the job. */
export async function joinWorktree(repo: string, job: Job): Promise<string> {
  const wt = worktreeOf(repo, job.id);
  if (!fs.existsSync(path.join(wt, ".git"))) {
    if (await branchExists(repo, job.branch)) await git(repo, ["worktree", "add", "-q", wt, job.branch]);
    else await git(repo, ["worktree", "add", "-q", "-b", job.branch, wt, job.base]);
  }
  if (job.worktree !== wt) await updateJob(repo, job.id, (j) => ({ ...j, worktree: wt }));
  return wt;
}

const inBranch = async (repo: string, branch: string, into: string) =>
  (await git(repo, ["merge-base", "--is-ancestor", branch, into], { allowFail: true })).code === 0;

/**
 * ADR 0047 §4: merge each stream branch the job branch doesn't hold yet, in order (Kitchen moves the job branch: its
 * lock, `kitchenMove`). Clean merges land. When any conflicts, the first of them is merged again and left in progress
 * for the join lane; the others wait (`pending`). A failure that isn't a conflict is an error.
 */
export async function mergeStreams(repo: string, job: Job, streams: Job[]): Promise<Pick<JoinState, "merged" | "conflict" | "pending">> {
  const wt = await joinWorktree(repo, job);
  const as = await commitArgs(wt);
  const merge = (c: Job) =>
    kitchenMoves(repo, job.branch, () =>
      git(wt, [...as, "merge", "--no-ff", "--no-edit", "-m", `Join work stream s${c.stream?.n} (${c.stream?.name}) into ${job.branch}`, c.branch], {
        allowFail: true,
      }),
    );
  const merged: number[] = [];
  const failed: Job[] = [];
  for (const c of streams) {
    const n = c.stream?.n ?? 0;
    if (await inBranch(repo, c.branch, job.branch)) continue;
    if (!(await merge(c)).code) {
      merged.push(n);
      continue;
    }
    if (await revParse(wt, "MERGE_HEAD")) await git(wt, ["merge", "--abort"], { allowFail: true });
    failed.push(c);
  }
  const first = failed[0];
  if (!first) return { merged, conflict: null, pending: [] };
  const r = await merge(first);
  const n = first.stream?.n ?? 0;
  // The others merged since, so this one went in after all.
  if (!r.code) return { merged: [...merged, n], conflict: null, pending: failed.slice(1).map((c) => c.stream?.n ?? 0) };
  const files = (await git(wt, ["diff", "--name-only", "--diff-filter=U"], { allowFail: true })).stdout.split("\n").filter(Boolean);
  if (!files.length) {
    if (await revParse(wt, "MERGE_HEAD")) await git(wt, ["merge", "--abort"], { allowFail: true });
    throw new Error(`could not merge ${first.branch} into ${job.branch}: ${(r.stderr || r.stdout).trim().split("\n").pop()}`);
  }
  return { merged, conflict: { n, name: first.stream?.name ?? "", branch: first.branch, files }, pending: failed.slice(1).map((c) => c.stream?.n ?? 0) };
}

/** The streams the job branch doesn't hold yet (a join lane must leave none). */
export async function unjoined(repo: string, job: Job, streams: Job[]): Promise<Job[]> {
  const out: Job[] = [];
  for (const c of streams) if (!(await inBranch(repo, c.branch, job.branch))) out.push(c);
  return out;
}

export const writeJoin = (dir: string, round: number, s: JoinState) => writeAtomic(joinFile(dir, round), `${JSON.stringify(s, null, 2)}\n`);

/**
 * ADR 0047: once the job joined its streams, their worktrees and branches go (the job branch holds their commits; the
 * stream jobs' folders stay). Idempotent. The line's tail: "; its 3 work streams' worktrees and branches removed", or "".
 */
export async function dropStreams(repo: string, job: Job): Promise<string> {
  let n = 0;
  for (const k of streamsOf(repo, job.id)) {
    const wt = k.worktree || worktreeOf(repo, k.id);
    const had = fs.existsSync(wt) || (await branchExists(repo, k.branch));
    await dropTrial(repo, wt);
    await git(repo, ["branch", "-D", k.branch], { allowFail: true });
    if (had) n++;
  }
  if (n) await git(repo, ["worktree", "prune"], { allowFail: true });
  return n ? `; its ${n} work streams' worktrees and branches removed` : "";
}
