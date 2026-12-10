from pathlib import Path

import pytest
import base64

from boady import sync


def b64(s: bytes) -> str:
    return base64.b64encode(s).decode()


def test_excluded():
    """Same cases as the frontend (src/shared/sync_exclude_cases.json, D47)."""
    import json

    from boady.config import SHARED_DIR

    cases = json.loads((SHARED_DIR / "sync_exclude_cases.json").read_text())
    for p in cases["excluded"]:
        assert sync.excluded(p), p
    for p in cases["kept"]:
        assert not sync.excluded(p), p


def test_manifest(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    (src / "a.py").write_bytes(b"abc")
    (src / ".DS_Store").write_bytes(b"x")
    m = sync.manifest(src)
    assert list(m) == ["a.py"]
    assert m["a.py"] == sync.sha256(b"abc")


def test_mirror_src_refuses_symlinks(tmp_path):
    """Review 2, finding 2."""
    import pytest

    root = tmp_path / "proj"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "keep.txt").write_text("keep")
    (root / "src").symlink_to(outside)
    with pytest.raises(sync.SrcPathError):
        sync.local_src(root)


def test_apply_paths_only_touches_given_files_and_refuses_links(tmp_path):
    import pytest

    src = tmp_path / "src"
    src.mkdir()
    (src / "code.py").write_text("local")
    (src / "old.txt").write_text("x")
    res = sync.apply_paths(src, {"data.txt": b64(b"d"), "code.py": b64(b"board")}, ["data.txt", "old.txt"])
    assert res == {"added": ["data.txt"], "modified": [], "deleted": ["old.txt"]}
    assert (src / "code.py").read_text() == "local"
    outside = tmp_path / "outside"
    outside.mkdir()
    (src / "lib").symlink_to(outside)
    with pytest.raises(ValueError):
        sync.apply_paths(src, {"lib/x.py": b64(b"x")}, ["lib/x.py"])
    assert not (outside / "x.py").exists()


def test_canonical_rel():
    for ok in ("code.py", "lib/x.py", "a/b/c.txt", ".hidden"):
        assert sync.canonical_rel(ok) == ok
    for bad in ("", "./x", "x/.", "a//b", "a/../b", "/x", "x/", "a\\b", None, 3):
        assert sync.canonical_rel(bad) is None


def test_case_alias(tmp_path):
    src = tmp_path / "src"
    (src / "lib").mkdir(parents=True)
    (src / "code.py").write_text("x")
    (src / "lib" / "a.py").write_text("x")
    assert sync.case_alias(src, "code.py") is None
    assert sync.case_alias(src, "new.py") is None
    assert sync.case_alias(src, "CODE.PY") == "code.py"
    assert sync.case_alias(src, "LIB/a.py") == "lib"


def test_case_collisions():
    assert sync.case_collisions(["A.txt", "a.txt", "b.txt"]) == [("A.txt", "a.txt")]
    assert sync.case_collisions(["Lib/x.py", "lib/y.py"]) == [("Lib", "lib")]
    assert sync.case_collisions(["lib/x.py", "lib/y.py"]) == []


def test_case_insensitive_probe(tmp_path):
    d = tmp_path / "src"
    d.mkdir()
    expected = (tmp_path / "SRC").exists()
    assert sync.case_insensitive(d) is expected


NFC, NFD = "caf\u00e9.py", "cafe\u0301.py"


def test_unicode_spellings_are_one_name():
    """Review 13, finding 2: NFC and NFD spellings of a name."""
    assert NFC != NFD and sync.name_key(NFC) == sync.name_key(NFD)
    assert [set(c) for c in sync.case_collisions([NFC, NFD, "x.py"])] == [{NFC, NFD}]
    assert sync.case_collisions([NFC, "CAFÉ.PY"], fold_case=False) == []
    assert sync.case_collisions(["A.txt", "a.txt"], fold_case=False, fold_unicode=True) == []


def test_partial_pull_refuses_another_unicode_spelling(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    (src / NFC).write_text("uncommitted local edit")
    assert sync.case_alias(src, NFD) == NFC
    with pytest.raises(ValueError, match="different spelling"):
        sync.apply_paths(src, {NFD: b64(b"board")}, [NFD])
    assert (src / NFC).read_text() == "uncommitted local edit"


def test_partial_pull_refuses_two_new_paths_that_are_one_file_here(tmp_path):
    """Review 14, finding 2: NFC and NFD into an empty mirror both 'succeeded' into one file."""
    src = tmp_path / "src"
    src.mkdir()
    fold_unicode, fold_case = sync.normalization_insensitive(src), sync.case_insensitive(src)
    if not (fold_unicode or fold_case):
        pytest.skip("this file system keeps every spelling apart")
    pairs = ([NFC, NFD] if fold_unicode else []) + (["A.txt", "a.txt"] if fold_case else [])
    for a, b in zip(pairs[::2], pairs[1::2]):
        with pytest.raises(ValueError, match="case_collision"):
            sync.apply_paths(src, {a: b64(b"1"), b: b64(b"2")}, [a, b])
        assert list(src.iterdir()) == []  # nothing written


def test_partial_pull_turns_a_directory_into_a_file_and_back(tmp_path):
    """Review 14, finding 3: mirror data/old.txt, board file data: IsADirectoryError."""
    src = tmp_path / "src"
    (src / "data").mkdir(parents=True)
    (src / "data" / "old.txt").write_text("old")
    (src / "keep.py").write_text("k")
    res = sync.apply_paths(src, {"data": b64(b"now a file")}, ["data", "data/old.txt"])
    assert res == {"added": ["data"], "modified": [], "deleted": ["data/old.txt"]}
    assert (src / "data").read_text() == "now a file" and (src / "keep.py").exists()
    res = sync.apply_paths(src, {"data/new.txt": b64(b"n")}, ["data", "data/new.txt"])
    assert res == {"added": ["data/new.txt"], "modified": [], "deleted": ["data"]}
    assert (src / "data" / "new.txt").read_text() == "n"


def test_partial_pull_will_not_replace_a_directory_holding_unselected_files(tmp_path):
    src = tmp_path / "src"
    (src / "data").mkdir(parents=True)
    (src / "data" / "a.txt").write_text("a")
    (src / "data" / "b.txt").write_text("b")
    with pytest.raises(ValueError, match="still holds 'data/b.txt'"):
        sync.apply_paths(src, {"data": b64(b"file")}, ["data", "data/a.txt"])
    assert (src / "data" / "a.txt").read_text() == "a"  # checked before anything changed
    (src / "f").write_text("file")
    with pytest.raises(ValueError, match="'f' is a file"):
        sync.apply_paths(src, {"f/x.txt": b64(b"x")}, ["f/x.txt"])
    assert (src / "f").read_text() == "file"


def test_partial_pull_counts_files_boady_never_syncs(tmp_path):
    """Code review #61: data/.DS_Store was not seen by the check, so local.py was deleted
    before removing data/ failed."""
    src = tmp_path / "src"
    (src / "data").mkdir(parents=True)
    (src / "data" / ".DS_Store").write_text("junk")
    (src / "local.py").write_text("l")
    with pytest.raises(ValueError, match="still holds 'data/.DS_Store'; boady does not sync it"):
        sync.apply_paths(src, {"data": b64(b"file")}, ["data", "local.py"])
    assert (src / "local.py").read_text() == "l" and (src / "data" / ".DS_Store").exists()
    (src / "data" / ".DS_Store").unlink()
    (src / "data" / "link").symlink_to(src / "local.py")
    with pytest.raises(ValueError, match="still holds 'data/link'"):
        sync.apply_paths(src, {"data": b64(b"file")}, ["data", "local.py"])
    assert (src / "local.py").exists()


def test_partial_pull_renames_by_case_within_one_batch(tmp_path):
    """Code review #63: local Code.py, board code.py: the old spelling is deleted by the
    same batch, so the new one is no other spelling of anything left."""
    src = tmp_path / "src"
    (src / "Lib").mkdir(parents=True)
    (src / "Code.py").write_text("local")
    (src / "Lib" / "a.py").write_text("a")
    res = sync.apply_paths(src, {"code.py": b64(b"board"), "lib/a.py": b64(b"a")}, ["Code.py", "code.py", "Lib/a.py", "lib/a.py"])
    assert sorted(res["deleted"]) == ["Code.py", "Lib/a.py"]
    assert sorted(x.name for x in src.iterdir()) == ["code.py", "lib"] and (src / "code.py").read_text() == "board"
    # the old spelling is not part of the batch, or something is left in the old folder
    (src / "Main.py").write_text("keep")
    (src / "lib" / ".DS_Store").write_text("j")
    with pytest.raises(ValueError, match="different spelling"):
        sync.apply_paths(src, {"main.py": b64(b"b")}, ["main.py"])
    (src / "lib").rename(src / "Lib")
    with pytest.raises(ValueError, match="different spelling"):
        sync.apply_paths(src, {"lib/a.py": b64(b"b")}, ["Lib/a.py", "lib/a.py"])
    assert (src / "Main.py").read_text() == "keep" and (src / "Lib" / "a.py").exists()


def test_partial_pull_stops_at_a_folder_it_cannot_read(tmp_path):
    """Code review #67: os.walk skipped the unreadable data/, so it looked empty."""
    import os

    if os.geteuid() == 0:
        pytest.skip("root reads every folder")
    src = tmp_path / "src"
    (src / "data").mkdir(parents=True)
    (src / "data" / "x.txt").write_text("x")
    (src / "old.py").write_text("o")
    (src / "data").chmod(0)
    try:
        with pytest.raises(ValueError, match="cannot read 'data'"):
            sync.apply_paths(src, {"data": b64(b"file")}, ["data", "old.py"])
        assert (src / "old.py").exists()
    finally:
        (src / "data").chmod(0o755)


def test_entries_reports_a_folder_it_cannot_read(tmp_path, monkeypatch):
    """The same, for any user: the walk's read error is raised."""
    src = tmp_path / "src"
    (src / "data").mkdir(parents=True)
    real = sync.os.scandir

    def scandir(path="."):
        if str(path).endswith("data"):
            raise PermissionError(13, "Permission denied", str(path))
        return real(path)

    monkeypatch.setattr(sync.os, "scandir", scandir)
    with pytest.raises(ValueError, match="cannot read 'data'.*Permission denied"):
        sync._entries(src, "data")


def test_scan_skips_folders_never_synced_but_not_others(tmp_path, monkeypatch):
    """Code review #78: an unreadable .Trashes/ (never synced) stopped every save; an
    unreadable folder that is synced still stops the scan (#70)."""
    src = tmp_path / "src"
    (src / ".Trashes").mkdir(parents=True)
    (src / "lib").mkdir()
    (src / "code.py").write_text("x")
    real = sync.os.scandir
    deny = {".Trashes"}

    def scandir(path="."):
        if Path(path).name in deny:
            raise PermissionError(13, "Permission denied", str(path))
        return real(path)

    monkeypatch.setattr(sync.os, "scandir", scandir)
    assert list(sync.src_files(src)) == ["code.py"]
    assert sync.excluded_dir(".Trashes") and sync.excluded_dir("lib/.GIT") and sync.excluded_dir("._x") and not sync.excluded_dir("lib")
    deny.add("lib")
    with pytest.raises(ValueError, match="src_unreadable: cannot read 'lib'"):
        sync.src_files(src)

