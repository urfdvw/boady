"""Project lifecycle: create (skeleton, type from the connected board), clone (boady projects only), delete."""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
from pathlib import Path
from typing import Any

from . import gitops, prompts
from .config import PROJECT_TYPES, SKELETON_DIR
from .proc import ProcError, run

log = logging.getLogger("boady.projects")

NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
TYPE_LABEL = {"circuitpython": "CircuitPython", "micropython": "MicroPython"}
ENTRY_FILE = {"circuitpython": "code.py", "micropython": "main.py"}


class ProjectError(Exception):
    pass


def validate_name(name: str) -> str:
    name = (name or "").strip()
    if not NAME_RE.match(name):
        raise ProjectError("invalid_name")
    return name


# Files boady reads or writes on its own (no tool call, so no approval): only the
# project's own regular files, never through a symbolic link (review 9).
METADATA_FILES = ("boady.json", "CLAUDE.md")


def own_file(root: Path, name: str) -> Path | None:
    """``root/name`` if it is a regular file of the project itself, else None."""
    f = root / name
    if f.is_symlink() or not f.is_file() or f.resolve().parent != root.resolve():
        return None
    return f


def _writable(root: Path, name: str) -> Path:
    f = root / name
    if f.is_symlink() or (f.exists() and own_file(root, name) is None):
        raise ProjectError(f"unsafe_project_file: {name} is a symbolic link or not a regular file")
    return f


def _read_json(root: Path) -> Any:
    f = own_file(root, "boady.json")
    if f is None:
        return None
    try:
        return json.loads(f.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def read_type(root: Path) -> str | None:
    data = _read_json(root)
    t = data.get("type") if isinstance(data, dict) else None
    return t if t in PROJECT_TYPES else None


def write_type(root: Path, project_type: str) -> None:
    _writable(root, "boady.json").write_text(json.dumps({"type": project_type}, indent=2) + "\n", encoding="utf-8")


def _render(text: str, name: str, project_type: str) -> str:
    return text.replace("{{name}}", name).replace("{{type}}", project_type).replace("{{type_label}}", TYPE_LABEL[project_type])


def _doc_texts(name: str, project_type: str) -> dict[str, str]:
    """The project documents of a new project (not code), by path."""
    out = {"CLAUDE.md": _render(prompts.project_claude_md(project_type), name, project_type)}
    for fname, dest in (("DESIGN.md", "DESIGN.md"), ("README.md", "README.md"), ("CIRCUIT.md", "src/CIRCUIT.md")):
        out[dest] = _render((SKELETON_DIR / fname).read_text(encoding="utf-8"), name, project_type)
    return out


def write_skeleton(root: Path, name: str, project_type: str) -> None:
    (root / "src").mkdir(parents=True, exist_ok=True)
    write_type(root, project_type)
    for dest, text in _doc_texts(name, project_type).items():
        (root / dest).write_text(text, encoding="utf-8")
    entry = ENTRY_FILE[project_type]
    shutil.copyfile(SKELETON_DIR / entry, root / "src" / entry)


async def create(projects_dir: Path, name: str, project_type: str) -> Path:
    name = validate_name(name)
    if project_type not in PROJECT_TYPES:
        raise ProjectError("invalid_type")
    root = projects_dir / name
    if os.path.lexists(root):
        raise ProjectError("name_taken")
    root.mkdir(parents=True)
    try:
        write_skeleton(root, name, project_type)
        await gitops.init(root)
        await gitops.commit(root, "Create boady project")
    except Exception:
        shutil.rmtree(root, ignore_errors=True)
        raise
    return root


async def create_github_remote(root: Path, name: str, private: bool = True) -> str:
    """``gh repo create`` (private by default) and push."""
    if shutil.which("gh") is None:
        raise ProjectError("gh_missing: install the GitHub CLI (gh) and run `gh auth login`")
    vis = "--private" if private else "--public"
    res = await run(["gh", "repo", "create", name, vis, "--source", str(root), "--remote", "origin", "--push"], cwd=root, timeout=600)
    if not res.ok:
        raise ProjectError((res.stderr or res.stdout).strip() or "gh repo create failed")
    return (res.stdout + res.stderr).strip()


def name_from_url(url: str) -> str:
    base = url.rstrip("/").rsplit("/", 1)[-1].rsplit(":", 1)[-1]
    if base.endswith(".git"):
        base = base[:-4]
    base = re.sub(r"[^A-Za-z0-9._-]", "-", base).strip("-.") or "project"
    return base[:64]


def unique_name(projects_dir: Path, base: str, taken: set[str]) -> str:
    name, i = base, 2
    while name in taken or os.path.lexists(projects_dir / name):  # a dangling link is taken too (#69)
        name = f"{base}-{i}"
        i += 1
    return name


async def clone(projects_dir: Path, url: str, taken: set[str], board_runtime: str) -> tuple[Path, str, str]:
    """Clone a boady project (D51): it must have ``boady.json`` whose type is the
    connected board's runtime. Returns (root, name, type). Raises ProjectError if unfit."""
    url = (url or "").strip()
    if not url or url.startswith("-") or any(c in url for c in "\n\r\0 "):
        raise ProjectError("invalid_url")
    # the folder is claimed before the first await: a clone running at the same time
    # picks another one, and a failure removes only this clone's folder (code review #62)
    projects_dir.mkdir(parents=True, exist_ok=True)
    claimed = set(taken)
    while True:
        name = unique_name(projects_dir, name_from_url(url), claimed)
        root = projects_dir / name
        try:
            root.mkdir()
            break
        except FileExistsError:
            claimed.add(name)  # never the same name twice: this loop does not yield (code review #69)
    try:
        await run(["git", "clone", "-q", "--", url, str(root)], check=True, timeout=900)
    except ProcError as e:
        shutil.rmtree(root, ignore_errors=True)
        raise ProjectError(f"clone_failed: {e}") from e
    from .sync import SrcPathError, local_src

    def unfit(msg: str) -> ProjectError:
        shutil.rmtree(root, ignore_errors=True)
        return ProjectError(msg)

    try:
        local_src(root)
    except SrcPathError as e:
        raise unfit(f"repo_unfit: {e}") from e
    links = [n for n in METADATA_FILES if (root / n).is_symlink()]
    if links:
        raise unfit(f"repo_unfit: {links[0]} is a symbolic link; boady reads and writes it without asking, so it must be a regular file")
    project_type = read_type(root)
    if project_type is None:
        raise unfit("not_a_boady_project: the repository has no valid boady.json")
    if project_type != board_runtime:
        raise unfit(f"type_mismatch: the project is {project_type}, the connected board runs {board_runtime}")
    return root, name, project_type


def delete_dir(projects_dir: Path, root: Path) -> None:
    root_r, base = root.resolve(), projects_dir.resolve()
    if base not in root_r.parents:
        raise ProjectError("refusing to delete a directory outside the projects folder")
    shutil.rmtree(root_r, ignore_errors=True)
