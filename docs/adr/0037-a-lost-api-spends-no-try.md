# A lost API spends no try

**Status.** Accepted, 2026-11-29, by the user ("ok go ahead"). Amends ADR 0030 §1 (a tool that fails before any work).

## Why

When `claude -p` can't reach the API, it still writes an assistant line: `"model": "<synthetic>"`, `"is_api_error_message": true`, text `API Error: Can't reach the API server … (ENOTFOUND)`. Its result line has `"is_error": true` and `"terminal_reason": "api_error"`. Kitchen counts every assistant line as work (`workLine`), so ADR 0030 §1's rule (the tool failed before any work: the lane stays open, the run stops) never fires for it. Each lane then goes to `finish`, finds no verdict or commit, and spends a try.

In a bench run on 2026-11-26 the network dropped for a few minutes. Four jobs used all three tries and went to needs-human with "no readable verdict.json" and "nothing was built". None of that was the agent's doing.

Seen on this machine with the API unreachable (`ANTHROPIC_BASE_URL` on a closed port): the synthetic assistant line, then `{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","result":"API Error: Connection refused … (ECONNREFUSED)"}`, exit 1.

## Decision

1. **An API error message is not work.** `workLine` doesn't count an assistant line with `is_api_error_message: true`. A session that only met the API error falls under ADR 0030 §1 as written.
2. **A session the API ended spends no try, whatever it did before.** A result with `terminal_reason: "api_error"`, or for Codex a `turn.failed`, is treated like §1:
   - the lane stays open, and the session is not finished;
   - no try is spent;
   - nothing more starts in this run.
   - The run says so in one line: `kitchen run: <job> <lane>: lost the API (<its words>). Nothing more started; <job> stays in <lane>, the next run starts it again.`
   - Work the session left in its checkout (an uncommitted edit, a capture) is left as it is. The next session starts in the same checkout.
3. **The bench doesn't count such a run.** A run whose output has that line, or §1's "ended before doing anything", is reported as `invalid (API)` and kept out of the counts. See the bench README.

## Not chosen

- **Retrying the session in the same run:** the network is usually down for minutes. The person, or the next scheduled run, starts it again.
- **Matching error words (`ENOTFOUND`, "Connection refused"):** the result line already says `api_error`; words change between versions.
