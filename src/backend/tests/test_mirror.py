"""The mirror (D49, D53): boady's content-addressed copy of the board (code review #14)."""

from __future__ import annotations

from pathlib import Path

import pytest

from boady.mirror import Mirror


def mirror(tmp_path: Path) -> tuple[Mirror, Path]:
    src = tmp_path / "proj" / "src"
    src.mkdir(parents=True)
    return Mirror(tmp_path / "mirror"), src


def blobs(m: Mirror) -> set[str]:
    return {p.name for p in m.blobs.iterdir()} if m.blobs.is_dir() else set()


def test_names_differing_only_in_case_or_normalization_are_kept_apart(tmp_path):
    """Board paths never become host file names, so A.txt / a.txt and NFC / NFD names
    are separate entries even on a case-insensitive file system."""
    m, _ = mirror(tmp_path)
    m.replace_all({"A.txt": b"upper", "a.txt": b"lower", "café.py": b"nfc", "café.py": b"nfd"}, "UID1")
    assert m.read("A.txt") == b"upper" and m.read("a.txt") == b"lower"
    assert m.read("café.py") == b"nfc" and m.read("café.py") == b"nfd"
    assert m.meta()["complete"] is True and m.meta()["board_uid"] == "UID1"


def test_same_content_is_stored_once_and_unused_copies_are_removed(tmp_path):
    m, _ = mirror(tmp_path)
    m.replace_all({"a.py": b"same", "b.py": b"same", "c.py": b"other"}, "U")
    assert len(blobs(m)) == 2
    m.apply_written({"c.py": b"new"}, ["b.py"], "U")
    assert m.read("a.py") == b"same" and m.read("c.py") == b"new" and m.read("b.py") is None
    assert len(blobs(m)) == 2  # "other" is gone, "same" is still used by a.py
    m.replace_all({}, "U")
    assert blobs(m) == set()


def test_junk_is_never_stored(tmp_path):
    m, _ = mirror(tmp_path)
    m.replace_all({".Trash-1000/files/x.py": b"x", "/code.py/": b"c", "": b"root"}, "U")
    assert m.files().keys() == {"code.py"}


def test_status_marks_and_boot_out_is_never_unsaved(tmp_path):
    m, src = mirror(tmp_path)
    m.replace_all({"code.py": b"board", "same.py": b"s", "board_only.py": b"b", "boot_out.txt": b"Adafruit CircuitPython 9"}, "U")
    (src / "code.py").write_bytes(b"local")
    (src / "same.py").write_bytes(b"s")
    (src / "local_only.py").write_bytes(b"l")
    assert m.status(src) == [
        {"path": "board_only.py", "status": "board_only"},
        {"path": "code.py", "status": "modified"},
        {"path": "local_only.py", "status": "local_only"},
    ]
    (src / "boot_out.txt").write_bytes(b"edited locally")
    assert "boot_out.txt" not in m.unsaved(src)


def test_diff_text_binary_and_one_sided(tmp_path):
    m, src = mirror(tmp_path)
    m.replace_all({"code.py": b"a\n", "img.bin": b"\xff\xfe", "gone.py": b"g\n"}, "U")
    (src / "code.py").write_bytes(b"b\n")
    (src / "img.bin").write_bytes(b"\xff\x00")
    (src / "new.py").write_bytes(b"n\n")
    d = m.diff(src, "code.py")
    assert "--- board/code.py" in d and "+++ local/code.py" in d and "-a" in d and "+b" in d
    assert m.diff(src, "img.bin") == "Binary files board/img.bin and local/img.bin differ\n"
    assert "+++ /dev/null" in m.diff(src, "gone.py")
    assert "--- /dev/null" in m.diff(src, "new.py")
    (src / "code.py").write_bytes(b"a\n")
    assert m.diff(src, "code.py") == ""


@pytest.mark.parametrize(
    "board,local",
    [
        (b"print(1)", b"print(2)"),  # neither ends with a newline
        (b"print(1)\n", b"print(2)"),
        (b"print(1)", b"print(2)\n"),
        (b"a\nb", b"a\nb\n"),  # only the newline at the end differs
        (b"a\nb", b"x\na\nb"),  # the last line is context
        (b"keep", None),  # deleted locally
        (None, b"new"),  # only local
    ],
)
def test_diff_of_a_last_line_without_newline_is_shown_as_git_does(tmp_path, board, local):
    """Review 2026-12-06 round 3 #11: a last line without a newline gets its own line and
    git's marker, so a removed and an added line never run together ("-print(1)+print(2)")."""
    import subprocess

    m, src = mirror(tmp_path)
    m.replace_all({"code.py": board} if board is not None else {}, "U")
    if local is not None:
        (src / "code.py").write_bytes(local)
    d = m.diff(src, "code.py")
    a, b = tmp_path / "a", tmp_path / "b"
    a.write_bytes(board or b"")
    b.write_bytes(local or b"")
    git = subprocess.run(
        ["git", "diff", "--no-index", "--no-color", "-U3", str(a if board is not None else "/dev/null"), str(b if local is not None else "/dev/null")],
        capture_output=True,
        text=True,
    ).stdout
    hunks = lambda s: s[s.index("@@") :]
    assert hunks(d) == hunks(git)
    for line in d.splitlines():
        assert not (line.startswith("-") and "+" in line[1:] and not line.startswith("---")), line


def test_apply_written_keeps_the_trust_flag_and_set_complete_changes_it(tmp_path):
    m, _ = mirror(tmp_path)
    m.replace_all({"a.py": b"1"}, "U")
    m.set_complete(False)
    m.apply_written({"a.py": b"2"}, [], "U")
    assert m.meta()["complete"] is False and m.read("a.py") == b"2"
    m.set_complete(True)
    assert m.meta()["complete"] is True and m.read("a.py") == b"2"


def test_discard_writes_board_files_and_deletes_local_only_ones(tmp_path):
    m, src = mirror(tmp_path)
    m.replace_all({"code.py": b"board", "lib/x.py": b"x", "boot_out.txt": b"boot"}, "U")
    (src / "code.py").write_bytes(b"local")
    (src / "mine.py").write_bytes(b"mine")
    m.discard(src, ["code.py", "lib/x.py", "mine.py", "boot_out.txt"])
    assert (src / "code.py").read_bytes() == b"board"
    assert (src / "lib" / "x.py").read_bytes() == b"x"
    assert not (src / "mine.py").exists()
    assert not (src / "boot_out.txt").exists()  # never discarded either
    assert m.unsaved(src) == []


def test_discard_refuses_a_damaged_mirror(tmp_path):
    m, src = mirror(tmp_path)
    m.replace_all({"code.py": b"board"}, "U")
    for p in m.blobs.iterdir():
        p.unlink()
    with pytest.raises(ValueError, match="mirror_damaged"):
        m.discard(src, ["code.py"])


def test_discard_refuses_a_damaged_copy_before_writing_any_file(tmp_path):
    """Review 2026-12-05 #3: a copy still there but with other content is never written
    over a local file; nothing is written when one of the chosen copies is damaged."""
    m, src = mirror(tmp_path)
    m.replace_all({"a.py": b"board a", "code.py": b"board"}, "U")
    (src / "a.py").write_bytes(b"mine a")
    (src / "code.py").write_bytes(b"mine")
    (m.blobs / m.files()["code.py"]).write_bytes(b"garbage")
    with pytest.raises(ValueError, match="mirror_damaged"):
        m.discard(src, ["a.py", "code.py"])
    assert (src / "code.py").read_bytes() == b"mine"
    assert (src / "a.py").read_bytes() == b"mine a"  # checked first: the good one is not written either
    assert m.read_intact("a.py") == b"board a"
    assert m.read_intact("code.py") is None


def test_a_missing_or_broken_meta_is_an_empty_untrusted_mirror(tmp_path):
    m, _ = mirror(tmp_path)
    assert m.meta()["complete"] is False and m.files() == {}
    m.root.mkdir(parents=True)
    m.meta_file.write_text("not json")
    assert m.meta()["complete"] is False and m.files() == {}
