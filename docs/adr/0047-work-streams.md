# Work streams: several builders on one ticket at once

**Status.** Proposed, 2026-12-01. This is wave 3 of `docs/plans/2026-12-01-sous-chef-streams-live.md`. Mock-up: `docs/mockups/sous-chef-live.html`, steps 2, 3 and 6.

## Why

- **One ticket is built end to end by one Build lane.** On cheaper models (sonnet, haiku), that is the slow part of a job.
- **Today Kitchen can only split a ticket into serial follow-up tickets** (`AFTER:`, ADR 0020).

The person wants 3–5 cheaper builders working on parts of one ticket at the same time, with Kitchen orchestrating.

This is not subagents inside a lane: #46 still holds. Kitchen starts several lanes.

## Decision

1. **Intake may split.**
   - Intake's output gets an optional `## Work streams` section with 2–5 streams. Each stream has:
     - a name;
     - a goal;
     - the files it owns;
     - the shared contract: route names, function signatures and data shapes the other streams rely on.
   - **Rule:** no file is owned by two streams. If two parts must share a file, they are one stream.
   - With no section, the job is one stream, as today. Kitchen code refuses a section that breaks the rule and treats the job as one stream, with a note.
2. **A stream is a child job.**
   - Each stream is a job record `<id>.s<n>`, with its own `running`, worktree, branch `kitchen/<id>/s<n>`, activity file and tries.
   - It reuses everything that assumes one lane per job: `machine.ts` `running`, the scheduler's `inflight`, the hooks' `KITCHEN_JOB`, stop, and stranded detection.
   - The parent waits in `build` until every child is DONE. Each child lane counts against `parallel`.
   - A child refused 3 times, or that ends BLOCKED, sends the parent to needs-human. That raises an event for Sous-chef (ADR 0046).
3. **Every stream gets the whole picture.** Its brief has the ticket, its own stream, the other streams' names and owned files, and the full shared contract, word for word the same in each brief.
4. **Join.**
   - When all the children are done, Kitchen merges their branches into `kitchen/<id>` in code, then always runs the project's checks on the joined branch.
   - A git conflict or red checks starts one join lane: a builder on the job branch, given the conflict or the failing checks and the contract.
   - The join lane doesn't count as a round (like a catch-up). Its limit is 2, then needs-human.
5. **After the join, nothing changes.**
   - QA and review run on the job branch as today.
   - When QA or review sends the job back, one builder fixes the whole ticket on the job branch. Streams are a round-1 tool only.
6. **The dashboard** shows the streams nested under Build, each with its live line (ADR 0045).
7. **Measure before relying on it.**
   - The bench records time per lane.
   - It gains 2–3 genuinely large tickets that split naturally, plus a third arm: the same work as parallel slice jobs, which already works today.
   - It also measures with a full queue.
   - Streams are kept on by default only if the median of 5 runs on cheap models is at least 30% faster wall-clock, with a pass rate no worse and cost no more than 20% higher. Otherwise `build.streams: off` becomes the default and the result is written here.

## Not chosen

- **`job.streams[]` inside one job.** One lane per job is assumed throughout the engine. Child jobs keep it true.
- **A separate planner lane before build.** Intake already writes FILES and slices (`roles/intake.md`). Kitchen code decides whether a split is allowed.
- **Each stream's builder fixing its own part in later rounds.** Problems found by QA and review sit where the streams meet. The user chose one builder.

## Consequences

- More lanes per job: faster when the queue is light, and competing for `parallel` when it's full. The bench measures both.
- Contract drift between streams is the main risk. The shared contract in every brief, plus checks after the join, catch it before QA.

## Implementation notes (2026-12-01)

What the code does where the decision above leaves room, and the one place it differs.

- **Branch name: `kitchen/<id>.s<n>`, not `kitchen/<id>/s<n>`.** Git can't hold a branch `kitchen/<id>` and branches under `kitchen/<id>/` at once (a ref is a file or a folder, never both). The stream's branch is `kitchen/` plus its job id, like every other job's.
- **When the split happens.** Kitchen splits a job when it plans a wave (`kitchen job next`), once the job is in Build, before its first Build, with nothing on its AFTER: line unfinished. That covers both ways into Build: intake's ACCEPT and `kitchen approve`. A `kitchen job start` of the parent before that splits it too.
- **A stream's Build runs no checks.** One part alone may not pass them: it calls what another stream builds. The checks run once on the join, always. A stream's Build is otherwise checked as any Build: committed, clean, from its base, no verify-skill edits.
- **The join.** Kitchen merges every stream it can cleanly, in order. When some conflict, it leaves the first one's merge in progress on the job branch for the join lane (the builder concludes it, as for a catch-up) and merges the rest once the lane ends; one that conflicts then gets another join lane. Each join lane counts towards the limit of 2, whatever ended the one before (a conflict, red checks, a refused result). A join lane that ends `BLOCKED:` goes to a person. The person's answer resets the count.
- **A stream that stops.** Its job goes to needs-human with the stream's reason; the other streams finish their lane but none starts while the job waits. Once the person answers the job (`kitchen feedback`), the stopped stream builds again with their words in its brief.
- **What the person does to the job, its streams follow:** pause, stop, resume, remove, restore and reject. A stream never shows as a job of its own: not on the board, in `kitchen status`, `kitchen report`, intake's view of the queue or triage.
- **`build.streams`** is `on` by default (`true`/`false` read as on/off). Off, intake's section is ignored.
- **After the join.** Once joined, the streams' worktrees and branches are removed (their jobs' folders stay). While Kitchen joins (merge and checks), the job takes one lane's room under `parallel`, as a Build's checks do.
- **The person acts on the job, never on a stream.** `kitchen reject` and `remove` refuse a stream's id. While the streams aren't joined, an answer to the job sends it back to Build only.
- **The bench's slices arm** files each part as its own ticket after the one it needs (`AFTER:`), the way a ticket is sliced today, so it is sequential by nature.
