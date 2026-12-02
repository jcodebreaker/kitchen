# Lanes run their own Kitchen

**Status.** Accepted, 2026-12-02. Generalises ADR 0046's Sous-chef shim to every session Kitchen starts.

## Why

- **A lane ran whichever `kitchen` came first on PATH,** not the Kitchen that started it. QA's `kitchen qa up`, Build's `kitchen job …` and the rest went to that one.
- **A bench run proved the cost.** The bench ran Kitchen from a source checkout; its `--arm one` wrote `build: streams: off` into kitchen.yaml. The person's global `kitchen` (an older build of the same version, 0.1.0) rejected the key (`Unrecognized key: "build"`), so QA never started the app and every ticket ended NOT_RUN, then needs-human.
- **Anyone with two Kitchens hits it:** npx next to a global install, an upgrade during a run, a dev checkout.

## Decision

1. **One shim per build.** `src/agents/own-kitchen.ts` writes `<KITCHEN_HOME>/bin/<build>/kitchen`, which runs `exec <node> [<node flags>] <this build's cli> "$@"`. The CLI is `dist/cli.js` when built and `src/cli.ts` from source. `<build>` is a short hash of the CLI's real path and the version, so two installs of one version are two builds. The folder survives the run (it is not a temp folder) and is rewritten only when its content changes.
2. **Every session gets it first on PATH, once,** with `KITCHEN_BUILD=<build>`. `scrubbedEnv` does it, so lanes (claude and codex), triage and collect all get it; Sous-chef's session env does it too. A Codex lane keeps it because PATH and KITCHEN_BUILD are lane env names (`shell_environment_policy.include_only`), and its sandbox reads anywhere.
3. **`withoutSousChef` no longer touches PATH.** The shim on a Sous-chef session's PATH is this build's, the same one a run it starts gets. Only Sous-chef's markers are stripped.
4. **The check.** Inside a lane (`KITCHEN_JOB` set), a `kitchen` whose build differs from `KITCHEN_BUILD` refuses before doing anything (exit 2) and says which build started the lane. `--version` and `--help` still answer.
5. **`kitchen doctor` says which `kitchen` is on PATH:** this one (ok), or another one, with its path and version. That is said, never a failure: Kitchen's sessions run this one either way.

## Not chosen

- **Calling `node <cli>` by absolute path in every prompt and role.** Roles, skills and the person's own commands say `kitchen`; a shim keeps them all right without rewriting any.
- **A content hash as the build.** Editing a dev checkout during a run would make every lane refuse. The CLI path plus version names the install, which is what went wrong.
- **A temp folder for the shim.** A detached run outlives the shell that started it; the temp folder can be cleaned under it.

## Consequences

- A lane can't drift onto another Kitchen, and if something calls one by its own path, the lane says so instead of failing strangely.
- `<KITCHEN_HOME>/bin/` keeps one tiny folder per build ever run. The old `~/.kitchen/sous-chef/bin` is no longer written.
