# A branch moved only when no one else did

**Status.** Accepted, 2026-11-30, by the user ("ok"). Amends ADR 0030 §2 (a lane never touches another job's branch).

## Why

When a lane opens, Kitchen notes every other job's `kitchen/<id>` tip. At `finish`, if one moved and no Build of that job worked meanwhile, ADR 0030 §2 blames this lane, refuses it and spends a try. It assumed that job's own Build commits, and Kitchen's catch-up at that Build's start, are the only legitimate moves. That is wrong. Kitchen itself moves job branches:

- the catch-up of the target into a job branch when a Build starts (`catchUpWithTarget`). It happens before that Build's run is recorded, so a lane finishing in that gap was blamed;
- QA's map updates, committed on the job branch when QA passes (`landMap`). No Build is working then;
- a merge into a target that is another job's branch (`kitchen ticket --into kitchen/<id>`).

In five paid bench runs it refused innocent lanes 22 times (3 to 8 per run in every older bench log too):

```
002-… qa again (try 2 of 3): kitchen/001-…'s branch, moved while this lane ran (3f02e61 → b89b240)
004-… build again (try 3 of 3): kitchen/003-…'s branch, moved while this lane ran (7d0795f → 31dedf5)
```

## Decision

1. **Kitchen records its own moves.** Every place Kitchen moves a branch that is a job's runs the move under that job's lock (`kitchenMoves`), and records where it left the branch and when: `kitchenMove: { tip, at }` on the job. It is recorded only when the branch actually moved.
2. **A move is the lane's only when no one else made it.** At `finish`, another job's branch that moved is fine when, read under that job's lock:
   - it is where Kitchen last left it, by a move made after this lane opened; or
   - a Build of that job worked while this lane ran (a builder commits there, and concludes a conflicting catch-up).

   Anything else is still refused, with the same words. Reading under that job's lock means a Kitchen move in flight lands and is recorded before the check looks.
3. QA and Review agents don't commit on their branch (Kitchen commits QA's map updates), so they don't count as working there. Regress drives a detached trial merge, intake its own checkout.

## Not chosen

- **Dropping the check:** it is what catches a lane that writes another job's branch, by `git -C`, `update-ref` or a stray `cd`.
- **Any lane of that job working meanwhile:** a QA or Review agent never commits; counting them would let a stray write through whenever the other job is in QA.
- **Kitchen's author identity on the new tip:** an agent can commit as anyone.
- **Comparing against the other lane's own tips or the reflog:** a second record of the same thing, and the reflog doesn't say who moved the branch.
