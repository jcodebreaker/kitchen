# Talk to running agents, and see every agent live

**Status.** Proposed, 2026-12-01. This is wave 1 of `docs/plans/2026-12-01-sous-chef-streams-live.md`. Mock-up: `docs/mockups/sous-chef-live.html`, steps 3 and 4.

## Why

- **Messages never reach the agent that is working.** The person types to a job on the dashboard, but `messages.jsonl` is only ever read `via: "next-role"`: the next lane's brief quotes it. To the person, asking a builder "what are you doing?" seems broken, because nothing answers until a later lane starts.
- **The dashboard doesn't show the whole path.** It doesn't show who is working right now, how a job moved from intake to build, or what each agent is doing.

## The spike (2026-12-01, claude 2.1.334, haiku)

Kitchen ran `claude -p --input-format stream-json --output-format stream-json --verbose --replay-user-messages`, with the task as the first stdin line. A second user line was sent while a tool call was running. What happened:

- **The agent read the message after its current tool call.** That was about 4 s later, and the replayed `user` line on stdout marks the moment.
- **It answered in one line, then finished its task.** It didn't stop early.
- **There was one `result` for the whole turn.** The message folded into the running turn.
- **The process stayed open after `result` until stdin closed**, then exited 0.

## Decision

1. **Claude lanes take live input.**
   - The scheduler starts Claude lanes with `--input-format stream-json --replay-user-messages`, sends the brief as the first stdin message, and keeps stdin open.
   - **Done** means a `result` line arrived and no message to that lane is unread. Kitchen then closes stdin and treats the session as ended, as today.
   - If a message is unread when `result` arrives, Kitchen sends it, which starts one more turn.
   - Every `result` adds its cost; only the first one counts today (`scheduler.ts:339`). The lane's last words are the final turn's.
   - The kill-after-grace timer starts only once stdin is closed (`session.ts:105`).
2. **The thread file is the contract.**
   - A message to a running agent is a `messages.jsonl` line, written by the existing verb with `to: <lane session id>` and `via: "live"`.
   - The scheduler watches the thread of each job it runs (fs.watch plus a 1 s poll) and writes unread `to:` messages to that lane's stdin.
   - A message becomes `read` when its replay comes back on stdout, with `by` set to the lane.
   - There is no socket and no new server; the dashboard and `kitchen run` stay separate processes.
3. **Fallbacks keep today's path.** Messages fall back to `next-role` (quoted in the next lane's brief) in three cases:
   - a message with no target;
   - a target lane that has already ended;
   - a Codex lane (`codex exec` has no live input).
   
   The dashboard says which delivery applies: "reads this after its current step", or "the next agent reads this".
4. **Steering stays inside the ticket.**
   - A live message is a correction within the ticket's scope. The QA and review briefs quote the person's messages to the job as instructions to respect, so review doesn't block what the person asked for.
   - Something that widens the job becomes a new ticket. Sous-chef files it (ADR 0046); until then, the dashboard composer's hint says so.
5. **The Activity tab becomes the step path.**
   - It has one row per agent session: who it is (intake, builder, QA, review, merge check), its model, its state, and its live line. Clicking a row opens that session's own conversation, read from its activity file as today.
   - The composer in that view sends to that agent. Your messages show inline, marked "saved on the job", with the delivery state.
   - The list row's live line names the agent ("Builder: adding the Reserve button…").
6. **The run's spending cap.** `--max-usd` keeps working per lane. A live turn's cost counts toward it.

## Not chosen

- **A socket or HTTP endpoint in `kitchen run`.** It adds a second server and a discovery problem. The thread file already exists, is locked, and is what the dashboard writes.
- **Live input for Codex now.** `codex exec` has none. The honest fallback is enough until the Claude path is proven.
- **Letting a steer add criteria.** That would break "a job does only its ticket" (ADR 0035, 0043). The user chose new tickets instead.

## Consequences

- Lanes hold an open pipe for their whole life, and the scheduler keeps a writer per running lane.
- A chatty person costs extra turns. That's visible in the job's cost, and there is no other limit (the user's choice).
- Tests cover the done rule (a result with an unread message keeps the lane open), the summed cost, the fallbacks, and the replay that marks a message read.
