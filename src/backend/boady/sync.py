"""Helpers for the local ``src/`` (the project's copy, written by discard) and the
mirror (D49, the board's copy).

The board side is handled by the frontend through hw requests:

* ``fs.read_all`` ``{known?: {path: sha256}}`` -> ``{"files": {path: base64}, "same": [path...]}``
* ``fs.apply`` ``{"files": {path: base64}, "delete": [path...]}`` -> ``{"written": [...], "deleted": [...]}``
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import unicodedata
from pathlib import Path
from typing import Any

from .config import SHARED_DIR

# Never synced in either direction (OS junk on USB drives + MicroPython ID file).
# One list for backend and frontend: src/shared/sync_exclude.json (D47).
_EXCLUDE = json.loads((SHARED_DIR / "sync_exclude.json").read_text(encoding="utf-8"))
EXCLUDE_NAMES = frozenset(_EXCLUDE["names"])
EXCLUDE_PREFIXES = tuple(_EXCLUDE["prefixes"])
EXCLUDE_ROOT_FILES = frozenset(_EXCLUDE["root_files"])
EXCLUDE_FOLDED = frozenset(n.casefold() for n in _EXCLUDE["folded_names"])
EXCLUDE_FOLDED_FILES = frozenset(n.casefold() for n in _EXCLUDE["folded_file_names"])


def fold_name(part: str) -> str:
    """A name as Windows / macOS may match it: case folded, trailing dots and spaces gone."""
    return part.rstrip(". ").casefold()


def excluded(rel: str) -> bool:
    rel = rel.strip("/")
    if rel in EXCLUDE_ROOT_FILES:
        return True
    parts = rel.split("/")
    if fold_name(parts[-1]) in EXCLUDE_FOLDED_FILES:
        return True
    return any(part in EXCLUDE_NAMES or part.startswith(EXCLUDE_PREFIXES) or fold_name(part) in EXCLUDE_FOLDED for part in parts)


def excluded_dir(rel: str) -> bool:
    """Everything under the folder ``rel`` is excluded (a part of its path is never synced)."""
    parts = rel.strip("/").split("/")
    return any(part in EXCLUDE_NAMES or part.startswith(EXCLUDE_PREFIXES) or fold_name(part) in EXCLUDE_FOLDED for part in parts)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class SrcPathError(ValueError):
    pass


def local_src(root: Path) -> Path:
    """The project's ``src/``, refusing a symlink or anything resolving outside the project.

    A cloned repository may contain a ``src`` symlink to an arbitrary place;
    syncing or installing libraries through it would write or delete there.
    """
    src = root / "src"
    if src.is_symlink():
        raise SrcPathError("src/ is a symbolic link; boady refuses to use it")
    r_root, r_src = root.resolve(), src.resolve()
    if r_root not in r_src.parents:
        raise SrcPathError("src/ resolves outside the project")
    return src


def src_files(src: Path) -> dict[str, Path]:
    """Regular files under ``src`` (symlinks are neither followed nor listed)."""
    out: dict[str, Path] = {}
    if not src.is_dir() or src.is_symlink():
        return out
    base = src.resolve()

    def unreadable(e: OSError) -> None:
        # never a partial list: a folder left out would read as files deleted locally, and
        # a save would delete them on the board (code review #70)
        where = Path(e.filename or src)
        rel = where.relative_to(src).as_posix() if where != src and src in where.parents else "."
        raise ValueError(f"src_unreadable: cannot read {rel!r} in the project's src/: {e.strerror}")

    for dirpath, dirnames, filenames in os.walk(src, followlinks=False, onerror=unreadable):
        d = Path(dirpath)
        # folders never synced are not entered: one that cannot be read (.Trashes) must not
        # stop the scan of the files that are (code review #78)
        dirnames[:] = sorted(n for n in dirnames if not (d / n).is_symlink() and not excluded_dir((d / n).relative_to(src).as_posix()))
        for n in sorted(filenames):
            p = d / n
            if p.is_symlink() or not p.is_file():
                continue
            if base not in p.resolve().parents:
                continue
            rel = p.relative_to(src).as_posix()
            if not excluded(rel):
                out[rel] = p
    return dict(sorted(out.items()))


def snapshot(src: Path) -> dict[str, bytes]:
    """Contents of all local ``src/`` files at one moment (for a save)."""
    return {rel: p.read_bytes() for rel, p in src_files(src).items()}


def manifest(src: Path) -> dict[str, str]:
    return {rel: sha256(p.read_bytes()) for rel, p in src_files(src).items()}


def _safe_target(src: Path, rel: str) -> Path:
    target = (src / rel.lstrip("/")).resolve()
    if src.resolve() not in target.parents:
        raise ValueError(f"unsafe path from device: {rel}")
    return target


def case_insensitive(d: Path) -> bool:
    """Whether the file system holding ``d`` ignores case (macOS and Windows defaults)."""
    name = d.name
    flipped = name.swapcase()
    if flipped == name:
        return False
    try:
        return os.path.samefile(d, d.parent / flipped)
    except OSError:
        return False


def normalization_insensitive(d: Path) -> bool:
    """Whether the file system holding ``d`` treats NFC and NFD spellings of a name as one
    file (macOS APFS / HFS+, even case-sensitive volumes). Probed with a temporary file."""
    import tempfile

    try:
        fd, name = tempfile.mkstemp(prefix=".boady-probe-\u00e9-", dir=d)
    except OSError:
        return False
    os.close(fd)
    try:
        return os.path.exists(unicodedata.normalize("NFD", name))
    finally:
        try:
            os.unlink(name)
        except OSError:
            pass


def name_key(s: str, fold_case: bool = True, fold_unicode: bool = True) -> str:
    """The spelling-independent key of a name: Unicode normalization (NFC ``é`` and NFD
    ``e`` + accent are one name on macOS) and case (review 13)."""
    if fold_unicode:
        s = unicodedata.normalize("NFD", s)
    return s.casefold() if fold_case else s


def case_collisions(paths: list[str], fold_case: bool = True, fold_unicode: bool = True) -> list[tuple[str, str]]:
    """Pairs of paths (or path prefixes) that differ only in case or Unicode normalization."""
    seen: dict[str, str] = {}
    out: list[tuple[str, str]] = []
    for rel in sorted(paths):
        parts = rel.split("/")
        for i in range(1, len(parts) + 1):
            spelled = "/".join(parts[:i])
            key = name_key(spelled, fold_case, fold_unicode)
            other = seen.setdefault(key, spelled)
            if other != spelled and (other, spelled) not in out:
                out.append((other, spelled))
    return out


def _through_link(src: Path, rel: str) -> bool:
    p = src
    for part in [x for x in rel.strip("/").split("/") if x]:
        p = p / part
        if p.is_symlink():
            return True
    return False


def apply_paths(src: Path, board_files: dict[str, str], paths: list[str]) -> dict[str, list[str]]:
    """Make only ``paths`` in the local ``src/`` equal to the board (discard); nothing
    else changes.

    Everything is checked before anything changes: paths, links, other spellings
    of existing entries, and paths of this pull that would be one entry here
    (review 14). Deletions come first, then the emptied directories among them, so
    a directory can become a file (and back) within the selection.
    """
    bad = [p for p in paths if canonical_rel(p) is None]
    if bad:
        raise ValueError(f"not a canonical path: {bad[0]!r}")
    board = {k.strip("/"): v for k, v in board_files.items()}
    gone = {rel for rel in paths if rel not in board}
    # Spellings are checked against what is left once the batch's deletions are done, so a
    # rename that only changes case (local Code.py, board code.py) works (code review #63).
    for p in paths:
        alias = case_alias(src, p)
        if alias and any(f not in gone for f in _entries(src, alias)):
            raise ValueError(f"{p!r} would reach {alias!r} (different spelling); use the exact name")
    fold_case, fold_unicode = case_insensitive(src), normalization_insensitive(src)
    if fold_case or fold_unicode:
        clashes = case_collisions([rel for rel in paths if rel not in gone], fold_case, fold_unicode)
        if clashes:
            a, b = clashes[0]
            raise ValueError(f"case_collision: {a!r} and {b!r} would be one file on this computer, which cannot keep both; rename one on the board")
    for rel in paths:
        _safe_target(src, rel)
        if _through_link(src, rel):
            raise ValueError(f"refusing a path through a symlink: {rel}")
    deletions = [rel for rel in paths if rel not in board]
    writes = [rel for rel in paths if rel in board]
    local = src_files(src)
    for rel in writes:
        target = src / rel
        if target.is_dir():
            # every entry really there, files boady never syncs (.DS_Store) included: a
            # leftover makes the directory impossible to remove, after the deletions have
            # been done (code review #61)
            rest = [f for f in _entries(src, rel) if f not in gone]
            if rest:
                hint = "boady does not sync it; remove it in the project" if rest[0] not in local else "select those files too"
                raise ValueError(f"{rel!r} is a directory in the project's src/ that still holds {rest[0]!r}; {hint} to replace it with the board's file")
        parts = rel.split("/")
        for k in range(1, len(parts)):
            anc = "/".join(parts[:k])
            if (src / anc).is_file() and anc not in gone:
                raise ValueError(f"{anc!r} is a file in the project's src/; select it too to replace it with the board's directory")
    added, modified, deleted = [], [], []
    for rel in deletions:
        target = src / rel
        if target.is_file():
            target.unlink()
            deleted.append(rel)
            _prune_up(src, target.parent)
    for rel in writes:
        target = src / rel
        if target.is_dir():
            _prune_empty_dirs(target)
            target.rmdir()
    for rel in writes:
        target = src / rel
        data = base64.b64decode(board[rel])
        if target.is_file():
            if target.read_bytes() == data:
                continue
            modified.append(rel)
        else:
            added.append(rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    return {"added": added, "modified": modified, "deleted": deleted}


def _entries(src: Path, rel: str) -> list[str]:
    """Every non-directory entry at or below ``src/rel`` (links and unsynced files too)."""
    top = src / rel
    if top.is_symlink() or not top.is_dir():
        return [rel] if os.path.lexists(top) else []
    out = []

    def unreadable(e: OSError) -> None:  # never taken for an empty folder (code review #67)
        raise ValueError(f"cannot read {Path(e.filename or top).relative_to(src).as_posix()!r} in the project's src/: {e.strerror}")

    for dirpath, dirnames, filenames in os.walk(top, followlinks=False, onerror=unreadable):
        d = Path(dirpath)
        names = filenames + [n for n in dirnames if (d / n).is_symlink()]
        out.extend((d / n).relative_to(src).as_posix() for n in names)
    return sorted(out)


def _prune_up(src: Path, d: Path) -> None:
    """Remove ``d`` and its parents while they are empty, never ``src`` itself."""
    while d != src and src in d.parents:
        try:
            d.rmdir()
        except OSError:
            return
        d = d.parent


def _prune_empty_dirs(root: Path) -> None:
    for dirpath, _dirs, _files in os.walk(root, topdown=False, followlinks=False):
        d = Path(dirpath)
        if d == root or d.is_symlink():
            continue
        try:
            d.rmdir()
        except OSError:
            pass


def canonical_rel(rel: object) -> str | None:
    """``rel`` if it is a canonical src-relative path (``lib/x.py``), else None.

    No guessing: ``./x``, ``a//b``, ``a/../b``, leading or trailing ``/``,
    backslashes and empty parts are refused, because one path must mean one
    file both when checking for local edits and when writing or deleting.
    """
    if not isinstance(rel, str) or not rel or "\\" in rel or "\0" in rel:
        return None
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        return None
    return rel


def case_alias(src: Path, rel: str) -> str | None:
    """The on-disk spelling if ``rel`` reaches an existing entry under another
    spelling (``CODE.PY`` -> ``code.py``, NFD ``cafe\u0301.py`` -> NFC ``caf\u00e9.py``),
    else None. Checked on every file system: the safe side."""
    d = src
    parts = rel.split("/")
    for i, part in enumerate(parts):
        try:
            names = os.listdir(d)
        except OSError:
            return None
        if part in names:
            d = d / part
            continue
        same = [n for n in names if name_key(n) == name_key(part)]
        if same:
            return "/".join(parts[:i] + [same[0]])
        return None
    return None


def safe_src_file(src: Path, rel: str) -> Path | None:
    """``src/rel`` if it is a regular file reached without any symlink (file or
    directory) and inside ``src``; otherwise None. ``rel`` comes from the board."""
    parts = [x for x in rel.strip("/").split("/") if x]
    if not parts or any(x in (".", "..") for x in parts):
        return None
    p = src
    for x in parts:
        p = p / x
        if p.is_symlink():
            return None
    if not p.is_file() or src.resolve() not in p.resolve().parents:
        return None
    return p
