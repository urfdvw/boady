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
                 "--ext-diff", "--open-files-in-pager", "--config-env", "--template", "--separate-git-dir",
                 "--chmod")  # --chmod: an executable file is half of running a program (code review #39)
# Their short forms, per subcommand (also inside a cluster such as ``-ix``), and the short
# options of that subcommand that take a value: a cluster ends at the first of them
# (``grep -eOrder`` is the pattern "Order", not -O; code review #16).
GIT_DENY_SHORT = {"rebase": ("x", "sXC"), "grep": ("O", "efABCm")}
# Options whose value is text (a message, pattern or format), never a path: their values
# are not checked as paths (``commit -m "/tmp note"``; code review #16). Only options that
# always take the next argument as their value may be listed: ``--pretty`` alone means
# ``--pretty=medium`` and ``stash list -m`` is a diff flag, so the argument after them is
# read by git as an option of its own (``--output=...``; code review #48).
GIT_TEXT_OPTS = {
    "commit": {"-m", "--message"},
    "tag": {"-m", "--message"},
    "merge": {"-m"},
    "grep": {"-e"},
    **{sub: {"-S", "-G", "--grep", "--author", "--committer"} for sub in ("log", "show", "shortlog", "rev-list")},
    "diff": {"-S", "-G"},
}
# ... and those whose value is text only in the ``--x=value`` form
GIT_TEXT_EQ = {sub: {"--format", "--pretty"} for sub in ("log", "show", "shortlog", "rev-list", "diff")}
GIT_STASH_MESSAGE = {"-m", "--message"}  # for ``stash``, ``stash push`` and ``stash store`` only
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


def _git_part(root: Path, a: str) -> bool:
    """A path into any git directory: the project's ``.git`` (also through a link or under
    another spelling) or a ``.git`` of a repository nested anywhere in the project, whose
    config and hooks git would run (code review #21). Checked as written and as resolved."""
    if not a:
        return False
    if in_git_dir(root, Path(a)):
        return True
    def has(parts) -> bool:
        return any(x.rstrip(". ").lower() == ".git" for x in parts)
    p = Path(os.path.expanduser(a))
    full = p if p.is_absolute() else root / p
    if has(Path(a).parts):
        return True
    try:
        real = full.resolve()
        return is_within(real, root) and has(real.relative_to(root.resolve()).parts)
    except (OSError, ValueError):
        return False


def _repo_marker(a: str) -> bool:
    """A file named HEAD: with it (plus config, objects/, refs/) any folder is a bare git
    repository whose config a git started there runs (code review #45)."""
    name = a.replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]
    return bool(name) and name.rstrip(". ").casefold() == "head"


def _project_config(root: Path, a: str) -> bool:
    """The project's ``boady.json`` (any spelling): its type is fixed at creation (spec
    「项目类型」; code review #49)."""
    if not a:
        return False
    p = Path(os.path.expanduser(a))
    full = p if p.is_absolute() else root / p
    try:
        real = full.resolve()
    except OSError:
        return False
    return real.parent == root.resolve() and real.name.rstrip(". ").casefold() == "boady.json"


# git subcommands that move, delete or overwrite the files they name (code review #53)
GIT_PATH_WRITERS = {"mv", "rm", "checkout", "restore"}


def _mv_onto_config(root: Path, args: list[str]) -> bool:
    """``git mv <src>... <dir>`` creates ``<dir>/<name of src>``: ``git mv -f src/boady.json .``
    replaces the root ``boady.json`` although no argument names it (code review #54)."""
    pos = [a for a in args if not a.startswith("-")]
    if "--" in args:
        pos = [a for a in args[: args.index("--")] if not a.startswith("-")] + args[args.index("--") + 1 :]
    if len(pos) < 2:
        return False
    dest = pos[-1]
    return any(_project_config(root, str(Path(dest) / Path(src).name)) for src in pos[:-1] if Path(src).name)


def _bad_target(root: Path, a: str) -> bool:
    """An argument that leads outside the project or into a git directory (git mv /
    checkout into ``.git/hooks`` would plant a program git runs; code review #2, #21)."""
    return bool(a) and (_leaves(root, a) or _git_part(root, a))


# subcommands that talk to another repository: a local path as the other side would run
# that repository's hooks and settings (code review #21)
# Remote repositories (code review #21, #34, #37). push / fetch / pull name the repository
# in their first positional argument (or --repo); remote add / set-url name a URL. That
# argument must be a configured remote or a network URL: a local path, a file: URL or a
# name that is not a remote (git then takes it as a path) would let git run the hooks
# and config of a repository planted in the project. Other positionals are refspecs.
GIT_REPO_FIRST = {"push", "fetch", "pull"}
# The options of push / fetch / pull (git 2.43 ``git <sub> -h``), to find the repository
# argument as git does. git accepts any unambiguous abbreviation of a long option, which
# would shift the arguments (``--rep=x``, ``--refm main:x <repo>``), so only the exact
# names (and ``--no-<name>``) are accepted, and any other option is refused (code review #50).
# Long options: "v" takes the next argument as its value unless given as ``--x=v``,
# "o" takes a value only as ``--x=v``, "f" takes none.
_FETCH_COMMON = {
    "verbose": "f", "quiet": "f", "progress": "f", "all": "f", "append": "f", "force": "f", "tags": "f",
    "prune": "f", "dry-run": "f", "keep": "f", "unshallow": "f", "update-shallow": "f", "ipv4": "f", "ipv6": "f",
    "show-forced-updates": "f", "set-upstream": "f", "recurse-submodules": "o", "upload-pack": "v", "depth": "v",
    "shallow-since": "v", "shallow-exclude": "v", "deepen": "v", "refmap": "v", "server-option": "v",
    "negotiation-tip": "v",
}
GIT_REMOTE_LONG = {
    "push": {
        "verbose": "f", "quiet": "f", "repo": "v", "all": "f", "branches": "f", "mirror": "f", "delete": "f",
        "tags": "f", "dry-run": "f", "porcelain": "f", "force": "f", "force-with-lease": "o", "force-if-includes": "f",
        "recurse-submodules": "v", "thin": "f", "receive-pack": "v", "exec": "v", "set-upstream": "f",
        "progress": "f", "prune": "f", "verify": "f", "follow-tags": "f", "signed": "o", "atomic": "f",
        "push-option": "v", "ipv4": "f", "ipv6": "f",
    },
    "fetch": {
        **_FETCH_COMMON, "atomic": "f", "multiple": "f", "jobs": "v", "prefetch": "f", "prune-tags": "f",
        "porcelain": "f", "write-fetch-head": "f", "update-head-ok": "f", "refetch": "f", "negotiate-only": "f",
        "filter": "v", "auto-maintenance": "f", "auto-gc": "f", "write-commit-graph": "f", "stdin": "f",
    },
    "pull": {
        **_FETCH_COMMON, "rebase": "o", "stat": "f", "log": "o", "signoff": "o", "squash": "f", "commit": "f",
        "edit": "f", "cleanup": "v", "ff": "f", "ff-only": "f", "verify": "f", "verify-signatures": "f",
        "autostash": "f", "strategy": "v", "strategy-option": "v", "gpg-sign": "o",
        # pull's own --jobs takes its value only attached, but pull hands a bare --jobs to
        # fetch, whose --jobs takes the next argument (code review #52)
        "allow-unrelated-histories": "f", "jobs": "v",
    },
}
# Short options: letters taking the next argument as value (unless attached), letters
# taking a value only attached (the rest of the cluster), and the others.
GIT_REMOTE_SHORT = {
    "push": ("o", "", "vqdnfu46"),
    "fetch": ("jo", "", "vqafmtnpPku46"),
    "pull": ("sXoj", "rS", "vqnaftpk46"),
}
NET_SCHEMES = ("https://", "http://", "ssh://", "git://", "git+ssh://", "ssh+git://")
_SCP = re.compile(r"^(?:[A-Za-z0-9._~-]+@)?[A-Za-z0-9][A-Za-z0-9.-]+:(?!:)")  # host:path (ssh)


def _network_url(a: str) -> bool:
    low = a.lower()
    if low.startswith(NET_SCHEMES):
        return True
    return bool(_SCP.match(a)) and not low.startswith("file:")


def _remotes(root: Path) -> set[str]:
    try:
        text = (root / ".git" / "config").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return set()
    return set(re.findall(r'^\s*\[\s*remote\s+"([^"\n]+)"\s*\]', text, flags=re.M))


def _positionals(args: list[str], value_opts: set[str]) -> tuple[list[str], list[str]]:
    """(positionals, values of --repo) of ``args``; ``--`` ends the options."""
    pos: list[str] = []
    repos: list[str] = []
    skip: str | None = None
    for i, a in enumerate(args):
        if skip is not None:
            if skip == "--repo":
                repos.append(a)
            skip = None
            continue
        if a == "--":
            pos.extend(args[i + 1 :])
            break
        if a.startswith("-"):
            name, eq, value = a.partition("=")
            if name == "--repo" and eq:
                repos.append(value)
            elif a in value_opts:
                skip = a
            continue
        pos.append(a)
    return pos, repos


def _remote_args(sub: str, args: list[str]) -> tuple[list[str], list[str]] | None:
    """(positionals, values of --repo) of push / fetch / pull as git parses them, or None
    for an option that is not one of theirs (an abbreviation included)."""
    long, (short_next, short_attached, short_flags) = GIT_REMOTE_LONG[sub], GIT_REMOTE_SHORT[sub]
    pos: list[str] = []
    repos: list[str] = []
    i = 0
    while i < len(args):
        a = args[i]
        i += 1
        if a == "--":
            pos.extend(args[i:])
            break
        if a.startswith("--"):
            name, eq, value = a[2:].partition("=")
            if name.startswith("no-") and name[3:] in long and not eq:
                continue
            kind = long.get(name)
            if kind is None or (kind == "f" and eq):
                return None
            if kind == "v" and not eq:
                if i >= len(args):
                    return None
                value = args[i]
                i += 1
            if name == "repo":
                repos.append(value)
            continue
        if a.startswith("-") and len(a) > 1:
            for k, ch in enumerate(a[1:], 1):
                if ch in short_next:
                    if k == len(a) - 1:  # the value is the next argument
                        if i >= len(args):
                            return None
                        i += 1
                    break
                if ch in short_attached:
                    break
                if ch not in short_flags:
                    return None
            continue
        pos.append(a)
    return pos, repos


def _local_repo_arg(root: Path, sub: str, argv: list[str]) -> bool:
    """True if the command names a repository that is not a configured remote or a network
    URL, or that git might not parse as boady does."""
    if sub in GIT_REPO_FIRST:
        parsed = _remote_args(sub, argv)
        if parsed is None:
            return True
        pos, repos = parsed
        named = repos + pos[:1]
        remotes = _remotes(root)
        for r in named:
            if _network_url(r):
                continue
            # a remote's name that is also a path in the project: refused all the same
            if r not in remotes or os.path.lexists(root / r):
                return True
        return False
    if sub == "remote" and argv:
        verb, rest = argv[0], argv[1:]
        if verb == "add":
            pos, _ = _positionals(rest, {"-t", "-m"})
            return len(pos) >= 2 and not _network_url(pos[1])
        if verb == "set-url":
            pos, _ = _positionals(rest, set())
            return any(not _network_url(u) for u in pos[1:])
    return False


def _readings(a: str) -> list[str]:
    """Every way git may take ``a`` as a path: as written (after ``--``, or the value of
    the option before it), without its leading dashes, a ``--x=value`` value, and every
    rest of a short-option cluster (``-qF/etc/x`` is ``-q -F /etc/x``; code review #38)."""
    out = [a]
    if a.startswith("--"):
        name, eq, value = a.partition("=")
        out.append(a[2:])
        if eq:
            out.append(value)
    elif a.startswith("-"):
        out.extend(a[i:] for i in range(1, len(a)))
    return out


def _text_opts(argv: list[str]) -> tuple[set[str], set[str]]:
    """(options taking a separate text value, options with an ``=`` text value) of a git command."""
    if argv[0] != "git" or len(argv) < 2:
        return set(), set()
    sub = argv[1]
    if sub == "stash":
        verb = argv[2] if len(argv) > 2 and not argv[2].startswith("-") else None  # options first: push
        text = GIT_STASH_MESSAGE if verb in (None, "push", "store") else set()
        return text, text
    text = GIT_TEXT_OPTS.get(sub, set())
    return text, text | GIT_TEXT_EQ.get(sub, set())


def _args_leave_root(argv: list[str], root: Path) -> bool:
    """Any argument that git could read as a path outside the project or into a ``.git``.
    Only the values of text options (messages, patterns, formats) are not paths."""
    text, text_eq = _text_opts(argv)
    skip = False
    for a in argv[1:]:
        if skip:  # the value of a text option
            skip = False
            continue
        if a in text:
            skip = True
            continue
        if a.startswith("--") and "=" in a and a.partition("=")[0] in text_eq:  # --message=text
            continue
        if a.startswith("-") and not a.startswith("--") and len(a) > 2 and a[:2] in text:  # -m"text"
            continue
        if any(_bad_target(root, r) for r in _readings(a)):
            return True
    return False


# Merge strategies: git runs ``git-merge-<name>``, so a name like ``x/../hook.sh`` runs a
# program from the project (code review #39). Only the built-in strategies are accepted.
GIT_STRATEGIES = {"ort", "recursive", "resolve", "octopus", "ours", "subtree"}
GIT_STRATEGY_SUBS = {"merge", "rebase", "cherry-pick", "revert", "pull"}
# subcommands whose short -s is the strategy, and their short options that take a value
GIT_STRATEGY_SHORT = {"merge": "mFsXS", "rebase": "sXSCx", "pull": "sXSm"}


def _bad_strategy(sub: str, args: list[str]) -> str | None:
    if sub not in GIT_STRATEGY_SUBS:
        return None
    short = GIT_STRATEGY_SHORT.get(sub, "")
    want = False
    for a in args:
        if want:
            if a not in GIT_STRATEGIES:
                return a
            want = False
            continue
        if a == "--":
            break
        if a.startswith("--"):
            name, eq, value = a.partition("=")
            if len(name) >= 5 and "--strategy".startswith(name):
                if eq:
                    if value not in GIT_STRATEGIES:
                        return value
                else:
                    want = True
            continue
        if a.startswith("-") and short:
            for i, ch in enumerate(a[1:], 1):
                if ch == "s":
                    value = a[i + 1 :]
                    if value:
                        if value not in GIT_STRATEGIES:
                            return value
                    else:
                        want = True
                    break
                if ch in short:
                    break
    return "(missing)" if want else None


def _config_read(args: list[str]) -> bool:
    """Only ``git config <read-flag> [name [pattern]]``: git stops reading options at the
    first name, so a read flag after it does nothing (``git config diff.external cmd --get``
    sets the value; code review #20). Only with ``--local`` first: without it git also reads
    the user's global and the system config, which can hold tokens (code review #35)."""
    if len(args) < 2 or args[0] != "--local" or args[1] not in GIT_CONFIG_READ:
        return False
    args = args[1:]
    rest = args[1:]
    if any(a.startswith("-") for a in rest):
        return False
    return len(rest) <= (0 if args[0] in ("--list", "-l") else 2)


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
    deny = GIT_DENY_SHORT.get(sub)
    if deny and a.startswith("-"):
        letter, takes_value = deny
        for ch in a[1:]:
            if ch == letter:
                return f"-{letter}"
            if ch in takes_value:  # the rest of the cluster is this option's value
                break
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
        if tool in ("Edit", "Write") and _git_part(root, str(inp.get("file_path") or "")):
            return "Writing inside .git (of the project or of any repository in it) is not allowed."
        if tool in ("Edit", "Write") and _project_config(root, str(inp.get("file_path") or "")):
            return "boady.json holds the project type, which is fixed when the project is created; it cannot be changed."
        if tool in ("Edit", "Write") and _repo_marker(str(inp.get("file_path") or "")):
            return "A file named HEAD is not allowed: it would make its folder a git repository."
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
    if argv[1] == "config" and not _config_read(argv[2:]):
        return "Changing git config is not allowed (only `git config --local --get/--get-all/--get-regexp/--list ...`, the project's own config)."
    # every argument, values of text options too: a value that git does not take as one
    # would be an option of its own (code review #48); a refused message is harmless
    for a in argv[2:]:
        denied = _denied_option(argv[1], a)
        if denied:
            return f"git option {denied} is not allowed (it writes files or runs programs)."
    strategy = _bad_strategy(argv[1], argv[2:])
    if strategy:
        return f"git merge strategy {strategy!r} is not allowed (only {', '.join(sorted(GIT_STRATEGIES))})."
    if _local_repo_arg(root, argv[1], argv[2:]):
        return "git may only push to, fetch from or add network repositories (https://, ssh://, git://, host:path) or configured remotes, not a path or file: URL on this computer."
    if argv[1] in GIT_PATH_WRITERS and (any(_project_config(root, r) for a in argv[2:] for r in _readings(a))
                                        or (argv[1] == "mv" and _mv_onto_config(root, argv[2:]))):
        return "boady.json holds the project type, which is fixed when the project is created; it cannot be changed."
    if argv[1] == "mv" and any(_repo_marker(r) for a in argv[2:] for r in _readings(a)):
        return "A file named HEAD is not allowed: it would make its folder a git repository."
    if _args_leave_root(argv, root):
        return "outside_project: an argument points outside the project or into .git."
    return None


def classify(tool: str, level: str) -> Decision:
    """Ask only for the agent's save in write-protect; everything else is allowed."""
    if level != "auto" and tool == SAVE_TOOL:
        return "ask"
    return "allow"
