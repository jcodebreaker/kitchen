# See the bug fail; read the change back

**Status.** Accepted, 2026-11-29, by the user ("ok go ahead"). Adds two rules to the roles, and a builder's BLOCKED reason reaches the person. Nothing new refuses (ADR 0036).

## Why

Two habits from pstack's verification playbooks that Kitchen's roles don't ask for:

- **A bug is fixed before anyone saw it fail.** Intake checks that a bug *can* be seen (`no-repro`), but nothing asks Build to see it. A builder that never saw the bug can change code that wasn't broken, and QA then checks criteria that may pass on the old code too. pstack's bug-fix playbook: reproduce first; "no confirmed repro means no authored fix."
- **A change passes on its message.** QA can pass "saving renews the loan" on a 200 or a "Saved" toast without looking at what was stored. pstack's proof bar: "verify side effects, not just pixels"; "a save status alone is insufficient proof. Reopen the note from the list."

## Decision

1. **Build sees a bug fail before fixing it** (`roles/builder.md`, for a `bug` ticket).
   - First, make the bug happen on the code as it is: the ticket's steps against the app, or a test that fails.
   - When the repo has tests, the fix comes with a test that fails without it.
   - The final line says how it was seen: `READY: … ; seen failing: <how>`.
   - If it can't be made to happen, the final line is `BLOCKED: couldn't make it happen: <what was tried>`. Never fix a bug you didn't see.
2. **QA reads a change back** (`roles/qa.md`). A criterion about something that changes (creates, saves, renews, deletes) passes only when QA reads the result back through the app afterwards (a GET, the page reloaded) and cites that capture. A success status or message alone is not evidence.
3. **Both are role text only.** Kitchen doesn't parse "seen failing" and doesn't refuse a verdict without a read-back. One exception: a build that ends `BLOCKED: <why>` with no commit goes straight to Needs you with the builder's words ("the builder stopped: couldn't make it happen: …"), no try spent, no retry (ADR 0035: the person decides). "Seen failing" is in the run log and Activity. The bench's two bug tickets show whether this helps.

## Not chosen

- **A `before.txt` Kitchen checks, or a refusal on a missing read-back:** ADR 0036 cut that kind of ceremony. Add it only if a run shows the role text is ignored.
