# Commit as the person

**Status.** Accepted, 2026-11-30, by the user ("ok start fixing everything").

## Why

Kitchen makes a few commits of its own on a person's repo: the catch-up merge of the target into a job branch when a Build starts (`catchUpWithTarget`), the merge of a reviewed job into its target (`trialMerge`, the commit that lands), QA's map updates on the job branch (`landMap`) and the Codex mirror of the verify skill (`kitchen verify`). Each ran with a hard-coded identity, `-c user.name=Kitchen -c user.email=kitchen@localhost`. A reviewer using Kitchen at a company saw "Kitchen <kitchen@localhost>" as an author in the PR timeline: an unknown account on their repo, one their forge can't link to a person, and one some repos refuse (an allowed-authors hook, a CLA bot, a check that emails belong to the company).

Kitchen works for the person who runs it, on their machine, with their git. Its commits are theirs.

## Decision

1. **Kitchen's commits and merges use the identity git resolves in that checkout**: repo config, global or system config, `GIT_AUTHOR_*`/`GIT_COMMITTER_*`. Kitchen adds no `user.name`/`user.email` then. One helper, `commitArgs(dir)` in `src/engine/git.ts`, gives the args for every site.
2. **The test is git's own.** `git -c user.useConfigOnly=true var GIT_AUTHOR_IDENT` and `GIT_COMMITTER_IDENT` both succeed. `useConfigOnly` stops git from guessing `user@hostname.local`: a guessed address is worse than an honest fallback.
3. **When git knows no one, Kitchen falls back to `Kitchen <kitchen@localhost>`**, so a commit never fails for want of an identity (a fresh container, CI, a machine nobody configured).
4. **Kitchen's commits are never signed** (`-c commit.gpgSign=false`, on merges too: `git merge` reads the same setting). A person who signs commits may have a gpg or ssh agent that prompts for a passphrase, and an unattended Kitchen would hang on it. Their identity, no signing prompt. A repo that requires signed commits signs on its own merge (the PR), as it does for any unsigned commit.
5. **Asked every time, not cached.** Kitchen runs for hours (the scheduler, the dashboard); an identity the person sets meanwhile is used at the next commit. Two `git var` calls cost nothing beside a merge.
6. **Kitchen still knows its own commits, by what it recorded, never by the author.** QA's map commits are the SHAs on the job (`mapCommits`, which `builderMapEdits` subtracts); its moves of a job branch are `kitchenMove` (ADR 0040, which already refused author identity because an agent can commit as anyone). Nothing read the author, so nothing else changes. The commit messages still say what Kitchen did ("Merge staging into kitchen/…", "Mirror the verify skill for Codex").

## Not chosen

- **A `kitchen.yaml` identity setting:** a second place to say who the person is, which git already knows.
- **The person as author, Kitchen as committer:** still shows an unknown account on the forge, and still fails a committer-email check.
- **Plain `git var` without `useConfigOnly`:** it succeeds with a guessed `user@host` address that no forge links to anyone.
- **A `Kitchen-Commit:` trailer to mark its commits:** nothing needs it; the recorded SHAs are exact, and a trailer is as forgeable as an author.
- **Keeping the person's signing:** a hidden passphrase prompt is a stuck Kitchen.

## Noted

- A lane can change the repo's `user.email` (`git config` in the shared `.git/config`), and Kitchen's next merge then carries that identity. A Claude lane can already commit as anyone on its own branch, so this adds little; Kitchen still recognises its own commits by SHA.
