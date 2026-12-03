"""Tool permission rules (pure functions, unit-tested). Spec「权限」, D50.

Two levels per project:
- ``auto``: no agent operation on local git or MCP asks;
- ``write_protect`` (default): only the agent's save (``sync_to_device``) asks.

Layers:
1. static options: the only tools are ``BUILTIN_TOOLS`` and the boady MCP tools;
2. ``hard_block`` -> a reason when a PreToolUse hook must refuse outright, the same at
   both levels: anything outside the project (other paths, non-git Bash, shell features,
   git global options / options that write files or run programs, git config writes,
   writing ``.git``);
3. ``classify`` -> "allow" or "ask" (an approval card in the chat).

User-initiated operations never pass through here: they never ask.
"""

from __future__ import annotations

import os
import re
import shlex
from pathlib import Path
from typing import Any, Literal

from .util import in_git_dir, is_within

BUILTIN_TOOLS = ["Read", "Edit", "Write", "Glob", "Grep", "Bash", "TodoWrite"]
MCP_PREFIX = "mcp__boady__"
LEVELS = ("write_protect", "auto")
DEFAULT_LEVEL = "write_protect"
SAVE_TOOL = MCP_PREFIX + "sync_to_device"

# git subcommands the agent may run (all without approval, D50); anything else is refused
GIT_ALLOWED = {
    "status", "diff", "log", "show", "blame", "ls-files", "rev-parse", "shortlog", "grep",
    "reflog", "describe", "cat-file", "ls-tree", "rev-list", "check-ignore",
    "add", "commit", "reset", "restore", "checkout", "switch", "branch", "push", "pull",
    "fetch", "rm", "mv", "tag", "stash", "remote", "revert", "merge", "rebase",
    "cherry-pick", "clean", "config",
}
# Options that write files or run programs: refused for every git subcommand.
GIT_DENY_OPTS = ("--output", "--output-directory", "--upload-pack", "--receive-pack", "--exec",
                 "--ext-diff", "--open-files-in-pager", "--config-env", "--template", "--separate-git-dir")
# Their short forms, per subcommand (also inside a cluster such as ``-ix``).
GIT_DENY_SHORT = {"rebase": "x", "grep": "O"}
GIT_CONFIG_READ = ("--get", "--get-all", "--get-regexp", "--list", "-l")
SHELL_META = (";", "&", "|", "`", "$(", ">", "<", "\n", "\r")
GIT_GLOBAL_OK = "--literal-pathspecs"  # the one git global option the agent may use (D48)

Decision = Literal["allow", "ask"]


def _path_args(tool: str, inp: dict[str, Any]) -> list[str]:
    if tool in ("Read", "Edit", "Write"):
        return [inp.get("file_path") or ""]
    if tool in ("Glob", "Grep"):
        out = [inp.get("path") or ""]
        if tool == "Glob":
            out.append(inp.get("pattern") or "")
        return out
    return []


def _inside(root: Path, p: str | None) -> bool:
    if not p:
        return True
    path = Path(os.path.expanduser(p))
    if not path.is_absolute():
        path = root / path
    return is_within(path, root)


def _glob_leaves(pattern: str) -> bool:
    """Brace alternatives are expanded by the Glob tool, so ``{/etc,src}/*`` would reach
    ``/etc`` although the pattern as a whole looks relative (code review follow-up)."""
    return bool(re.search(r"[{,]\s*[/~]", pattern)) or ".." in re.split(r"[/{},]", pattern)


def parse_command(command: str) -> list[str] | None:
    """``parse_bash``, with a leading ``git --literal-pathspecs`` reduced to ``git``."""
    argv = parse_bash(command)
    if argv and len(argv) > 2 and argv[0] == "git" and argv[1] == GIT_GLOBAL_OK:
        return ["git", *argv[2:]]
    return argv


def parse_bash(command: str) -> list[str] | None:
    """Split a single command; None if it uses shell features."""
    if any(m in command for m in SHELL_META) or _expands(command):
        return None
    try:
        argv = shlex.split(command)
    except ValueError:
        return None
    return argv or None


_BRACE = re.compile(r"\{[^{}]*(,|\.\.)[^{}]*\}")


def _expands(command: str) -> bool:
    """Whether the shell would expand something the checks cannot see (review 18):
    ``$`` and backticks outside single quotes, and outside any quotes also wildcards
    and brace expansion. Quoting makes them literal: ``'src/*.py'`` is fine."""
    quote = None
    plain = []
    for ch in command:
        if quote == "'":
            if ch == "'":
                quote = None
            continue
        if quote == '"':
            if ch == '"':
                quote = None
            elif ch in "$`":
                return True
            continue
        if ch in "'\"":
            quote = ch
            plain.append(" ")
            continue
        if ch in "$`*?[":
            return True
        plain.append(ch)
    return bool(_BRACE.search("".join(plain)))


def _leaves(root: Path, a: str) -> bool:
    if a.lower().startswith("file:"):  # a local repository URL is a path (code review #3)
        path = re.sub(r"^file:(//[^/]*)?", "", a, flags=re.I)
        return not path.startswith("/") or not _inside(root, path)
    if a.startswith("/") or a.startswith("~") or ".." in Path(a).parts:
        return not _inside(root, a)
    # a relative name that exists counts by where it really leads (a link to outside)
    return bool(a) and os.path.lexists(root / a) and not is_within(root / a, root)


def _bad_target(root: Path, a: str) -> bool:
    """An argument that leads outside the project or into its ``.git`` (git mv / checkout
    into ``.git/hooks`` would plant a program git runs; code review #2)."""
    return bool(a) and (_leaves(root, a) or in_git_dir(root, Path(a)))


def _args_leave_root(argv: list[str], root: Path) -> bool:
    for a in argv[1:]:
        if a.startswith("--"):
            if "=" in a and _bad_target(root, a.split("=", 1)[1]):  # --x=/elsewhere
                return True
            continue
        if a.startswith("-") and len(a) > 2 and _bad_target(root, a[2:]):  # -O/elsewhere
            return True
        if not a.startswith("-") and _bad_target(root, a):
            return True
    return False


def _denied_option(sub: str, a: str) -> str | None:
    """The forbidden option ``a`` stands for, if any. git accepts any unambiguous
    abbreviation of a long option (``--upload-pa``) and the short forms (``-x``)."""
    if a.startswith("--"):
        name = a.split("=", 1)[0]
        if len(name) > 2:
            for opt in GIT_DENY_OPTS:
                if opt.startswith(name):
                    return opt
        return None
    letter = GIT_DENY_SHORT.get(sub)
    if letter and a.startswith("-") and letter in a[1:]:
        return f"-{letter}"
    return None


def hard_block(tool: str, inp: dict[str, Any], root: Path) -> str | None:
    """Reason to refuse outright (PreToolUse), or None. The same at both levels."""
    if tool.startswith(MCP_PREFIX) or tool == "TodoWrite":
        return None
    if tool in ("Read", "Edit", "Write", "Glob", "Grep"):
        for p in _path_args(tool, inp):
            if p and not _inside(root, p):
                return f"outside_project: {p} is outside the project; boady only works inside it."
        if tool == "Glob" and _glob_leaves(str(inp.get("pattern") or "")):
            return "outside_project: the pattern can reach outside the project (absolute or .. alternatives)."
        if tool in ("Edit", "Write") and in_git_dir(root, Path(inp.get("file_path") or "")):
            return "Writing inside .git is not allowed."
        return None
    if tool != "Bash":
        return f"{tool} is not available in boady."
    argv = parse_command(str(inp.get("command", "")))
    if argv is None:
        return "Bash only runs single git commands (no pipes, redirects, chaining, substitution or wildcards)."
    if argv[0] != "git":
        return f"Bash runs git only; '{argv[0]}' is not available. Libraries: use install_library / list_libraries."
    if len(argv) < 2 or argv[1].startswith("-"):
        return "git global options (-C, -c, ...) are not allowed; run git subcommands in the project root."
    if argv[1] not in GIT_ALLOWED:
        return f"git {argv[1]} is not available in boady."
    if argv[1] == "config" and not any(a in GIT_CONFIG_READ for a in argv[2:]):
        return "Changing git config is not allowed."
    for a in argv[2:]:
        denied = _denied_option(argv[1], a)
        if denied:
            return f"git option {denied} is not allowed (it writes files or runs programs)."
    if _args_leave_root(argv, root):
        return "outside_project: an argument points outside the project or into .git."
    return None


def classify(tool: str, level: str) -> Decision:
    """Ask only for the agent's save in write-protect; everything else is allowed."""
    if level != "auto" and tool == SAVE_TOOL:
        return "ask"
    return "allow"
