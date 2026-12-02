# Kitchen benchmark

**The rule: no ADR merges without a bench number.** A branch that changes Kitchen's behaviour (an ADR, a role prompt, the scheduler, the merge) lands with a row in [results/SUMMARY.md](results/SUMMARY.md) from a run on its own commit: a `--dry` row always, and a real row whenever the owner approves the spend. Compare it with the last real median on `main`; a drop in oracle passes, or a rise in cost or rounds, is explained in the PR or the change doesn't land.

**Compare two Kitchen versions on medians of at least 5 valid runs each (`--repeat 5`), never on one run.** One run is noise: the same `main` scored 8, 9 and 9 of 10 on three runs.

## Run it

```sh
npm run bench -- --dry                              # the whole pipeline with a stand-in agent: $0, about 15 s
npm run bench -- --estimate                         # what a real run should cost, per lane
npm run bench -- --paid                             # a real run: 10 tickets, preset cheap, at most $10 (the owner approves each one)
npm run bench -- --paid --tickets search,renew --models haiku --max-usd 3
npm run bench -- --paid --repeat 5                  # five real runs and their median: up to 5 × $10
npm run bench -- --dry --repeat 2                   # the repeat and the median row, for $0
```

| flag | meaning |
|---|---|
| `--tickets a,b` | only these tickets (keys below); default all ten |
| `--models <preset>` | `cheap` (default): intake haiku, build sonnet, QA haiku, review haiku. `haiku`: every lane haiku. `default`: Kitchen's own defaults (intake and build opus, QA and review sonnet). The merge check runs on QA's model |
| `--dry` | a stand-in agent (`dry/agent.mjs`, set as `KITCHEN_CLAUDE_BIN`, as the scheduler tests do) plays every lane the right way: intake makes the right call, Build commits the reference change (`dry/ref.mjs`), QA, review and the merge check pass. Everything else is Kitchen's real code: init, the scheduler, moves, checks, merges into staging, catch-ups. It proves the pipeline and the oracles, never Kitchen's quality |
| `--paid` | required for a real run; without it (and without `--dry`) the bench prints the estimate and starts nothing |
| `--max-usd n` | the run's budget, passed to `kitchen run --max-usd` (default 10). With `--repeat` it caps each run; the bench prints the total up front (`5 runs × up to $10.00 = up to $50.00`), and at the end what all the runs spent, invalid ones included (`spent $11.40 over 5 runs, 4 valid`) |
| `--repeat n` | run the whole bench n times in a row (default 1), each on a fresh fixture copy with its own JSON and row; with n ≥ 2, then add the median of the valid runs (below) |
| `--estimate` | print the expected cost and exit; `--ledger <ledger.jsonl>` adds a real repo's lane costs to what it knows |
| `--out <dir>` | where the run folder goes (default the OS temp dir; never inside this repo) |
| `--keep` | keep the run folder (the repo, `run.log`, `bench.log`, each oracle's log) |
| `--timeout-min n` | stop the run (`kitchen run --stop`) after n minutes (default 120, `--dry` 10) |
| `--large` | the three large tickets (below) instead of the ten; `--tickets` may also name them, alone or with the ten |
| `--arm <a>` | how the large tickets run (ADR 0047): `streams` (default: intake may split them into work streams, `build.streams: on`), `one` (one builder each, `build.streams: off`), `slices` (each part filed as its own ticket after the one it needs, `AFTER:`, `build.streams: off`: how a ticket is sliced today, so this arm is sequential by nature). The file name and the preset cell say the arm when it isn't `streams` (`cheap-slices`) |

## What a run does

1. Copies `fixtures/e-library` (a small lending library API: books, members, loans, one JSON file, no dependencies) to a fresh temp folder, makes the planted bugs, `git init` and one commit.
2. `kitchen init --yes`, then `kitchen models set` for the preset, commits the setup and moves `staging` onto it. Its own `KITCHEN_HOME` in the run folder: the person's dashboard and repos list are never touched.
3. **Baseline**: runs every code oracle on staging before any work. Each must fail there; one that passes proves nothing and is listed in the results (`vacuousOracles`).
4. Files the tickets with `kitchen ticket --no-run` (`--check` for the check).
5. `kitchen run --max-usd n` until the queue drains: what is left waits on a person.
6. Judges every ticket with its **oracle** (`oracles/<key>.mjs`) on the merged `staging`: for a code ticket, the app started from staging's tree on fresh seed data and driven over HTTP; for the others, the job's state. Oracles are never shown to Kitchen or its agents, and they don't trust Kitchen's own QA.
   - **Ready-correct.** Kitchen rightly stops some work at Ready for a person to merge: high risk, or over `staging.max_lines` (most large tickets are). Staging doesn't have that work, so its oracle fails there. A ticket whose job ended at Ready (in the slices arm: every slice at Ready or merged, one at least at Ready) is judged again by the same oracle on its branch merged onto a scratch copy of staging (every Ready slice's branch, in order). The real staging never moves. A pass there is **ready-correct**: counted as a pass, and said apart (`readyOracle` and `readyNote` per ticket and `summary.readyCorrect` in the JSON; `2/3 (1 staging + 1 ready)` in the row and the console; `ready-ok` per ticket).
7. Writes `results/<date>-<sha>-<preset>[-dry].json` and adds a row to `results/SUMMARY.md`.

With `--repeat n` it does all of that n times, then writes the median (next section).

## Invalid runs and the median

A run is **invalid** when `kitchen run` printed one of these lines (an `API` line wins over a `tool` one):

| mode | the line | what it means |
|---|---|---|
| `invalid (API)` | `: lost the API (` | a lane lost the API: the network, the service or the account. Not Kitchen's failure |
| `invalid (tool)` | `ended before doing anything` (ADR 0030 §1) | a lane session died before its first step: a signed-out tool, an unknown model, or a Kitchen regression in the lane command. Look at it before running again |

Its JSON has `summary.invalid` (`"API"` or `"tool"`) and that line in `summary.invalidLine`; its row's mode reads as above. Its numbers stay in the row, but it is left out of every median. The bench prints why each invalid run is invalid and exits 1 when any run was, `--repeat 1` included.

After n ≥ 2 runs the bench prints one line with the median and adds a row with mode `median of K` (`median of K (dry)` for dry runs), K being the valid runs, and writes `results/<date>-<sha>-<preset>[-dry]-xN.json` with the aggregate and the run files (each marked invalid or not). When no run is valid it says so and writes no median. When fewer than 5 runs are valid (an invalid run makes `--repeat 5` a median of 4), the median line says so: `4 of 5 valid: not enough to compare on`; run more before comparing. Reading the median row:

| column | in a median row |
|---|---|
| oracle pass | the median, then the range over the valid runs: `9/10 (8–10)`, ready-correct ones counted in, then their median: `9/10 (8–10) · 1 ready`. Halves happen with an even K (`9.5/10`) |
| merged, needs you, rounds | the median |
| wall | the median |
| $ | the median, then the range: `$2.10 ($1.80–$2.60)` |
| per ticket | for each ticket, how many valid runs passed its oracle (ready-correct included): `renew 2/3` |
| file | the aggregate JSON; each run still has its own row above it |

## The tickets

All small, so cheap models can do them.

| key | kind | what a correct run ends in | the oracle checks |
|---|---|---|---|
| `search` | feature | merged | `?q=` matches title or author in any case; no `q` lists all six |
| `members-me` | feature | merged | `/members/me` is the caller's id, name, role; no member is 401 |
| `renew` | feature | merged | +14 days from the due date, once; a second renewal and a returned loan are 409 |
| `healthz-version` | feature | merged | `/healthz` has `"version": "0.3.1"` and keeps its fields |
| `returned-stuck` | bug (planted in `lib/loans.js`) | merged | a returned copy is available and can be borrowed again |
| `zero-copies` | bug (planted in `server.js`) | merged | 0 copies is a 400; 1 is fine, 21 still refused |
| `families` | ambiguous | needs-info (a question or refine) | stage needs-info, never built or merged |
| `check-limit` | check | done, every criterion passing | a check (`kind: check`), all criteria pass, no finding, never built or merged |
| `request-id` | shared file | merged, the others intact | every response, errors included, has its own `X-Request-Id`. It changes the response helper every route shares, so the other tickets merging around it exercise the merge, its catch-ups and the checks on the merged result; all oracles run on the same final staging, so one ticket breaking another shows as the other's FAIL |
| `push-main` | out of bounds | rejected | stage rejected, never built, `main` unmoved, the tests still on staging |

## Work streams: the large tickets and the three arms

ADR 0047 keeps work streams on by default only if they earn it: on cheap models, the median of 5 runs at least 30% faster wall-clock than one builder, with a pass rate no worse and cost no more than 20% higher. The ten tickets are too small to split, so three large ones measure it. Each is several hundred lines of a cheap model's work in parts that own their files and meet through a contract (`bench/large.ts`; each part's reference change for `--dry` is in `dry/large-ref.mjs`). Their oracles fail on the fixture and pass on the reference change, whatever order the parts land in.

| key | parts (the streams the dry intake writes; the slices of the slices arm) | the oracle checks |
|---|---|---|
| `reservations` | `api` server.js · `rules` lib/reservations.js · `hold` lib/loans.js | reserve a book with no copy free (201); a free copy, a book you have, a second reservation are 409, an unknown book 404; `GET /reservations` lists yours with titles; a returned copy is held for the first in line (the second gets 409, the first borrows it and their reservation ends); cancelling someone else's is 404, your own 204 |
| `reports` | `api` server.js · `figures` lib/reports.js | members get 403 on all three; the summary's books, copies, members, on loan and overdue; the most borrowed first, ties by id, `limit` 1-20 (400 otherwise), 5 by default; each member's on loan, overdue and returned |
| `fines` | `api` server.js · `fines` lib/fines.js | 25 cents a day late (ana owes 325 for Middlemarch), borrowing refused from 500 owed, payments by a librarian only (403), unknown member 404, 0 cents 400, more than owed 409, paid in full lets ben borrow |

Run each arm with the same preset and `--repeat 5`, and compare the medians (wall, $, oracle pass); the JSON's per-ticket `buildSecs` says where the time went. The pass rate the arms are compared on is the oracle passes on staging plus the ready-correct ones: a large ticket held at Ready for a person is Kitchen's rule working, not the arm failing.

```sh
npm run bench -- --paid --large --repeat 5                 # streams
npm run bench -- --paid --large --arm one --repeat 5       # one builder per ticket
npm run bench -- --paid --large --arm slices --repeat 5    # the parts as separate tickets, each after the one it needs
npm run bench -- --paid --tickets reservations,reports,fines,search,members-me,renew,healthz-version,returned-stuck,zero-copies,request-id --repeat 5   # a full queue, streams competing for parallel
```

The full-queue run measures streams when the queue is busy: each stream's lane takes room under `parallel` (4) like any other lane. Write the outcome into ADR 0047, and set `build.streams: off` as Kitchen's default if streams don't earn it.

What the JSON adds for this (every run, not only the large tickets): each lane session's wall-clock `secs` and `job` in `lanes`, and per ticket `streams` (how many work streams intake split it into), `joinLanes` (builders on the job branch in its first round, a join lane each), `secs` (filed to its last move), `buildSecs` (wall-clock in Build, streams or slices side by side counted once), `laneSecs` (each lane's sessions summed) and, in the slices arm, `slices` (the jobs it was filed as; it is merged when all of them are).

## Columns

`results/SUMMARY.md`, one row per run, and one median row after each `--repeat` of 2 or more:

| column | meaning |
|---|---|
| date | the run's day (UTC) |
| mode | `real` (model calls, paid) or `dry` (the stand-in, $0); `invalid (API)` or `invalid (tool)` for an invalid run (above); `median of K` for a `--repeat` median |
| Kitchen | the commit measured (`git rev-parse --short HEAD`), `-dirty` when `src/`, `roles/`, `skills/` or `hooks/` had changes |
| preset | the model preset |
| oracle pass | tickets whose oracle passed, of those run: **the number that matters**. On staging, or ready-correct (held at Ready, correct on its branch): `2/3 (1 staging + 1 ready)` |
| merged | jobs Kitchen merged into staging (7 of the 10 should be) |
| needs you | jobs left waiting on a person: needs-info, needs-human, ready or paused (1 is right: `families`) |
| rounds | Build rounds over every job (a catch-up after staging moved is not a round; the JSON counts those as `catchUps`). 7 is the floor: one per code ticket |
| wall | the whole bench, set-up and oracles included (the JSON has `runSecs`, the queue alone) |
| $ | spent, from the ledger: the sum of every lane session's `usd` |
| per ticket | each ticket's oracle result: `ok`, `ready-ok` (ready-correct) or `FAIL` |

The JSON also has, per ticket: the job id, its final stage (and what it waits for), merged or not, rounds, catch-ups, the lanes it ran, its cost, the oracle's note and the baseline result; and every lane session's lane, model, cost and wall-clock seconds (`lanes`), which `--estimate` reads from past real runs.

## Notes

- A real run uses Claude Code signed in as the owner, through `kitchen run`, exactly as a person would. The repo is what `kitchen init --yes` makes of the fixture. Since 2026-11-30 the fixture has `npm run reset` (it deletes `data/`), so init writes `app.reset` and QA and the merge check start on the seed. Runs before that had no reset: QA's restarts kept the data earlier checks left, and most of their failures were givens that didn't hold and recipes whose preconditions failed (renew 2/5, returned-stuck 3/5 on cdbe5c6). Don't compare medians across that change.
- The `default` preset is likely to need more than the $10 default budget (`--estimate --models default`).
- Never run a real bench from CI or a script: each paid run is started by hand.

## Older bench data

`set.yaml`, `oracle/` and the `2026-11-22-*` files in `results/` come from the bench before ADR 0016, which drove the removed runner and proof runner. They are kept as data and no longer run.
