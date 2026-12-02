// moveJob: Kitchen's lanes (jobs.ts), the person's verbs (control.ts) and Sous-chef's (sous.ts) all move a job with it.
import { appendLedger } from "../ledger/append.ts";
import { type Job, MoveRefused, move, type Stage } from "./machine.ts";
import { streamsOf, updateJob } from "./store.ts";

/**
 * The one way a job moves: under the job lock, through the stage table (machine.ts), logged in the ledger.
 * `check` sees the job as it is on disk and may refuse (a string) before the move is made.
 */
export async function moveJob(
  repo: string,
  id: string,
  to: Stage,
  o: {
    reason?: string;
    who: "orchestrator" | "person" | "sous-chef";
    check?: (j: Job) => string | null;
    patch?: (j: Job) => void;
    catchUp?: boolean;
    mergedOnGitHub?: boolean;
  } = {
    who: "orchestrator",
  },
): Promise<Job> {
  let from: Stage = "intake";
  let round = 1;
  const j = await updateJob(repo, id, (disk) => {
    const why = o.check?.(disk);
    if (why) throw new MoveRefused(why);
    from = disk.stage;
    round = disk.round;
    const n = move(disk, to, { reason: o.reason, catchUp: o.catchUp, mergedOnGitHub: o.mergedOnGitHub });
    o.patch?.(n);
    return n;
  });
  appendLedger(repo, {
    job: id,
    stage: from,
    round,
    event: "move",
    key: `${id}/m${j.moves}`,
    result: to,
    detail: { who: o.who, ...(o.reason ? { reason: o.reason } : {}), ...(o.catchUp ? { catchUp: true } : {}) },
  });
  // ADR 0029 §5: every way out of a lane stops the job's app (done, rejected, needs-human, paused or stopped).
  if (LEFT_LANES.includes(to)) await stopJobApp(repo, id);
  // ADR 0047: a job a stopped work stream sent to a person is back in Build: that stream builds again.
  if ((from as Stage) === "needs-human" && to === "build" && j.streams?.phase === "build")
    for (const k of streamsOf(repo, id).filter((x) => x.stage === "needs-human")) await moveJob(repo, k.id, "build", { who: o.who });
  // ADR 0046 §6: the person hears of a job that waits on them from Kitchen itself, Sous-chef running or not: one
  // that needs them, or one held at Ready for them (tellPerson says nothing of a Ready job that isn't held).
  // A work stream (ADR 0047) is its parent's: the parent is what waits on the person.
  if ((to === "needs-human" || to === "needs-info" || to === "ready") && !j.stream) (await import("../sous-chef/notify.ts")).tellPerson(repo, j);
  return j;
}
const LEFT_LANES: readonly Stage[] = ["done", "rejected", "needs-human", "paused"];

/** The job's app (QA's, the merge check's) stops, best effort. */
export async function stopJobApp(repo: string, id: string): Promise<void> {
  await (await import("../qa/app.ts")).appDown(repo, id).catch(() => {});
}
