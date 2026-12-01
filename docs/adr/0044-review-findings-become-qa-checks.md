# Review findings become QA checks

**Status.** Proposed, 2026-12-01. Follows a run where the build, QA and review rounds went in a loop until the job was out of rounds.

## Why

A run on another repo went like this, round after round:

1. Build fixes the cases review named.
2. QA drives the same criteria again, the same way, and says PASS on all five.
3. Review finds another case nobody tested, and blocks.
4. Repeat, until the job is out of rounds and lands on the person.

The findings were real and belonged to the ticket. Three gaps in Kitchen made the loop:

- **QA never sees what review found.** `earlier()` (the previous rounds' red checks, QA FAILs and blocking findings) goes only to Build and Intake (`src/engine/jobs.ts`). QA's next round gets the same criteria and no word of the finding, so it repeats its journeys, and its PASS says nothing about the case review named.
- **Nothing makes QA show a finding is fixed.** A verdict has `C<n>` rows (criteria) and `R-` rows (recipes). A finding has no row, so a PASS can't be wrong about it, and a fix for F2 that breaks F1 again goes unseen.
- **Review starts each round blind.** It doesn't get its own earlier findings (only on a catch-up), so it doesn't check the old ones are fixed, and nothing asks it to report every finding at once: one finding per round costs a full Build and QA each.

Raising the round limit would only run the same loop longer.

## Decision

1. **A blocking finding becomes a check that stays.** Every blocking finding of every earlier review in the job becomes a required QA row with the id `RV<round>-<finding id>` (`RV1-F2`). It is read from the earlier `review.json` files each time; nothing new is stored. The list only grows: round 3's QA checks round 1's findings too, so one fix can't quietly undo another.
2. **QA's brief names them.** A section "Review findings to check" lists each id with where (`at`) and why. QA drives the exact case the finding names through the app (the input, the user, the state), not the criterion's usual path, and reads the result back (ADR 0038). A finding the app can't show (a missing index, a race) is checked with the test Build added for it, citing that run's output.
3. **Kitchen refuses a verdict without those rows**, the same as a missing criterion row: each needs a result and evidence. An `RV` row counts toward the verdict like a criterion: FAIL sends the job back to Build with QA's note, NOT_RUN follows the NOT_RUN rule. `qa.scope: ticket` keeps them, because they are this ticket's work.
4. **Build sees each finding fail first.** The builder's "Earlier rounds" already lists the findings. For each blocking one, Build makes it happen first (a test that fails, or the steps against the app), as for a bug (ADR 0038), and the final line says how: `seen failing: RV1-F2 by <how>`.
5. **Review checks its old findings and reports all its new ones.**
   - From round 2, the review brief lists the earlier blocking findings and QA's `RV` rows for them. The reviewer reads each fix and says in its summary whether each is fixed. A finding that isn't blocks again with its old id.
   - Every round: report every blocking finding you can show, in this one review. Each round costs a full Build and QA.

## Not chosen

- **More rounds.** It runs the same loop longer.
- **Telling review to block less.** The findings were real and in scope. The fix is that they're checked once found.
- **Kitchen writing the tests.** Build writes them; Kitchen only asks QA to show each case.
- **Storing a list of findings in the job.** The `review.json` files are the record; reading them back keeps one source.

## Consequences

- A job that has been blocked has more rows to check, so QA takes longer each round. It costs less than a round wasted on a case already found.
- The bench shows whether rounds and cost go down. Few bench tickets reach a second review, so a ticket that does is worth adding.
