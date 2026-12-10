"""The mirror: boady's trusted copy of the board's files (D49).

Kept per project in ``$BOADY_HOME/mirrors/<project_id>/``, never in a repository,
content-addressed: ``blobs/<sha256>`` holds file contents and ``meta.json`` maps
board paths to hashes. Board paths are never used as host file names, so names
that differ only in case or Unicode normalization, links, or a directory that
became a file cannot collide here; those checks happen only when files are
written into the local ``src/`` (``discard``).

Unsaved = local ``src/`` differs from the mirror. ``boot_out.txt`` (written by
CircuitPython's firmware) is kept in the mirror but never counts as unsaved,
is never saved and never deleted.
"""

from __future__ import annotations

import base64
import difflib
import shutil
import time
from pathlib import Path
from typing import Any

from . import sync
from .util import read_json, write_json

BOOT_OUT = "boot_out.txt"


def ignored(rel: str) -> bool:
    """Paths the save / unsaved logic never looks at."""
    return rel == BOOT_OUT or sync.excluded(rel)


class Mirror:
    def __init__(self, root: Path):
        self.root = root
        self.blobs = root / "blobs"
        self.meta_file = root / "meta.json"

    # ---- storage ---------------------------------------------------------
    def meta(self) -> dict[str, Any]:
        """A missing or unreadable ``meta.json`` is an empty, untrusted mirror: the next
        read of the board rebuilds it (it is only a cache of the board)."""
        try:
            data = read_json(self.meta_file, None)
        except (ValueError, OSError):
            data = None
        if not isinstance(data, dict):
            return {"board_uid": None, "time": None, "complete": False, "files": {}}
        data.setdefault("files", {})
        return data

    def files(self) -> dict[str, str]:
        """Board path -> sha256."""
        return dict(self.meta().get("files") or {})

    def read(self, rel: str) -> bytes | None:
        h = self.files().get(rel)
        if h is None:
            return None
        try:
            return (self.blobs / h).read_bytes()
        except FileNotFoundError:
            return None

    def read_intact(self, rel: str) -> bytes | None:
        """The stored copy of ``rel`` only if it still matches its recorded hash: what is
        written over local files or kept as the board's content (review 2026-12-05 #3)."""
        h = self.files().get(rel)
        if h is None:
            return None
        try:
            data = (self.blobs / h).read_bytes()
        except OSError:
            return None
        return data if sync.sha256(data) == h else None

    def intact(self) -> dict[str, str]:
        """``files()`` without the entries whose stored copy is missing or no longer matches
        its hash: only these may be offered to the board as known (code review #56)."""
        out = {}
        for rel, h in self.files().items():
            try:
                if sync.sha256((self.blobs / h).read_bytes()) == h:
                    out[rel] = h
            except OSError:
                pass
        return out

    def _put(self, data: bytes) -> str:
        h = sync.sha256(data)
        p = self.blobs / h
        if not _holds(p, data):  # a damaged copy under this name is replaced (code review #56)
            self.blobs.mkdir(parents=True, exist_ok=True)
            tmp = p.with_suffix(".tmp")
            tmp.write_bytes(data)
            tmp.replace(p)
        return h

    def _write_meta(self, files: dict[str, str], board_uid: str | None, complete: bool) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        write_json(self.meta_file, {"board_uid": board_uid, "time": time.time(), "complete": complete, "files": dict(sorted(files.items()))}, mode=0o600)
        self._gc(set(files.values()))

    def _gc(self, keep: set[str]) -> None:
        if not self.blobs.is_dir():
            return
        for p in self.blobs.iterdir():
            if p.name not in keep:
                try:
                    p.unlink()
                except OSError:
                    pass

    def clear(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)

    # ---- updates -----------------------------------------------------------
    def replace_all(self, board_files: dict[str, bytes], board_uid: str | None) -> None:
        """The board was read in full (refresh)."""
        files = {}
        for rel, data in board_files.items():
            rel = rel.strip("/")
            if rel and not sync.excluded(rel):
                files[rel] = self._put(data)
        self._write_meta(files, board_uid, True)

    def set_complete(self, complete: bool) -> None:
        """Mark whether the mirror is trusted to equal the board. A save marks it
        untrusted while it runs: a save that fails halfway leaves the board partly
        written, and only a new read can tell what is on it (code review #4)."""
        meta = self.meta()
        self._write_meta(meta.get("files") or {}, meta.get("board_uid"), complete)

    def apply_written(self, written: dict[str, bytes], deleted: list[str], board_uid: str | None) -> None:
        """A save wrote ``written`` and deleted ``deleted`` on the board (already verified)."""
        meta = self.meta()
        files = dict(meta.get("files") or {})
        for rel, data in written.items():
            files[rel] = self._put(data)
        for rel in deleted:
            files.pop(rel, None)
        self._write_meta(files, board_uid or meta.get("board_uid"), bool(meta.get("complete")))

    # ---- comparison ----------------------------------------------------------
    def status(self, src: Path) -> list[dict[str, str]]:
        """Unsaved files: ``local_only`` (green), ``board_only`` (red), ``modified``."""
        board = {k: v for k, v in self.files().items() if not ignored(k)}
        local = {k: v for k, v in sync.manifest(src).items() if not ignored(k)}
        out = []
        for rel in sorted(set(board) | set(local)):
            if rel not in board:
                out.append({"path": rel, "status": "local_only"})
            elif rel not in local:
                out.append({"path": rel, "status": "board_only"})
            elif board[rel] != local[rel]:
                out.append({"path": rel, "status": "modified"})
        return out

    def unsaved(self, src: Path) -> list[str]:
        return [e["path"] for e in self.status(src)]

    def diff(self, src: Path, rel: str, max_chars: int = 200_000) -> str:
        """Unified diff mirror (``a/``, the board) -> local (``b/``)."""
        board = self.read(rel)
        f = sync.safe_src_file(src, rel)
        local = f.read_bytes() if f else None
        if board == local:
            return ""
        try:
            a = board.decode("utf-8") if board is not None else ""
            b = local.decode("utf-8") if local is not None else ""
        except UnicodeDecodeError:
            return f"Binary files board/{rel} and local/{rel} differ\n"
        fa = f"board/{rel}" if board is not None else "/dev/null"
        fb = f"local/{rel}" if local is not None else "/dev/null"
        # a last line without a newline ends here too, with git's marker: a removed and an
        # added line never run together (review 2026-12-06 round 3 #11)
        out = (
            line if line.endswith("\n") else line + "\n\\ No newline at end of file\n"
            for line in difflib.unified_diff(a.splitlines(True), b.splitlines(True), fa, fb)
        )
        return "".join(out)[:max_chars]

    # ---- discard: the mirror overwrites local ---------------------------------
    def discard(self, src: Path, paths: list[str]) -> dict[str, list[str]]:
        """Make ``paths`` in local ``src/`` equal to the mirror: files the board has are
        written, files only local are deleted. All checks of a selective pull apply
        (canonical paths, links, other spellings, directory/file swaps)."""
        paths = [p for p in paths if not ignored(p)]
        files = self.files()
        board_b64 = {}
        # every chosen copy is checked before any local file is touched
        for rel in paths:
            if rel in files:
                data = self.read_intact(rel)
                if data is None:
                    raise ValueError(f"mirror_damaged: the stored copy of {rel!r} is missing or damaged; refresh from the board")
                board_b64[rel] = base64.b64encode(data).decode()
        return sync.apply_paths(src, board_b64, sorted(set(paths)))

    def boot_out(self) -> str | None:
        data = self.read(BOOT_OUT)
        return data.decode("utf-8", errors="replace") if data is not None else None


def _holds(p: Path, data: bytes) -> bool:
    try:
        return p.stat().st_size == len(data) and p.read_bytes() == data
    except OSError:
        return False
