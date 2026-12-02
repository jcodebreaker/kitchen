# Lanes run their own Kitchen

**Status.** Accepted, 2026-12-02. Generalises ADR 0046's Sous-chef shim to every session Kitchen starts.

## Why

- **A lane ran whichever `kitchen` came first on PATH,** not the Kitchen that started it. QA's `kitchen qa up`, Build's `kitchen job …` and the rest went to that one.
- **A bench run proved the cost.** The bench ran Kitchen from a source checkout; its `--arm one` wrote `build: streams: off` into kitchen.yaml. The person's global `kitchen` (an older build of the same version, 0.1.0) rejected the key (`Unrecognized key: "build"`), so QA never started the app and every ticket ended NOT_RUN, then needs-human.
- **Anyone with two Kitchens hits it:** npx next to a global install, an upgrade during a run, a dev checkout.

## Decision

1. **One shim per build.** `src/agents/own-kitchen.ts` writes `<KITCHEN_HOME>/bin/<build>/kitchen`, which runs `exec <node> [<node flags>] <this build's cli> "$@"`. The CLI is `dist/cli.js` when built and `src/cli.ts` from source. `<build>` is a short hash of the CLI's real path and the version, so two installs of one version are two builds. The folder survives the run (it is not a temp folder) and is rewritten only when its content changes. Node is Homebrew's `opt` link when there is one (a `brew upgrade` removes the Cellar path), and a module a node flag loads (`--import tsx`) is made absolute.
2. **It is written when a run, a triage or Sous-chef starts,** never while building a command or an env. When it can't be (KITCHEN_HOME missing or read-only), the run says so in one line and its sessions get the `kitchen` on PATH, as before.
3. **Every session gets it first on PATH, once,** with `KITCHEN_BUILD=<build>` and `KITCHEN_CLI=<the cli's real path>`. `scrubbedEnv` does it, so lanes (claude and codex), triage and collect all get it; Sous-chef's session env does it too. A Codex lane keeps it because PATH and both names are lane env names (`shell_environment_policy.include_only`), and its sandbox reads anywhere.
4. **`withoutSousChef` no longer touches PATH.** The shim on a Sous-chef session's PATH is this build's, the same one a run it starts gets. Only Sous-chef's markers are stripped.
5. **The check.** Inside a lane (`KITCHEN_JOB` set), a `kitchen` whose build differs from `KITCHEN_BUILD` refuses before doing anything (exit 2) and says which Kitchen started the lane. `--version` and `--help` still answer.
   - The same CLI path at another version is an upgrade during the run: it says to stop the run and start it again. The run itself notices Kitchen changing on disk (`staleWatch`, as the dashboard does) and says so once in its log.
   - Kitchen working on its own repo is let through: a CLI inside the git checkout the lane stands in (not in its `node_modules`).
6. **`kitchen doctor` says which `kitchen` is on PATH:** this one (ok), or another one, with its path and version. That is said, never a failure: Kitchen's sessions run this one either way.

## Not chosen

- **Calling `node <cli>` by absolute path in every prompt and role.** Roles, skills and the person's own commands say `kitchen`; a shim keeps them all right without rewriting any.
- **A content hash as the build.** Editing a dev checkout during a run would make every lane refuse. The CLI path plus version names the install, which is what went wrong.
- **A temp folder for the shim.** A detached run outlives the shell that started it; the temp folder can be cleaned under it.

## Consequences

- A lane can't drift onto another Kitchen, and if something calls one by its own path, the lane says so instead of failing strangely.
- `<KITCHEN_HOME>/bin/` keeps one tiny folder per build ever run. The old `~/.kitchen/sous-chef/bin` is no longer written.
