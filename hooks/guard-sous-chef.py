#!/usr/bin/env python3
"""Kitchen guard for Sous-chef's session (ADR 0046 §4): merging is never Sous-chef's.

PreToolUse on Bash: refuses `kitchen merge` and `kitchen promote` (also through npx devkitchen or node .../cli.js),
the orchestrator's own verbs (`kitchen job start|finish|next`: only `kitchen run` drives lanes), `gh pr merge`, a merge
through the GitHub API (`gh api …/merge` or `…/merges`), and any
`git push` that would update or delete main, master, a staging branch (`staging`, and each repo's kitchen.yaml
`staging.branch` / `staging.base`, from KITCHEN_SOUS_CHEF_REPOS) or every branch at once (--all, --mirror).
PreToolUse on Edit, Write, MultiEdit, NotebookEdit: a file only under KITCHEN_SOUS_CHEF_WRITABLE (Kitchen's own folder
in the home directory, and Kitchen's source checkout when it runs from one), or a watched repo's GLOSSARY*.md or
docs/adr/ (what a refine settles). Never a project's code.

Kitchen's `kitchen sous-chef` host sets this hook through --settings; it isn't installed into repos. Its own errors
never block a tool call. Python 3 standard library only.
"""
import importlib.util
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def _push_guard():
    spec = importlib.util.spec_from_file_location("guard_protected_push", os.path.join(HERE, "guard-protected-push.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def staging_names(repos):
    """staging, plus each repo's kitchen.yaml staging.branch and staging.base (a plain scan, no YAML library)."""
    names = {"main", "master", "staging"}
    for repo in repos:
        try:
            with open(os.path.join(repo, "kitchen.yaml")) as fh:
                text = fh.read()
        except OSError:
            continue
        for key in ("branch", "base"):
            m = re.search(r"^staging:[ \t]*\{[^}]*\b%s:[ \t]*[\"']?([A-Za-z0-9._/-]+)" % key, text, re.M) or re.search(
                r"^staging:[ \t]*\n(?:[ \t]+.*\n)*?[ \t]+%s:[ \t]*[\"']?([A-Za-z0-9._/-]+)" % key, text, re.M)
            if m:
                names.add(m.group(1))
    return names


# Kitchen's flags that take a value (src/cli.ts and the inbox's): their values are never verbs.
VALUED = {
    "repo", "to", "into", "port", "tool", "max-usd", "name", "script", "header", "data", "url", "from-schedule", "as",
    "key", "note", "finding", "person", "model", "title", "text", "item", "kind", "prio", "why", "risk", "line", "step",
    "evidence", "sha", "cap", "of", "reason", "question", "source", "link", "by", "label", "emoji", "channel-name",
    "every",
}


def words(rest):
    """The verbs and the flags of a kitchen command line: a value flag's value (`--repo /r`) is neither."""
    verbs, flags, i = [], [], 0
    while i < len(rest):
        t = rest[i]
        if t.startswith("--") and "=" not in t and t[2:] in VALUED:
            flags.append(t)
            i += 2
            continue
        if t.startswith("-"):
            flags.append(t.split("=", 1)[0])
        else:
            verbs.append(t)
        i += 1
    return verbs, flags


def is_kitchen(tokens):
    """The (verbs, flags) a `kitchen …` command line runs (kitchen, npx devkitchen, node <…/cli.js|ts>), or None."""
    while tokens and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", tokens[0]):
        tokens = tokens[1:]
    if tokens and tokens[0] in ("sudo", "command", "env", "exec"):
        tokens = tokens[1:]
    if not tokens:
        return None
    cmd = os.path.basename(tokens[0])
    rest = tokens[1:]
    if cmd == "npx":
        i = next((k for k, t in enumerate(rest) if not t.startswith("-")), None)
        if i is None or rest[i] not in ("devkitchen", "kitchen"):
            return None
        rest = rest[i + 1:]
    elif cmd in ("node", "tsx"):
        i = next((k for k, t in enumerate(rest) if not t.startswith("-")), None)
        if i is None or not re.search(r"(^|/)cli\.(js|ts)$", rest[i]):
            return None
        rest = rest[i + 1:]
    elif cmd != "kitchen":
        return None
    return words(rest)


def check_bash(command, cwd, protected, branch_of, guard):
    for tokens in guard.segments(command):
        verbs, flags = is_kitchen(list(tokens)) or ([], [])
        if verbs[:1] == ["run"] and not {"--wake", "--stop", "--print"} & set(flags):
            return ("Blocked by Kitchen: from Sous-chef's session a run starts only with `kitchen run --wake`, which "
                    "never starts one the person stopped.")
        if verbs[:1] in (["merge"], ["promote"]):
            return ("Blocked by Kitchen: Sous-chef never merges. `kitchen %s` is the person's: tell them the job is ready "
                    "and let them do it." % verbs[0])
        if verbs[:1] == ["job"] and verbs[1:2] and verbs[1] in ("start", "finish", "next"):
            return ("Blocked by Kitchen: `kitchen job %s` is the orchestrator's. Only `kitchen run` opens and finishes lanes: "
                    "use kitchen job restart, or kitchen run --wake." % verbs[1])
        # Leading VAR=value assignments only: a `-f query=…` argument stays.
        toks = list(tokens)
        while toks and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", toks[0]):
            toks = toks[1:]
        if len(toks) >= 3 and os.path.basename(toks[0]) == "gh" and toks[1] == "pr" and toks[2] == "merge":
            return "Blocked by Kitchen: Sous-chef never merges a pull request (`gh pr merge`): the person does, on GitHub."
        if len(toks) >= 2 and os.path.basename(toks[0]) == "gh" and toks[1] == "api" and any(
                re.search(r"/merges?(\b|$)", t) or "mergePullRequest" in t for t in toks[2:]):
            return "Blocked by Kitchen: Sous-chef never merges, through the GitHub API either: the person does."
    if not re.search(r"\bpush\b", command):
        return None
    for git_dir, flags, positional in guard.pushes(command, cwd):
        deleting = any(f in ("-d", "--delete") for f in flags)
        hit = None
        if "--all" in flags or "--mirror" in flags or "--branches" in flags:
            hit = "every branch"
        elif len(positional) <= 1:
            if not deleting and "--tags" not in flags:
                cur = branch_of(git_dir)
                if cur in protected:
                    hit = cur
        else:
            for spec in positional[1:]:
                dst = spec.split(":", 1)[1] if ":" in spec else spec
                if dst.lstrip("+") == "HEAD":
                    dst = branch_of(git_dir) or dst
                name = guard.branch_name(dst)
                if name in protected:
                    hit = name
                    break
        if hit:
            return ("Blocked by Kitchen: Sous-chef never pushes to %s. Staging and main change only through Kitchen's merge "
                    "or the person (protected here: %s). Push a branch of your own (sous-chef/<slug>) and open a PR instead."
                    % (hit, ", ".join(sorted(protected))))
    return None


def check_write(path, writable, repos):
    if not path:
        return None
    p = os.path.realpath(os.path.expanduser(path))
    for root in writable:
        r = os.path.realpath(os.path.expanduser(root))
        if p == r or p.startswith(r + os.sep):
            return None
    for repo in repos:
        r = os.path.realpath(repo)
        rel = os.path.relpath(p, r)
        if rel.startswith(".."):
            continue
        if re.match(r"^GLOSSARY[\w.-]*\.md$", rel) or rel.startswith("docs" + os.sep + "adr" + os.sep):
            return None
    return ("Blocked by Kitchen: Sous-chef doesn't edit project code or job files (%s). Act through Kitchen's verbs "
            "(a message to the builder, a new ticket), or write a bug report under ~/.kitchen/bugs/." % path)


def main():
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        tool = payload.get("tool_name")
        ti = payload.get("tool_input") or {}
        repos = [r for r in os.environ.get("KITCHEN_SOUS_CHEF_REPOS", "").split(os.pathsep) if r]
        reason = None
        if tool == "Bash" and isinstance(ti.get("command"), str):
            guard = _push_guard()
            cwd = payload.get("cwd") or os.getcwd()
            reason = check_bash(ti["command"], cwd, staging_names(repos), guard.current_branch, guard)
        elif tool in ("Edit", "Write", "MultiEdit", "NotebookEdit"):
            writable = [w for w in os.environ.get("KITCHEN_SOUS_CHEF_WRITABLE", "").split(os.pathsep) if w]
            reason = check_write(ti.get("file_path") or ti.get("notebook_path"), writable, repos)
        if reason:
            print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse",
                                                     "permissionDecision": "deny",
                                                     "permissionDecisionReason": reason}}))
    except Exception:
        pass  # a broken guard must never block unrelated work


if __name__ == "__main__":
    main()
