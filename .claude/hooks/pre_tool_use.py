#!/usr/bin/env python3
"""
PreToolUse hook — the deterministic guardrail.

Fires BEFORE every matched tool call. It inspects what the agent is about to do
and, if the call crosses a line you never want crossed, blocks it: print the
reason to stderr and exit(2). Claude Code stops the tool and hands the reason
back to the agent, so it adapts instead of doing the thing.

Three guarantees ship here:
  1. The agent can never reach your secrets — not the env file, not the other
     credential files (ssh keys, .pem, .aws, .netrc, credentials.json), and not
     by dumping the process environment. Committed `.env.example` is allowed.
  2. The agent can never run a destructive `rm -rf`.
  3. The agent can never merge or close a PR, close an issue, force-push, or
     commit/push on `main` (CLAUDE.md: nothing merges, closes or force-pushes).

Everything else is allowed (exit 0). The hook FAILS OPEN: any unexpected error
exits 0, so a bug in this script can never brick your session.

MAKE IT YOURS: the `is_*` and `git_violation` functions below are the entire policy. Add your own
(protected paths, prod config, lockfiles, migrations) by hand, or describe the
guarantee you want in plain English and have your agent write it for you.

A note on coverage: the hook is GUARANTEED to run — what it CATCHES is only as
good as the checks below. This blocks the obvious routes, not every conceivable
one. The hook is the enforcement point; you still own the coverage.
"""

import json
import re
import shlex
import subprocess
import sys

# Committed template files that are safe to read. Everything else that looks like
# an env file is treated as real secrets. Change this one line if your repo uses a
# different convention (e.g. add ".env.sample" or ".env.template").
ENV_TEMPLATE_SUFFIXES = (".env.example",)

# Secrets do not only live in `.env` — these are the other usual homes.
SECRET_PATH = re.compile(
    r"\.env\b|\.pem$|\.key$|id_rsa|id_ed25519|\.ssh/|\.aws/credentials|\.netrc|credentials\.json",
    re.IGNORECASE,
)

# ...and they do not only live in FILES. Each of these reads them straight out of
# the process environment, which a file-only guard waves right through.
ENV_DUMP = (
    re.compile(r"\bprintenv\b", re.IGNORECASE),
    re.compile(r"^\s*env\s*(\||>|$)", re.IGNORECASE),            # bare `env`, maybe piped
    re.compile(r"\becho\b.*\$\{?[A-Z_]*(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|API)", re.IGNORECASE),
    re.compile(r"os.environ|process\.env|ENV\[", re.IGNORECASE),
)

BLOCKED_ENV_MESSAGE = (
    "BLOCKED: access to secrets is not allowed.\n"
    "Read a committed .env.example template instead."
)
BLOCKED_RM_MESSAGE = "BLOCKED: refusing to run a recursive-force delete (rm -rf)."
BLOCKED_GIT_MESSAGES = {
    "gh-merge": "BLOCKED: `gh pr merge` is not allowed. A person merges PRs.",
    "gh-close": "BLOCKED: closing a PR or issue is not allowed. Leave it for a person.",
    "force-push": "BLOCKED: force-push is not allowed. Push normally or ask a person.",
    "main": "BLOCKED: no commits or pushes on `main`. Switch to `dev` or a feature branch.",
}

# Splits a shell line into its commands, so `git status && git push -f` is caught.
COMMAND_SEPARATOR = re.compile(r"&&|\|\||;|\||\n")
# git global options that take a value, e.g. `git -C path commit`.
GIT_VALUE_OPTS = ("-C", "-c", "--git-dir", "--work-tree", "--namespace")


def _is_template(path: str) -> bool:
    return path.endswith(ENV_TEMPLATE_SUFFIXES)


def is_secret_access(tool_name: str, tool_input: dict) -> bool:
    """True if the call would reach a credential — by file OR by environment."""
    # File tools: check the path argument.
    if tool_name in ("Read", "Edit", "MultiEdit", "Write", "NotebookEdit"):
        path = tool_input.get("file_path", "").replace("\\", "/")
        return bool(SECRET_PATH.search(path)) and not _is_template(path)

    # Search tools: block reading secrets out via a pattern or a scoped path.
    if tool_name in ("Grep", "Glob"):
        target = f"{tool_input.get('pattern', '')} {tool_input.get('path', '')}".replace("\\", "/")
        return bool(SECRET_PATH.search(target)) and ".env.example" not in target

    # Bash: the command may name a credential file OR dump the environment.
    if tool_name == "Bash":
        command = tool_input.get("command", "").replace("\\", "/")
        if any(p.search(command) for p in ENV_DUMP):
            return True
        return bool(SECRET_PATH.search(command)) and ".env.example" not in command

    return False


def is_dangerous_rm(tool_name: str, tool_input: dict) -> bool:
    """True if a Bash command is a recursive-force delete (rm -rf and variants)."""
    if tool_name != "Bash":
        return False
    command = " ".join(tool_input.get("command", "").lower().split())
    # rm with both recursive and force flags, in any order / spelling.
    return bool(
        re.search(r"\brm\b.*-[a-z]*r[a-z]*f", command)
        or re.search(r"\brm\b.*-[a-z]*f[a-z]*r", command)
        or re.search(r"\brm\b.*--recursive.*--force", command)
        or re.search(r"\brm\b.*--force.*--recursive", command)
    )


def _tokens(part: str) -> list:
    try:
        return shlex.split(part)
    except ValueError:
        return part.split()


def _git_subcommand(tokens: list) -> tuple:
    """(subcommand, args) for a `git ...` token list, skipping global options."""
    i = 1
    while i < len(tokens) and tokens[i].startswith("-"):
        i += 2 if tokens[i] in GIT_VALUE_OPTS else 1
    if i >= len(tokens):
        return "", []
    return tokens[i], tokens[i + 1:]


def _current_branch(cwd: str) -> str:
    try:
        out = subprocess.run(
            ["git", "branch", "--show-current"],
            cwd=cwd or None, capture_output=True, text=True, timeout=5,
        )
        return out.stdout.strip()
    except Exception:
        return ""


def _is_force_flag(arg: str) -> bool:
    return (
        arg in ("--force", "--force-with-lease")
        or arg.startswith("--force-with-lease=")
        or bool(re.fullmatch(r"-[a-zA-Z]*f[a-zA-Z]*", arg))
        or (arg.startswith("+") and len(arg) > 1)  # +refspec force-pushes too
    )


def git_violation(tool_name: str, tool_input: dict, cwd: str) -> str:
    """Key into BLOCKED_GIT_MESSAGES if a Bash command merges, closes, force-pushes or touches main."""
    if tool_name != "Bash":
        return ""
    for part in COMMAND_SEPARATOR.split(tool_input.get("command", "")):
        tokens = _tokens(part)
        if not tokens:
            continue
        name = tokens[0].replace("\\", "/").rsplit("/", 1)[-1].lower().removesuffix(".exe")
        if name == "gh" and len(tokens) >= 3:
            if tokens[1:3] == ["pr", "merge"]:
                return "gh-merge"
            if tokens[1] in ("pr", "issue") and tokens[2] == "close":
                return "gh-close"
        if name != "git":
            continue
        sub, args = _git_subcommand(tokens)
        if sub not in ("commit", "push"):
            continue
        if sub == "push" and any(_is_force_flag(a) for a in args):
            return "force-push"
        if "-C" in tokens[:tokens.index(sub)]:
            repo = tokens[tokens.index("-C") + 1]
            cwd = repo if not cwd or re.match(r"([a-zA-Z]:)?[/\\]", repo) else f"{cwd}/{repo}"
        if sub in ("commit", "push") and _current_branch(cwd) == "main":
            return "main"
    return ""


def main() -> None:
    try:
        data = json.load(sys.stdin)
        tool_name = data.get("tool_name", "")
        tool_input = data.get("tool_input", {})

        if is_secret_access(tool_name, tool_input):
            # exit 2 = block the tool; stderr goes back to the agent as the reason.
            print(BLOCKED_ENV_MESSAGE, file=sys.stderr)
            sys.exit(2)

        if is_dangerous_rm(tool_name, tool_input):
            print(BLOCKED_RM_MESSAGE, file=sys.stderr)
            sys.exit(2)

        violation = git_violation(tool_name, tool_input, data.get("cwd", ""))
        if violation:
            print(BLOCKED_GIT_MESSAGES[violation], file=sys.stderr)
            sys.exit(2)

        sys.exit(0)  # allow

    except Exception:
        # Fail open — never let a hook error stop the agent from working.
        sys.exit(0)


if __name__ == "__main__":
    main()
