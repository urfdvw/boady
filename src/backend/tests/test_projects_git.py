import asyncio
import json
import subprocess

import pytest

from boady import gitops, projects
from boady.project_table import ProjectTable


async def test_create_skeleton(tmp_path):
    root = await projects.create(tmp_path, "blinky", "circuitpython")
    for f in ["boady.json", "CLAUDE.md", "DESIGN.md", "README.md", "src/CIRCUIT.md", "src/code.py"]:
        assert (root / f).is_file(), f
    assert json.loads((root / "boady.json").read_text()) == {"type": "circuitpython"}
    assert "blinky" in (root / "CLAUDE.md").read_text()
    assert not (root / ".gitignore").exists()
    assert await gitops.status(root) == []
    assert len(await gitops.log(root)) == 1


async def test_create_micropython_and_errors(tmp_path):
    root = await projects.create(tmp_path, "mp", "micropython")
    assert (root / "src" / "main.py").is_file()
    with pytest.raises(projects.ProjectError, match="name_taken"):
        await projects.create(tmp_path, "mp", "micropython")
    with pytest.raises(projects.ProjectError, match="invalid_name"):
        await projects.create(tmp_path, "../x", "micropython")
    with pytest.raises(projects.ProjectError, match="invalid_type"):
        await projects.create(tmp_path, "y", "arduino")


async def test_git_status_diff_commit(tmp_path):
    root = await projects.create(tmp_path, "p", "circuitpython")
    (root / "src" / "code.py").write_text("print('changed')\n")
    (root / "src" / "new.py").write_text("x = 1\n")
    (root / "DESIGN.md").unlink()
    st = {e["path"]: e["status"] for e in await gitops.status(root)}
    assert st == {"src/code.py": "modified", "src/new.py": "added", "DESIGN.md": "deleted"}
    d = await gitops.diff(root)
    assert "+print('changed')" in d and "+x = 1" in d and "DESIGN.md" in d
    assert "+x = 1" in await gitops.diff(root, "src/new.py")
    h = await gitops.commit(root, "change code")
    assert len(h) == 40
    log = await gitops.log(root)
    assert [c["subject"] for c in log] == ["change code", "Create boady project"]
    assert await gitops.status(root) == []


async def test_push_without_remote(tmp_path):
    root = await projects.create(tmp_path, "p", "circuitpython")
    with pytest.raises(Exception, match="no remote"):
        await gitops.push(root)


async def test_push_to_bare_remote(tmp_path):
    root = await projects.create(tmp_path / "w", "p", "circuitpython")
    bare = tmp_path / "remote.git"
    subprocess.run(["git", "init", "-q", "--bare", str(bare)], check=True)
    subprocess.run(["git", "remote", "add", "origin", str(bare)], cwd=root, check=True)
    await gitops.push(root)
    out = subprocess.run(["git", "log", "--oneline", "main"], cwd=bare, capture_output=True, text=True).stdout
    assert "Create boady project" in out


async def _make_source_repo(tmp_path, with_type: bool):
    src = tmp_path / "source"
    (src / "src").mkdir(parents=True)
    (src / "src" / "code.py").write_text("import board\n")
    if with_type:
        (src / "boady.json").write_text('{"type": "circuitpython"}')
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=src, check=True)
    subprocess.run(["git", "add", "-A"], cwd=src, check=True)
    subprocess.run(["git", "commit", "-qm", "init"], cwd=src, check=True)
    return src


async def test_clone_with_boady_json(tmp_path):
    src = await _make_source_repo(tmp_path, True)
    pdir = tmp_path / "projects"
    pdir.mkdir()
    root, name, t = await projects.clone(pdir, str(src), set(), "circuitpython")
    assert (name, t) == ("source", "circuitpython")
    assert await gitops.status(root) == []  # nothing is added to a clone (D51)


async def test_clone_only_accepts_boady_projects_of_the_boards_runtime(tmp_path):
    """D51: no boady.json, or another runtime than the connected board's: refused."""
    pdir = tmp_path / "projects"
    pdir.mkdir()
    plain = await _make_source_repo(tmp_path, False)
    with pytest.raises(projects.ProjectError, match="not_a_boady_project"):
        await projects.clone(pdir, str(plain), set(), "circuitpython")
    assert not (pdir / "source").exists()
    boady = await _make_source_repo(tmp_path / "b", True)
    with pytest.raises(projects.ProjectError, match="type_mismatch"):
        await projects.clone(pdir, str(boady), set(), "micropython")
    assert not (pdir / "source").exists()
    root, name, t = await projects.clone(pdir, str(boady), {"source"}, "circuitpython")
    assert name == "source-2" and t == "circuitpython"


async def test_two_clones_at_once_take_two_folders(tmp_path):
    """Code review #62: both picked one folder; the failing clone removed it under the other."""
    src = await _make_source_repo(tmp_path, True)
    pdir = tmp_path / "projects"
    pdir.mkdir()
    a, b = await asyncio.gather(*(projects.clone(pdir, str(src), set(), "circuitpython") for _ in range(2)))
    assert {a[1], b[1]} == {"source", "source-2"}
    assert projects.read_type(a[0]) == projects.read_type(b[0]) == "circuitpython"
    # a failed clone removes only its own folder
    with pytest.raises(projects.ProjectError, match="clone_failed"):
        await projects.clone(pdir, str(tmp_path / "nope"), set(), "circuitpython")
    assert sorted(x.name for x in pdir.iterdir()) == ["source", "source-2"]


async def test_a_dangling_link_takes_a_name(tmp_path):
    """Code review #69: a dangling link named like the clone made the loop pick it forever."""
    src = await _make_source_repo(tmp_path, True)
    pdir = tmp_path / "projects"
    pdir.mkdir()
    (pdir / "source").symlink_to(tmp_path / "missing")
    root, name, _ = await asyncio.wait_for(projects.clone(pdir, str(src), set(), "circuitpython"), 30)
    assert name == "source-2" and (pdir / "source").is_symlink()
    with pytest.raises(projects.ProjectError, match="name_taken"):
        await projects.create(pdir, "source", "circuitpython")


async def test_clone_bad_url(tmp_path):
    with pytest.raises(projects.ProjectError):
        await projects.clone(tmp_path, "--upload-pack=evil", set(), "circuitpython")
    with pytest.raises(projects.ProjectError, match="clone_failed"):
        await projects.clone(tmp_path, str(tmp_path / "nope"), set(), "circuitpython")


def test_name_from_url():
    assert projects.name_from_url("https://github.com/a/b-c.git") == "b-c"
    assert projects.name_from_url("git@github.com:a/foo.git") == "foo"


def test_project_table_persistence(tmp_path):
    f = tmp_path / "projects.json"
    t = ProjectTable(f)
    p = t.add("a", tmp_path / "a", "circuitpython")
    t.update(p.id, board_uid="4150325537323115")
    t2 = ProjectTable(f)
    q = t2.get(p.id)
    assert q.session_id == p.session_id and q.board_uid == "4150325537323115"
    assert [x.id for x in t2.by_uid("4150325537323115")] == [p.id]
    with pytest.raises(ValueError):
        t2.update(p.id, session_id="other")
    assert oct(f.stat().st_mode & 0o777) == "0o600"


def test_project_table_loads_a_table_from_an_older_version(tmp_path):
    """A projects.json written before D51/D52 still has "board"; the backend must start."""
    f = tmp_path / "projects.json"
    f.write_text(json.dumps({"projects": [{
        "id": "abc123", "name": "old", "dir": str(tmp_path / "old"), "type": "micropython",
        "session_id": "s-1", "board_uid": "E66", "board": "rp2040js", "mpy_version": 6,
        "created_at": 1.0, "last_opened": 2.0,
    }]}))
    t = ProjectTable(f)
    p = t.get("abc123")
    assert p.name == "old" and p.session_id == "s-1" and p.board_uid == "E66" and p.mpy_version == 6
    assert p.permission_level == "write_protect" and p.initial_sync_pending is False  # new fields: defaults
    t.update(p.id, last_opened=3.0)  # saving drops the stale key
    assert "board" not in json.loads(f.read_text())["projects"][0]


def test_delete_dir_guard(tmp_path):
    with pytest.raises(projects.ProjectError):
        projects.delete_dir(tmp_path / "projects", tmp_path / "elsewhere")


async def test_clone_with_src_symlink_is_unfit(tmp_path):
    """Review 2, finding 2: cloned repos keep symlinks; a src link is refused."""
    src = tmp_path / "source"
    src.mkdir()
    (src / "src").symlink_to("/tmp")
    (src / "boady.json").write_text('{"type": "circuitpython"}')
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=src, check=True)
    subprocess.run(["git", "add", "-A"], cwd=src, check=True)
    subprocess.run(["git", "commit", "-qm", "init"], cwd=src, check=True)
    pdir = tmp_path / "projects"
    pdir.mkdir()
    with pytest.raises(projects.ProjectError, match="repo_unfit"):
        await projects.clone(pdir, str(src), set(), None)
    assert not (pdir / "source").exists()



async def test_boady_json_through_a_link_is_neither_read_nor_written(tmp_path):
    """Review 9, finding 1: the first connection must not rewrite a file outside the project."""
    root = tmp_path / "proj"
    root.mkdir()
    outside = tmp_path / "outside.json"
    outside.write_text(json.dumps({"type": "circuitpython"}))
    (root / "boady.json").symlink_to(outside)
    assert projects.read_type(root) is None
    with pytest.raises(projects.ProjectError, match="unsafe_project_file"):
        projects.write_type(root, "micropython")
    assert json.loads(outside.read_text()) == {"type": "circuitpython"}
    (root / "boady.json").unlink()
    (root / "boady.json").symlink_to(tmp_path / "dangling.json")  # a write would create it
    with pytest.raises(projects.ProjectError):
        projects.write_type(root, "micropython")
    assert not (tmp_path / "dangling.json").exists()


async def test_clone_refuses_linked_metadata(tmp_path):
    outside = tmp_path / "outside.md"
    outside.write_text("SECRET")
    src = tmp_path / "linked"
    (src / "src").mkdir(parents=True)
    (src / "src" / "code.py").write_text("x")
    (src / "boady.json").write_text(json.dumps({"type": "circuitpython"}))
    (src / "CLAUDE.md").symlink_to(outside)
    for cmd in (["git", "init", "-q", "-b", "main"], ["git", "add", "-A"], ["git", "commit", "-qm", "init"]):
        subprocess.run(cmd, cwd=src, check=True)
    pdir = tmp_path / "projects"
    pdir.mkdir()

    with pytest.raises(projects.ProjectError, match="CLAUDE.md is a symbolic link"):
        await projects.clone(pdir, str(src), set(), "circuitpython")
    assert not (pdir / "linked").exists()


async def test_file_names_are_never_pathspecs(tmp_path):
    """Review 15: boady's git commands take file names literally (':code.py' is not code.py,
    '[ab].py' is not a.py and b.py)."""
    repo = tmp_path / "r"
    repo.mkdir()
    await gitops.init(repo)
    for n in ("code.py", ":code.py", "a.py", "b.py"):
        (repo / n).write_text("v1\n")
    await gitops.commit(repo, "init")
    (repo / ":code.py").write_text("edited\n")
    (repo / "[ab].py").write_text("untracked\n")
    d = await gitops.diff(repo, ":code.py")
    assert "+edited" in d and "a/code.py" not in d
    d = await gitops.diff(repo, "[ab].py")
    assert "+untracked" in d and "a/a.py" not in d


async def _remote_pair(tmp_path):
    """A bare remote with one boady project cloned twice (two machines)."""
    bare = tmp_path / "remote.git"
    seed = await projects.create(tmp_path / "seed", "p", "circuitpython")
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(bare)], check=True)
    subprocess.run(["git", "remote", "add", "origin", str(bare)], cwd=seed, check=True)
    await gitops.push(seed)
    a, b = tmp_path / "a", tmp_path / "b"
    for d in (a, b):
        subprocess.run(["git", "clone", "-q", str(bare), str(d)], check=True)
    return a, b


async def test_pull_fast_forward_and_not(tmp_path):
    a, b = await _remote_pair(tmp_path)
    (a / "src" / "code.py").write_text("from a\n")
    await gitops.commit_push(a, "a changes code")
    await gitops.pull(b)
    assert (b / "src" / "code.py").read_text() == "from a\n"
    # both sides commit: not a fast-forward
    (a / "src" / "code.py").write_text("a again\n")
    await gitops.commit_push(a, "a again")
    (b / "DESIGN.md").write_text("b local commit\n")
    await gitops.commit(b, "b commits")
    with pytest.raises(ValueError, match="^pull_not_ff$"):
        await gitops.pull(b)


async def test_pull_keeps_uncommitted_edits(tmp_path):
    a, b = await _remote_pair(tmp_path)
    (a / "src" / "code.py").write_text("from a\n")
    await gitops.commit_push(a, "a")
    (b / "DESIGN.md").write_text("uncommitted\n")
    await gitops.pull(b)
    assert (b / "DESIGN.md").read_text() == "uncommitted\n"
    assert (b / "src" / "code.py").read_text() == "from a\n"


async def test_pull_reports_uncommitted_edits_that_conflict(tmp_path):
    """git pull --autostash exits 0 when the stash does not apply cleanly; the files hold
    conflict markers then (review 2026-12-07 round 3 #5)."""
    a, b = await _remote_pair(tmp_path)
    (a / "src" / "code.py").write_text("from a\n")
    await gitops.commit_push(a, "a")
    (b / "src" / "code.py").write_text("uncommitted in b\n")
    with pytest.raises(Exception, match=r"^pull_conflict: src/code\.py$"):
        await gitops.pull(b)
    assert "<<<<<<<" in (b / "src" / "code.py").read_text()
    assert "uncommitted in b" in (b / "src" / "code.py").read_text()


async def test_commit_push_message_typed_generated_and_no_remote(tmp_path):
    a, _ = await _remote_pair(tmp_path)
    (a / "src" / "code.py").write_text("typed\n")
    res = await gitops.commit_push(a, "typed message")
    assert res["message"] == "typed message" and res["pushed"] and len(res["hash"]) == 40
    seen = {}

    async def gen(stat, diff):
        seen["stat"], seen["diff"] = stat, diff
        return "Generated message\nignored second line"

    (a / "src" / "code.py").write_text("generated\n")
    res = await gitops.commit_push(a, "", gen)
    assert res["message"].startswith("Generated message") and "code.py" in seen["stat"] and "+generated" in seen["diff"]
    log = await gitops.log(a)
    assert log[0]["subject"] == "Generated message"
    # code review #57: a file made while the message is generated is not committed;
    # a change to the index in that time refuses the commit
    async def gen_while_editing(stat, diff):
        (a / "src" / "late.py").write_text("late\n")
        return "Only code.py"

    (a / "src" / "code.py").write_text("v3\n")
    res = await gitops.commit_push(a, "", gen_while_editing)
    files = await gitops.git(a, "show", "--name-only", "--format=", "HEAD")
    assert files.split() == ["src/code.py"] and (a / "src" / "late.py").exists()
    assert "src/late.py" in await gitops.git(a, "status", "--porcelain")

    async def gen_while_staging(stat, diff):
        (a / "src" / "later.py").write_text("later\n")
        await gitops.git(a, "add", "src/later.py")
        return "Never"

    (a / "src" / "code.py").write_text("v4\n")
    with pytest.raises(ValueError, match="index_changed"):
        await gitops.commit_push(a, "", gen_while_staging)
    assert (await gitops.log(a))[0]["subject"] == "Only code.py"
    await gitops.commit_push(a, "late too")
    # nothing to commit but a remote: only pushes
    res = await gitops.commit_push(a, "")
    assert res["hash"] is None and res["pushed"]
    # without a remote it only commits; with nothing to commit it refuses
    solo = await projects.create(tmp_path / "solo", "s", "micropython")
    (solo / "src" / "main.py").write_text("x\n")
    res = await gitops.commit_push(solo, "local only")
    assert res["pushed"] is False and res["hash"]
    with pytest.raises(ValueError, match="nothing_to_commit"):
        await gitops.commit_push(solo, "")


async def test_diff_of_a_renamed_file_shows_what_it_lost(tmp_path):
    """Review 2026-12-06 #2: a renamed file's diff compares it with its old path (the rename and
    the removed lines), not with nothing; per file and in the whole diff. A new file at the old
    path is a separate addition."""
    repo = tmp_path / "r"
    repo.mkdir()
    await gitops.init(repo)
    (repo / "a.py").write_text("one\ntwo\nthree\n")
    await gitops.commit(repo, "init")
    subprocess.run(["git", "mv", "a.py", "b.py"], cwd=repo, check=True)
    (repo / "b.py").write_text("one\nthree\n")
    assert await gitops.status(repo) == [{"path": "b.py", "status": "renamed", "from": "a.py"}]
    for d in (await gitops.diff(repo), await gitops.diff(repo, "b.py")):
        assert "rename from a.py" in d and "rename to b.py" in d
        assert "-two" in d and "new file" not in d
    (repo / "a.py").write_text("fresh\n")
    d = await gitops.diff(repo)
    assert "rename from a.py" in d and "-two" in d and "+fresh" in d
    assert d.count("+fresh") == 1
    # also when the user's git config turns rename detection off
    subprocess.run(["git", "config", "diff.renames", "false"], cwd=repo, check=True)
    d = await gitops.diff(repo, "b.py")
    assert "rename from a.py" in d and "-two" in d
