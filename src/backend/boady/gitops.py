"""Git operations on the local git (the project repository). All are triggered
manually: a user action or an agent tool call; nothing here runs automatically.
The UI has only pull and add-all + commit + push, plus publish (D49)."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Awaitable, Callable

from .proc import ProcError, run


# Every path boady passes to git is a literal file name, never a pathspec: without this
# ":code.py" restores code.py and ":!x" everything but x (review 15).
GIT = ["git", "--literal-pathspecs"]

FALLBACK_IDENTITY = ["-c", "user.name=boady", "-c", "user.email=boady@localhost"]


async def _identity_args(repo: Path) -> list[str]:
    """Use the user's git identity; fall back to a local one if none is set."""
    name = await run([*GIT, "config", "user.name"], cwd=repo)
    email = await run([*GIT, "config", "user.email"], cwd=repo)
    if name.ok and name.stdout.strip() and email.ok and email.stdout.strip():
        return []
    return FALLBACK_IDENTITY


async def git(repo: Path, *args: str, check: bool = True) -> str:
    res = await run([*GIT, *args], cwd=repo, check=check)
    return res.stdout


async def init(repo: Path) -> None:
    await run([*GIT, "init", "-q", "-b", "main"], cwd=repo, check=True)


async def has_commits(repo: Path) -> bool:
    res = await run([*GIT, "rev-parse", "--verify", "-q", "HEAD"], cwd=repo)
    return res.ok


async def status(repo: Path) -> list[dict[str, str]]:
    """Changed files: [{path, status}] with status in added/modified/deleted/renamed."""
    out = await git(repo, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--renames")
    entries: list[dict[str, str]] = []
    parts = out.split("\0")
    i = 0
    while i < len(parts):
        item = parts[i]
        i += 1
        if len(item) < 4:
            continue
        xy, path = item[:2], item[3:]
        orig = None
        if "R" in xy:
            orig = parts[i] if i < len(parts) else None  # -z: rename source follows
            i += 1
            st = "renamed"
        elif xy == "??" or "A" in xy:
            st = "added"
        elif "D" in xy:
            st = "deleted"
        else:
            st = "modified"
        if orig:
            entries.append({"path": path, "status": st, "from": orig})
            continue
        entries.append({"path": path, "status": st})
    entries.sort(key=lambda e: e["path"])
    return entries


async def diff(repo: Path, path: str | None = None) -> str:
    """Unified diff of the working tree against HEAD, including untracked files."""
    files = await status(repo)
    if path is not None:
        files = [f for f in files if f["path"] == path]
    chunks: list[str] = []
    head = await has_commits(repo)
    for f in files:
        if f["status"] == "added":
            tracked = (await run([*GIT, "ls-files", "--error-unmatch", "--", f["path"]], cwd=repo)).ok
            if not tracked or not head:
                res = await run([*GIT, "diff", "--no-index", "--", "/dev/null", f["path"]], cwd=repo)
                chunks.append(res.stdout)
                continue
        if head:
            # a rename compares the file with its old path: the lines it lost show too
            # (review 2026-12-06 #2); -M and --renames whatever diff.renames says in the user's config
            paths = [f["from"], f["path"]] if f.get("from") else [f["path"]]
            chunks.append(await git(repo, "diff", "-M", "HEAD", "--", *paths))
    return "".join(chunks)


async def log(repo: Path, limit: int = 50) -> list[dict[str, Any]]:
    if not await has_commits(repo):
        return []
    out = await git(repo, "log", f"-n{limit}", "--format=%H%x1f%an%x1f%at%x1f%s%x1e")
    commits = []
    for rec in out.split("\x1e"):
        rec = rec.strip()
        if not rec:
            continue
        h, author, ts, subject = rec.split("\x1f", 3)
        commits.append({"hash": h, "author": author, "time": int(ts), "subject": subject})
    return commits


async def commit(repo: Path, message: str, add: bool = True) -> str:
    if not message.strip():
        raise ValueError("commit message is empty")
    if add:
        await git(repo, "add", "-A")
    ident = await _identity_args(repo)
    await run([*GIT, *ident, "commit", "-q", "-m", message], cwd=repo, check=True)
    return (await git(repo, "rev-parse", "HEAD")).strip()


async def remotes(repo: Path) -> list[str]:
    return [r for r in (await git(repo, "remote")).split() if r]


async def push(repo: Path) -> str:
    if not await remotes(repo):
        raise ProcError(["git"], _fake("no remote configured; create one with GitHub first"))
    branch = (await git(repo, "rev-parse", "--abbrev-ref", "HEAD")).strip()
    res = await run([*GIT, "push", "-u", "origin", branch], cwd=repo, check=True, timeout=600)
    return (res.stderr + res.stdout).strip()


async def pull(repo: Path) -> str:
    """``git pull --ff-only --autostash`` from the tracked upstream (the main branch).

    Uncommitted changes that conflict with the pulled commits: git still exits 0 (the
    commits are taken, the stash stays in ``git stash list``) and leaves conflicted files
    with markers. That is reported as ``pull_conflict`` with the files (review 2026-12-07
    round 3 #5). Errors start with their code, for the page to translate (they were
    prefixed with ``git:`` before and never translated)."""
    if not await remotes(repo):
        raise ValueError("no_remote")
    res = await run([*GIT, "pull", "--ff-only", "--autostash"], cwd=repo, timeout=600)
    out = (res.stdout + res.stderr).strip()
    conflicted = [f for f in (await git(repo, "diff", "--name-only", "--diff-filter=U", "-z")).split("\0") if f]
    if conflicted:
        raise ValueError("pull_conflict: " + ", ".join(conflicted))
    if not res.ok:
        low = out.lower()
        if "not possible to fast-forward" in low or "diverg" in low or "non-fast-forward" in low:
            raise ValueError("pull_not_ff")
        raise ProcError(["git"], _fake(out or f"git pull failed ({res.code})"))
    return out


DIFF_LIMIT = 8000

Generate = Callable[[str, str], Awaitable[str]]


async def commit_push(repo: Path, message: str, generate: Generate | None = None) -> dict[str, Any]:
    """add -A, commit (message typed, or generated from the staged diff when empty),
    and push when there is a remote. Without changes it only pushes (or refuses)."""
    await git(repo, "add", "-A")
    has_remote = bool(await remotes(repo))
    staged = not (await run([*GIT, "diff", "--cached", "--quiet"], cwd=repo)).ok or not await has_commits(repo)
    out: dict[str, Any] = {"hash": None, "message": None, "pushed": False}
    if staged:
        msg = message.strip()
        if not msg:
            if generate is None:
                raise ValueError("commit message is empty")
            # the commit is exactly what the message was written for: files changed while it
            # is generated stay uncommitted, and a changed index refuses (code review #57)
            tree = (await git(repo, "write-tree")).strip()
            stat = await git(repo, "diff", "--cached", "--stat")
            diff = (await git(repo, "diff", "--cached"))[:DIFF_LIMIT]
            generated = (await generate(stat, diff)).strip().splitlines()
            msg = (generated[0].strip() if generated else "") or "Update project"
            if (await git(repo, "write-tree")).strip() != tree:
                raise ValueError("index_changed: the staged files changed while the message was written; try again")
        out["hash"] = await commit(repo, msg, add=False)
        out["message"] = msg
    elif not has_remote:
        raise ValueError("nothing_to_commit")
    if has_remote:
        out["output"] = await push(repo)
        out["pushed"] = True
    return out


def _fake(msg: str):
    from .proc import ProcResult

    return ProcResult(1, "", msg)
