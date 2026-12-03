"""Mirror file access for the Files tab (path-safe, project root only)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .util import in_git_dir

MAX_TEXT_BYTES = 2 * 1024 * 1024
SKIP_DIRS = {".git"}


class PathError(ValueError):
    pass


def resolve(root: Path, rel: str) -> Path:
    rel = rel.replace("\\", "/").lstrip("/")
    target = (root / rel).resolve()
    root_r = root.resolve()
    if target != root_r and root_r not in target.parents:
        raise PathError(f"path outside project: {rel}")
    if any(part in SKIP_DIRS for part in target.relative_to(root_r).parts) or in_git_dir(root_r, root_r / rel):
        raise PathError(f"path not allowed: {rel}")
    return target


def entry(root: Path, rel: str) -> Path:
    """The entry ``rel`` itself (a symlink is not followed), for deleting it.

    The parent directory must resolve inside ``root`` (and outside ``.git``);
    the last component is checked by name only.
    """
    rel = rel.replace("\\", "/").strip("/")
    parent, _, name = rel.rpartition("/")
    if name in ("", ".", ".."):
        raise PathError(f"not an entry: {rel}")
    d = resolve(root, parent) if parent else root.resolve()
    if name == ".git" or in_git_dir(root.resolve(), d / name):
        raise PathError(f"not an entry: {rel}")
    return d / name


def tree(root: Path) -> list[dict[str, Any]]:
    """Flat, sorted list of entries: {path, dir, size}. Directories first per level."""
    out: list[dict[str, Any]] = []

    def walk(d: Path, prefix: str) -> None:
        try:
            items = sorted(d.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
        except OSError:
            return
        for p in items:
            if p.name in SKIP_DIRS or p.is_symlink():
                continue
            rel = f"{prefix}{p.name}"
            if p.is_dir():
                out.append({"path": rel, "dir": True})
                walk(p, rel + "/")
            else:
                out.append({"path": rel, "dir": False, "size": p.stat().st_size})

    walk(root, "")
    return out


def read(root: Path, rel: str) -> dict[str, Any]:
    p = resolve(root, rel)
    if not p.is_file():
        raise PathError(f"not a file: {rel}")
    data = p.read_bytes()
    if len(data) > MAX_TEXT_BYTES:
        return {"path": rel, "binary": True, "size": len(data)}
    try:
        return {"path": rel, "text": data.decode("utf-8"), "binary": False}
    except UnicodeDecodeError:
        return {"path": rel, "binary": True, "size": len(data)}


def write(root: Path, rel: str, text: str) -> None:
    p = resolve(root, rel)
    if p == root.resolve() or p.is_dir():
        raise PathError(f"not a file path: {rel}")
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def create(root: Path, rel: str, is_dir: bool = False) -> None:
    """A new empty file (or directory); refuses an existing entry."""
    p = resolve(root, rel)
    if p == root.resolve() or p.exists() or p.is_symlink():
        raise PathError(f"exists: {rel}")
    if is_dir:
        p.mkdir(parents=True)
    else:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"")


def delete(root: Path, rel: str) -> None:
    """Delete a file, a link (not its target) or a directory with its contents."""
    import shutil

    e = entry(root, rel)
    if e.is_symlink() or e.is_file():
        e.unlink()
    elif e.is_dir():
        shutil.rmtree(e)
    else:
        raise PathError(f"not found: {rel}")


def rename(root: Path, old: str, new: str) -> None:
    src = entry(root, old)
    if not (src.is_symlink() or src.exists()):
        raise PathError(f"not found: {old}")
    dst = resolve(root, new)
    if dst.exists() or dst.is_symlink():
        raise PathError(f"exists: {new}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    src.rename(dst)
