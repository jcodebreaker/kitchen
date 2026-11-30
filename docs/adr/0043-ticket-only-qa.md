# Ticket-only QA

**Status.** Accepted, 2026-11-30, by the user ("ok start fixing everything"). Amends ADR 0035 (a job does only its ticket) and ADR 0017 §2, §3 (QA follows the touched features' recipes; the merge check drives them).

## Why

The person's rule is "a job does only its ticket: never test beyond the ticket without my say". ADR 0035 made recipes advisory, but every job still drives them:

- QA follows the touched features' recipes on every job and writes `R-` rows. They can't send the job back to Build, but they cost QA's time and tokens, and the Report lists the ones that failed as work nobody asked for.
- The merge check (the regress lane) drives the touched features on the trial merge. A failure holds the job at Ready (in PR mode, the PR opens saying so): the person has to answer for something outside the ticket.

A reviewer asked for a mode where only the ticket's agreed criteria decide a job, and the broader recipe checks happen in their own runs: the sweep at the release cut and the verify runs, which the person starts.

A second point from the same review: QA's "Fresh data between criteria" rule resets the app before a criterion that depends on changed data. Criteria that form one journey (offer → approve → save → invoke) each start from the previous step's result, so a reset between them erases what the next step needs, and QA reports it NOT_RUN or hand-seeds around it.

## Decision

1. **`qa.scope` in kitchen.yaml: `ticket+recipes` (the default) or `ticket`.** `ticket+recipes` is today's behaviour: nothing changes unless the person sets it.
2. **With `ticket`, QA checks only the criteria.** The QA brief names the features the job touches (id, file, `Code:`) without their recipes, and says: check only the criteria, follow no recipe, write no `R-` rows. QA still keeps the map for what the ticket adds or changes (a new feature's file, a changed selector): that is the ticket's own work, and it is how the sweep and later jobs learn the feature. The one exception to "drive nothing else": QA drives each map step it adds or changes, once, since nothing else drives it before the merge. A round 2 re-drive re-drives the criteria only. A check ticket (`KIND: check`) is unchanged: the person asked for that run.
3. **With `ticket`, the merge check drives no feature.** The trial merge on the target's tip still happens, and every kitchen.yaml check runs on it (the `when: merge` ones too: they are the project's own tests, not Kitchen driving features). The seam is the merge gate: the touched features are listed as before but not returned, so the job never enters the regress lane and lands (or its PR opens) when the checks pass. The log line names what wasn't driven: `001  review PASS, ticket-only: features not driven (kitchen.yaml qa.scope): search-books → merged into staging (4d334e7)`. The Report's What was checked says the same in place of "With a recipe in the verify map (QA drives them)". A job already in the regress lane when the option is set finishes it, and isn't driven again if the target moved.
4. **Nothing else changes.** `kitchen verify sweep` and the other verify runs drive every feature when the person runs them; the map's contract, the backstop against weakening it, and the checks are the same in both modes.
5. **One journey, one run of data** (role text only). Criteria that form one journey, each step's `given:` being the previous step's result, run in order on the same data with no reset between them; the first row's note says so. QA resets before the journey's first step when it needs fresh data, and after its last when a later criterion does. The rule against editing the app's data files or the suite stays: QA gets no new freedom.

## Not chosen

- **Ticket-only as the default:** the merge check is how one job breaking another is caught between sweeps. A person who runs sweeps often can turn it off; the default keeps the safety net.
- **Two keys (one for QA, one for the merge check):** both answer the same question, whether a job tests beyond its ticket. One switch matches the person's rule.
- **Dropping the trial merge's checks too:** they are the project's tests, the gate that says the merged code builds and passes. They don't drive features.
- **Letting QA seed a journey's later steps by hand:** the existing scenarios and the app's own API cover a state a journey can't reach; editing data files stays refused.
