# Sous-chef: one always-on assistant that keeps the kitchen moving

**Status.** Proposed, 2026-12-01. This is wave 2 of `docs/plans/2026-12-01-sous-chef-streams-live.md`. It builds on ADR 0045. Mock-up: `docs/mockups/sous-chef-live.html`, steps 4, 5, 8, 9 and 10.

## Why

- **The person does the supervising by hand.** They keep their own long Claude Code session open on a strong model to babysit Kitchen: jobs that go stale, jobs that never finish, review loops, and failures nobody explains.
- **Kitchen itself watches nothing.**
  - No lane has an idle or wall-clock timeout, and stranded lanes are found only when a run starts.
  - `kitchen run` exits when the queue drains (`scheduler.ts:534`), and stops starting lanes after a lost API (`:375`).
  - In-session `/kitchen run` (ADR 0030 §6) is the nearest thing, but it only works the queue.

The person's words: Sous-chef is "my own executive assistant to the swarm of agents". They are the head chef.

## Decision

1. **One Sous-chef for every repo on the dashboard.**
   - `kitchen sous-chef` is a long-lived Kitchen process. It hosts one persistent headless Claude session on the strong model, fed through stdin, the same as ADR 0045.
   - It prints that session's words to the terminal and forwards what the person types. That terminal is "Sous-chef's terminal".
   - The repos are the ones in `~/.kitchen/repos.json` (ADR 0019).
   - Codex hosting came later: see "Codex" below.
2. **Kitchen code detects trouble and wakes Sous-chef.**
   - Sous-chef doesn't poll. The host appends events to `~/.kitchen/events.jsonl`, one per line, each with repo, job and kind, and wakes the session with each new event as a user message.
   - Event kinds:
     - `quiet`: a lane's activity file has had no new line for 10 minutes while its process is alive;
     - `crashed`: a lane's process ended without a result;
     - `run-stopped`: the run stopped while jobs could still move, for example after a lost API;
     - `round`: a job went back to build;
     - `needs-human`;
     - `needs-info`: intake wants answers;
     - `held`: a job passed but waits at Ready for the person (a large diff or high risk to review, a merge that failed, a feature the merge check saw fail, its PR open). Added after a merge into a missing staging branch sat at Ready unreported: Ready waits on the person as much as needs-human does;
     - `merged`.
   - The host checks every 30 s, so detection works when no `kitchen run` is alive.
3. **Safe actions: Sous-chef acts alone and leaves a note.**
   - `kitchen job restart <id>` restarts a quiet or crashed lane from its worktree.
   - `kitchen run --wake` restarts a stopped run.
   - `kitchen message <id> --to <lane|next>` gives a builder clearer directions (ADR 0045).
   - `kitchen ticket` files a new ticket for a steer that widens a job, then tells the person.
   - `kitchen note <id> "…"` leaves a note.
   - Every action writes a note on the job: a `notes.jsonl` line with who (`sous-chef`), what and when. The dashboard shows notes on the step path.
4. **Actions that need the person.**
   - `kitchen job overrule <id> --finding <RV id> --person "<their words>"` lets through work that review blocked. Without `--person` it refuses.
   - `kitchen job hand-back <id> --person "…"` gives up on a job.
   - Merging is never Sous-chef's: a guard hook in its session refuses `kitchen merge`, `gh pr merge` and git pushes to staging or main.
5. **Unclear tickets.** A `needs-info` event makes Sous-chef run the refine conversation (ADR 0020) with the person in its terminal, then file the answer with the existing verb. The separate `/kitchen refine` step goes away; its brief writer stays.
6. **Reaching the person.**
   - A job that goes to needs-human or needs-info, is held at Ready for the person, or a Sous-chef question, shows in three places:
     - a Mac notification (`osascript`; `notify-send` on Linux), sent by Kitchen code so it works even without Sous-chef;
     - the dashboard's Needs-you row, with an answer box;
     - the terminal.
   - **When the person is away**, only that job waits and everything else keeps moving. One reminder notification follows after 30 minutes.
   - An answer typed on the dashboard goes into the job's thread, and Sous-chef reads it as an event.
7. **Kitchen bugs.**
   - By default, Sous-chef writes `~/.kitchen/bugs/<date>-<slug>.md`: what happened, how to repeat it, and the suspected place.
   - When `kitchen` itself runs from a git checkout of Kitchen's source (the person's own machine), Sous-chef may fix Kitchen on a branch in that checkout and open a PR. It never touches the running build.
8. **Memory.** The session is persistent, and Claude Code compacts it. The notes on jobs and `events.jsonl` are the durable record. On a restart, the host starts a fresh session and gives it the last 50 events and the open questions.
9. **No spending limit for Sous-chef** (the user's choice). Its spend shows on the dashboard footer.
10. **What it replaces.** In-session `/kitchen run` (ADR 0030 §6) is retired. The `kitchen` skill tells the person to start `kitchen sous-chef` (Sous-chef keeps `kitchen run` alive) or to use `kitchen run` directly. The "lane with no session" stranded rule for in-session lanes goes with it.

## Not chosen

- **An interactive Claude Code session woken by a background `kitchen events --follow`.** Claude Code wakes a session when a background command exits, not per output line. It would never wake, and it dies with the terminal.
- **Sous-chef polling the dashboard.** That costs model calls to learn nothing. Code detects, and the model decides.
- **One Sous-chef per repo.** The person runs one dashboard for all repos and wants one teammate.
- **A daily spending cap.** The user declined it.

## Consequences

- Kitchen gains a long-lived process. `kitchen sous-chef --status` and the dashboard footer show whether it's alive, through a heartbeat file.
- Sous-chef can restart work and nudge builders unattended. Each of those is a visible note, and the risky calls still need the person's words.
- Tests cover the detection rules (quiet, crashed, run-stopped) on fixtures, the refusing verbs without `--person`, and the guard hook. A live proof on a throwaway repo covers the stuck-builder restart and one refine.

## As built (feat/sous-chef)

- **Host.** `src/sous-chef/host.ts`: one per machine (a lock in `~/.kitchen/sous-chef/`), the session fed by wave 1's `LiveInput` with `keepOpen` (no close when idle, no stall close). Its `kitchen` is this build (a shim on its PATH). Heartbeat, what it saw and its spend live in `~/.kitchen/sous-chef/`.
- **Events.** `src/sous-chef/events.ts`: `look` reads each repo, `detect` (pure) compares with the last look. One more kind than listed: `answer`, the person's answer from the dashboard. On the very first look only the standing conditions (quiet, crashed, run-stopped) are news.
- **Questions.** Sous-chef asks with `kitchen note <id> --ask "…"`: the job shows in Needs you with it, and the person is notified. It stays open until the person answers it (a message `to: "sous-chef"` from the dashboard) or Sous-chef writes its next note on the job.
- **Restart** closes the lane without spending a try and ends its session; the next wave starts it again (the verb wakes a run). It refuses a lane that is working or that finished and waits for its finish.
- **Overrule** records the finding and the person's words on the job (`overruled`): QA stops checking it, and the person's words reach build, QA and review as a steer. A job waiting for the person after its review blocked, with nothing it blocked on left, goes on as after a passing review.
- **Hand-back** moves the job to needs-human with the person's words, stopping a working lane.
- **Notifications.** The first is sent by `moveJob` (any Kitchen process) and by an `--ask` note. The 30-minute reminder is sent by whichever long-lived process looks first: Sous-chef's host or the dashboard server. `KITCHEN_NO_NOTIFY=1` turns them off.
- **Guard.** `hooks/guard-sous-chef.py` also limits Edit and Write: Kitchen's folder in the home directory, Kitchen's checkout when it runs from one, and a watched repo's glossary and ADRs (what a refine settles). Never project code.
- **Retired.** The in-session stranded rule (`laneBusy`): a lane open with no session of Kitchen's is stranded. The `kitchen` skill's "Running the queue" and "Refining a ticket" sections; `kitchen refine` stays as the brief writer Sous-chef follows.

## Codex (feat/sous-chef-codex)

`kitchen sous-chef --tool codex` runs Sous-chef on Codex with the same role, events, primer, typed lines, heartbeat and rules. Claude stays the default. The model defaults to Codex's strong tier, and `--model` still works. Every Codex fact below was read in the Codex source (codex-rs).

- **One turn per batch.** Codex has no live input, so each batch of waiting messages becomes one `codex exec --json` turn.
  - The first turn opens a thread. Its `thread.started` gives the id.
  - Each later turn is `codex exec … resume <id> <messages>`. `--sandbox`, `-C` and `--add-dir` must come before `resume`.
  - Anything that arrives during a turn goes into the next one.
  - A failed turn is retried on the same thread with the same messages.
  - A resume that never names its thread starts a fresh thread with the primer.
  - Three failures in five minutes stop Sous-chef, as on Claude.
- **Role.** The role goes in as `developer_instructions`. Codex adds it as a developer message, and a resume keeps it in the thread.
- **Guard.** `hooks/guard-sous-chef.py` runs as a PreToolUse hook.
  - Codex reports shell commands as `Bash` with `{command}`, and edits as `apply_patch` with the patch text. The guard checks each patched path the same way it checks an Edit.
  - A deny is Claude's `hookSpecificOutput` with nothing else: Codex rejects unknown fields, and anything it can't parse lets the tool run.
  - Codex only runs a non-managed hook once it is trusted, and an untrusted hook is skipped without a word. Kitchen passes the hook with `-c` and trusts it for this session only, with a `hooks.state` entry keyed to the `-c` layer. That entry holds Codex's own hash of the hook.
  - The person's `~/.codex` is never touched, and their other hooks keep their own trust. Kitchen never uses `--dangerously-bypass-hook-trust` or the sandbox bypass.
- **Proof the guard runs.** Each fresh thread starts with a check turn: read-only, network off, "reply ready".
  - A SessionStart hook, trusted the same way, writes a canary file.
  - With no canary, Sous-chef refuses to start before any working turn.
  - Every later turn is checked the same way; a turn without the canary stops Sous-chef.
- **Defence in depth.**
  - Codex features that skip the hook or bring other tools are turned off at the root and in every profile:
    - unified exec, whose `write_stdin` types into a running shell with no PreToolUse;
    - code mode and the zsh forks;
    - apps, plugins, the browsers and computer use;
    - subagents.
  - The session's PATH starts with guarded `kitchen`, `git` and `gh` shims. Each asks the guard (`--argv`) before running the real one, so a merge or protected push is refused however the command was typed.
- **Sandbox.** The session runs `workspace-write` with the network on. It can write:
  - its working folder;
  - `~/.kitchen`;
  - each watched repo (a refine's glossary and ADRs; Codex keeps their `.git` read-only);
  - Kitchen's checkout and its git dirs, when it runs from one (fix branches, pushed and opened as PRs as on Claude);
  - temp.
- **Kitchen verbs run in the host.** Codex's sandbox holds every process a command starts (seatbelt: "child processes inherit the policy of their parent"). It may also signal and inspect only its own processes. Run inside it, three things would break:
  - a `kitchen run --wake` would start lanes that couldn't edit a checkout;
  - `kitchen job restart` couldn't end a lane;
  - liveness checks would misread.

  So inside the session, `kitchen` hands its argv to the host through `~/.kitchen/sous-chef/broker/` (`src/sous-chef/broker.ts`). The host checks it with the same guard and runs it outside the sandbox as Sous-chef (`KITCHEN_SOUS_CHEF=1`, so `--person` and the person's stop still hold), and the output goes back the same way.
- **Spend.** Codex reports tokens, not dollars. `turn.completed` carries the thread's running totals, and the heartbeat keeps the new tokens of each turn. The status line and dashboard footer say so.

**Weaker than on Claude.** A command the shell runs by absolute path, such as `/usr/bin/git push origin main`, skips the shims. The hook still refuses it, as it does on Claude. Codex's hook runs with a 30 s timeout. If it fails or times out, the command goes through. On Claude, a broken guard never blocks either.
