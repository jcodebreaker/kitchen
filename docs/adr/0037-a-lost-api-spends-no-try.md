# A lost API spends no try

**Status.** Accepted, 2026-11-29, by the user ("ok go ahead"). Amends ADR 0030 §1 (a tool that fails before any work).

## Why

When `claude -p` can't reach the API, it still writes an assistant line: `"model": "<synthetic>"`, `"is_api_error_message": true`, text `API Error: Can't reach the API server … (ENOTFOUND)`. Its result line has `"is_error": true` and `"terminal_reason": "api_error"`. Kitchen counts every assistant line as work (`workLine`), so ADR 0030 §1's rule (the tool failed before any work: the lane stays open, the run stops) never fires for it. Each lane then goes to `finish`, finds no verdict or commit, and spends a try.

In a bench run on 2026-11-26 the network dropped for a few minutes. Four jobs used all three tries and went to needs-human with "no readable verdict.json" and "nothing was built". None of that was the agent's doing.

Seen on this machine with the API unreachable (`ANTHROPIC_BASE_URL` on a closed port): the synthetic assistant line, then `{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","result":"API Error: Connection refused … (ECONNREFUSED)"}`, exit 1.

## Decision

1. **An API error message the API or the account caused is not work.** `workLine` doesn't count an assistant line with `is_api_error_message: true` whose cause is on §2's list. A session that only met such an error falls under ADR 0030 §1 as written. One whose cause is the job's (a prompt that overflows the context) counts as work, so its session spends a try like any other.
2. **A session the API ended spends no try, whatever it did before**, when the cause is the API's or the account's, never the job's. Anything else (the context overflowed, a bad request, a kind Kitchen doesn't know) takes the normal path and spends a try, so a job that fails the same way every time can't loop.
   - Claude: a result with `terminal_reason: "api_error"`, read from its typed fields (the result's, then the last API error message's). The `api_error` kind decides when there is one: `connection_failed`, `stream_idle_timeout`, `computer_slept`, `no_response`, `network_edge_blocked`, `usage_limit_reached`. Without one, the `error` class `overloaded`, `server_error`, `rate_limit`, `authentication_failed` or `billing_error`, or an HTTP status of 429 or 5xx.
   - Codex: a `turn.failed` whose message starts as one of codex's network, capacity or usage-limit errors does (`stream disconnected before completion`, `Connection failed:`, `Error while reading the server response`, `exceeded retry limit`, `request timed out`, `We're currently experiencing high demand`, `Selected model is at capacity`, `unexpected status 5…`/`429`, `You've hit your usage limit`, `Quota exceeded.`).

   Such a session is treated like §1:
   - the lane stays open, and the session is not finished;
   - no try is spent;
   - nothing more starts in this run.
   - The run says so in one line: `kitchen run: <job> <lane>: lost the API (<its words>). Nothing more started; <job> stays in <lane>, the next run starts it again.`
   - Work the session left in its checkout (an uncommitted edit, a capture) is left as it is. The next session starts in the same checkout. When git won't merge the target over those changes, the restarted Build skips catching up this time and its brief says so; the merge check brings the target in later.
   - Its app is stopped (ADR 0029), as on §1's way out.
3. **The bench doesn't count such a run.** A run whose output has that line is reported as `invalid (API)`, one with §1's "ended before doing anything" as `invalid (tool)`; both are kept out of the counts and the bench exits non-zero. See the bench README.

## Not chosen

- **Retrying the session in the same run:** the network is usually down for minutes. The person, or the next scheduled run, starts it again.
- **Every API error, or every `turn.failed`:** most are the job's (a context that overflows every time); sparing those a try loops the job forever.
- **Matching error words for Claude (`ENOTFOUND`, "Connection refused"):** its lines carry typed fields; words change between versions. Codex is matched on its messages' starts only because exec's JSONL drops the error's code.
