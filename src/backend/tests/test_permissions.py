from pathlib import Path

import pytest

from boady.permissions import classify, hard_block

ROOT = Path("/tmp/proj")


TOOLS = ["Read", "Edit", "Write", "Glob", "Grep", "Bash", "TodoWrite"] + [
    "mcp__boady__" + n for n in ("read_repl", "write_repl", "read_data", "write_data", "sync_to_device",
                                 "refresh_from_device", "device_diff", "discard_changes", "install_library", "list_libraries")
]


@pytest.mark.parametrize("tool", TOOLS)
def test_classify_matrix(tool):
    """D50: only the agent's save asks, and only in write-protect."""
    assert classify(tool, "auto") == "allow"
    assert classify(tool, "write_protect") == ("ask" if tool == "mcp__boady__sync_to_device" else "allow")


@pytest.mark.parametrize(
    "tool,inp,blocked",
    [
        ("Read", {"file_path": "/tmp/proj/src/code.py"}, False),
        ("Read", {"file_path": "src/code.py"}, False),
        ("Read", {"file_path": "/etc/passwd"}, True),
        ("Read", {"file_path": "/tmp/proj/../other/x"}, True),
        ("Read", {"file_path": "~/.ssh/id_rsa"}, True),
        ("Write", {"file_path": "/tmp/proj/src/code.py"}, False),
        ("Edit", {"file_path": "/home/x/.bashrc"}, True),
        ("Glob", {"pattern": "**/*.py"}, False),
        ("Glob", {"pattern": "/etc/*"}, True),
        ("Glob", {"pattern": "*.py", "path": "/"}, True),
        ("Grep", {"pattern": "x", "path": "/"}, True),
        ("Grep", {"pattern": "x", "path": "src"}, False),
        ("TodoWrite", {}, False),
        ("mcp__boady__sync_to_device", {}, False),
        ("WebFetch", {"url": "https://x"}, True),
    ],
)
def test_hard_block_tools(tool, inp, blocked):
    """Anything outside the project is refused at both levels (D50)."""
    assert (hard_block(tool, inp, ROOT) is not None) == blocked


@pytest.mark.parametrize(
    "cmd,blocked",
    [
        ("git status", False),
        ("git diff src/code.py", False),
        ("git log --oneline -5", False),
        ("git commit -m hi", False),
        ("git reset --hard", False),
        ("git push", False),
        ("git checkout -- src/x.py", False),
        ("git config --local --get user.name", False),
        ("git config --get user.name", True),  # code review #35: global config too
        ("git config --list", True),
        ("git config --local --list --show-origin", True),
        ("git config user.name evil", True),
        ("git config --file /etc/x --get a", True),
        # a read flag after the name does nothing: these are writes (code review #20)
        ('git config diff.external "touch pwned" --get', True),
        ("git config core.hooksPath h --list", True),
        ("git config alias.x !sh --get-all", True),
        ("git config --get core.hooksPath --global", True),
        ("git config --list --show-origin", True),
        ("git config --local --get-regexp ^remote\\. ", False),
        ("git config --local --get remote.origin.url", False),
        ("git config --local --list", False),
        ("git config --local -l", False),
        ("git config --get a b c", True),
        ("git -C /etc status", True),
        ("git -c core.pager=sh log", True),
        ("git status; rm -rf /", True),
        ("git log | head", True),
        ("echo $(whoami)", True),
        ("cat /etc/passwd", True),
        ("rm -rf src", True),
        ("python3 x.py", True),
        ("mpremote mip install aioble", True),
        ("circup --path src install foo", True),
        ("git filter-branch", True),
        ("git diff --output=../outside.txt", True),
        ("git log --output ../x", True),
        ("git diff -O/etc/passwd", True),
        ("git diff --no-index /etc/passwd src/x", True),
        ("git push --receive-pack=evil", True),
        ("git fetch --upload-pack=evil origin", True),
        ("git diff --ext-diff", True),
        # short and abbreviated forms of options that run programs (code review 2026-12-03, #1)
        ('git rebase -x "touch PWN" HEAD~1', True),
        ('git rebase -ix "touch PWN" HEAD~1', True),
        ("git rebase --exe=x HEAD~1", True),
        ("git grep -Opython3 -e open evil.py", True),
        ("git grep -nO -e open", True),
        ("git grep --open-files", True),
        ('git fetch --upload-pa="touch PWN" .', True),
        ("git push --receive=evil", True),
        ("git log --out=x", True),
        ("git push file:///home/u/.boady/projects/other HEAD:refs/heads/x", True),
        ("git fetch file:///etc", True),
        ("git fetch FILE://localhost/srv/repo", True),
        ("git remote add x file:relative", True),
        ("git fetch file:///tmp/proj/src", True),  # code review #34: no file: remotes at all
        ("git grep -n -e open", False),
        # no false positives on values (code review #16)
        ("git grep -eOrder", False),
        ("git grep -e -O2", True),  # code review #48: values of text options are checked for options too
        ('git commit -m "/tmp note"', False),
        ("git commit -m .git", False),
        ("git commit --message=/etc/x", False),
        ('git log --grep=/etc --format="%h /x"', False),
        ("git stash push -m ../later", False),
        ("git grep -nO", True),
        ("git grep -e x -O", True),
        ("git grep -e -e -O", True),
        ('git commit -m -m "/tmp/x"', True),
        ("git commit -F /etc/passwd", True),
        ("git checkout -m /etc/passwd", True),
        ("git rebase -i HEAD~1", False),
        ("git log --oneline -O src/order.txt", False),
        # code review #48: --pretty alone and stash list/show -m take no value
        ("git log -1 --pretty --output=.git/config '--format=x'", True),
        ("git show --pretty --output=../x", True),
        ("git diff --pretty --output=../x", True),
        ("git stash list -m --output=/tmp/x", True),
        ("git stash show -m --output=/tmp/x", True),
        ("git stash list -m /tmp/x", True),
        ("git log --pretty /etc/passwd", True),
        ("git log --pretty=/etc/x", False),
        ("git stash -m /tmp/note", False),
        ("git stash store -m ../note abc123", False),
        ('git commit -m "--output fix"', False),
    ],
)
def test_hard_block_bash(cmd, blocked):
    assert (hard_block("Bash", {"command": cmd}, ROOT) is not None) == blocked


@pytest.mark.parametrize(
    "pattern,blocked",
    [
        ("{/etc,src}/*", True),
        ("src/{a,/etc/passwd}", True),
        ("{~/.ssh,src}/*", True),
        ("{..,src}/*", True),
        ("src/{a,b}.py", False),
        ("**/*.py", False),
        ("src/x..y.py", False),
    ],
)
def test_glob_brace_alternatives_stay_inside(pattern, blocked):
    assert (hard_block("Glob", {"pattern": pattern}, ROOT) is not None) == blocked


def test_hard_block_git_dir():
    assert hard_block("Write", {"file_path": "/tmp/proj/.git/hooks/pre-commit"}, ROOT)
    assert hard_block("Edit", {"file_path": ".git/config"}, ROOT)
    assert hard_block("Write", {"file_path": "/tmp/proj/src/code.py"}, ROOT) is None


def test_nested_repositories_and_local_remotes_are_refused(tmp_path):
    """Code review #21: a repository planted inside the project (n/.git/config with
    core.hooksPath) ran its hook on `git push ./n`."""
    root = tmp_path / "proj"
    (root / ".git").mkdir(parents=True)
    (root / "n").mkdir()
    (root / "src").mkdir()
    for tool, path in (("Write", "n/.git/config"), ("Edit", "n/.git/HEAD"), ("Write", str(root / "src/x/.GIT/hooks/pre-push")), ("Write", "n/.git./config")):
        assert hard_block(tool, {"file_path": path}, root), path
    (root / "gl").symlink_to(root / "n")
    (root / "n" / ".git").mkdir()
    assert hard_block("Write", {"file_path": "gl/.git/config"}, root)
    (root / "lk").symlink_to(root / "n" / ".git")
    assert hard_block("Write", {"file_path": "lk/config"}, root)
    for cmd in (
        "git push ./n HEAD:refs/heads/x",
        "git push n HEAD:x",
        "git fetch ../proj",
        "git pull ./n",
        "git remote add x ./n",
        "git remote set-url origin /srv/repo",
        "git mv a.py n/.git/hooks/pre-push",
        "git checkout HEAD -- n/.git/config",
    ):
        assert hard_block("Bash", {"command": cmd}, root), cmd
    (root / ".git" / "config").write_text('[core]\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/x/y.git\n')
    (root / "lib").mkdir()
    (root / "n.git").mkdir()
    for cmd in (
        # code review #34: a remote added before its directory exists, file: URLs, bare repositories
        "git remote add x b",
        "git remote add x file://" + str(root / "b"),
        "git remote set-url origin file://" + str(root / "b"),
        "git remote set-url --push origin b",
        "git push n.git",
        "git push b main",
        "git fetch --repo=b",
        "git push --repo b",
        "git fetch -j 2 b",
        "git pull ext::sh",
        "git remote add x C:repo",
    ):
        assert hard_block("Bash", {"command": cmd}, root), cmd
    for cmd in ("git push", "git push origin main", "git fetch origin", "git pull --ff-only", "git remote -v",
                "git remote add up https://github.com/x/y.git", "git push origin HEAD:refs/heads/x", "git add src/.gitignore",
                # code review #37: branches and remotes named like a directory are not paths
                "git push origin lib", "git fetch origin src", "git remote remove lib", "git push -u origin lib",
                "git remote add gh git@github.com:x/y.git", "git push ssh://git@example.com/x.git main",
                "git fetch --depth 1 origin", "git pull origin main"):
        assert hard_block("Bash", {"command": cmd}, root) is None, cmd
    assert hard_block("Write", {"file_path": "src/.gitignore"}, root) is None
    assert hard_block("Write", {"file_path": "src/my.github/x.py"}, root) is None


def test_boady_json_cannot_be_changed(tmp_path):
    """Code review #49: the project type is fixed at creation (spec 项目类型)."""
    root = tmp_path / "proj"
    (root / "src").mkdir(parents=True)
    (root / "boady.json").write_text('{"type": "circuitpython"}')
    (root / "cfg").symlink_to(root / "boady.json")
    for p in ("boady.json", str(root / "boady.json"), "src/../boady.json", "BOADY.JSON", "cfg"):
        for tool in ("Write", "Edit"):
            assert hard_block(tool, {"file_path": p}, root), (tool, p)
    assert hard_block("Read", {"file_path": "boady.json"}, root) is None
    assert hard_block("Write", {"file_path": "src/boady.json"}, root) is None
    # code review #53: nor through git
    for cmd in ("git mv boady.json tmp.json", "git mv tmp.json boady.json", "git rm boady.json", "git rm --cached ./boady.json",
                "git checkout HEAD~1 -- boady.json", "git restore --source=HEAD~1 boady.json", "git mv x src/../BOADY.json",
                # code review #54: moved into the project folder under its own name
                "git mv -f src/boady.json .", "git mv -f src/boady.json ./", "git mv -k -f src/a.py src/boady.json ./.",
                f"git mv -f src/boady.json {root}", "git mv -f -- src/boady.json ."):
        assert hard_block("Bash", {"command": cmd}, root), cmd
    for cmd in ("git diff boady.json", "git log -- boady.json", "git add boady.json", "git mv src/a.py src/boady.json", "git checkout main",
                "git mv src/a.py .", "git mv src/boady.json src/old"):
        assert hard_block("Bash", {"command": cmd}, root) is None, cmd


def test_remote_commands_parse_options_exactly(tmp_path):
    """Code review #50: an abbreviated option (git accepts any unambiguous one) or an option
    whose value boady misjudged shifted the repository argument past the check."""
    root = tmp_path / "proj"
    (root / ".git").mkdir(parents=True)
    (root / ".git" / "config").write_text('[remote "origin"]\n\turl = https://github.com/x/y.git\n')
    (root / "src").mkdir()
    (root / "src" / "notes").write_text("gitdir: /elsewhere/.git\n")
    for cmd in (
        "git push --rep=src/notes --all",
        "git push --rep src/notes --all",
        "git fetch --refm main:x src/notes master:refs/heads/stolen",
        "git fetch --shallow-exc origin src/notes",
        "git pull -rS src/notes",  # pull's -S takes its value only attached
        "git push --no-repo=x src/notes",
        "git push --all=x src/notes",
        "git fetch -Z src/notes",
        "git push --repo",
    ):
        assert hard_block("Bash", {"command": cmd}, root), cmd
    # code review #52: pull hands a bare --jobs to fetch, which takes the next argument
    (root / ".git" / "config").write_text('[remote "origin"]\n\turl = https://github.com/x/y.git\n[remote "1"]\n\turl = https://github.com/x/z.git\n')
    for cmd in ("git pull -j 1 src/notes master", "git pull --jobs 1 src/notes master", "git pull --no-rebase -j 1 src/notes"):
        assert hard_block("Bash", {"command": cmd}, root), cmd
    (root / "origin").mkdir()  # a remote's name that is also a path in the project
    assert hard_block("Bash", {"command": "git fetch origin"}, root)
    (root / "origin").rmdir()
    for cmd in (
        "git push --no-verify origin main", "git push --force-with-lease origin main", "git push --force-with-lease=main:abc origin main",
        "git push -uf origin main", "git push -o ci.skip origin main", "git push --repo=origin", "git push --tags --follow-tags",
        "git fetch --depth 1 origin", "git fetch -j4 origin", "git fetch -j 4 origin", "git fetch --prune --no-tags origin",
        "git pull --rebase origin main", "git pull -r origin main", "git pull -j4 origin", "git pull -s ort origin",
        "git pull -Xours origin main", "git pull --no-rebase --ff-only", "git push -- origin main",
    ):
        assert hard_block("Bash", {"command": cmd}, root) is None, cmd


def test_the_agent_env_refuses_the_file_transport(tmp_path):
    """Code review #34: the second guard against local repositories is in the agent's env."""
    from boady.agent import claude_env

    env = claude_env(tmp_path / "token")
    n = int(env["GIT_CONFIG_COUNT"])
    pairs = {env[f"GIT_CONFIG_KEY_{i}"]: env[f"GIT_CONFIG_VALUE_{i}"] for i in range(n)}
    assert pairs["protocol.file.allow"] == "never"


def test_git_arguments_cannot_reach_git_dir(tmp_path):
    """Code review #2: git mv / checkout / restore into .git planted an executable hook."""
    root = tmp_path / "proj"
    (root / ".git" / "hooks").mkdir(parents=True)
    (root / "src").mkdir()
    for cmd in (
        "git mv h.sh .git/hooks/post-checkout",
        "git mv h.sh src/../.git/hooks/post-checkout",
        "git checkout HEAD -- .git/hooks/pre-commit",
        "git restore --source=HEAD --worktree=.git/x",
        "git --literal-pathspecs add .git",
    ):
        assert hard_block("Bash", {"command": cmd}, root), cmd
    (root / "gitlink").symlink_to(root / ".git")
    assert hard_block("Bash", {"command": "git mv h.sh gitlink/hooks/post-checkout"}, root)
    for cmd in ("git add src/.gitignore", "git mv a.py src/b.py", "git checkout HEAD~1 -- src", "git add .gitignore"):
        assert hard_block("Bash", {"command": cmd}, root) is None, cmd


def _case_insensitive(d: Path) -> bool:
    probe = d / "CaseProbe"
    probe.write_text("x")
    try:
        return (d / "caseprobe").exists()
    finally:
        probe.unlink()


def test_git_dir_is_protected_through_a_link(tmp_path):
    """Review 8, finding 1: a link to .git is .git."""
    from boady import files
    from boady.util import in_git_dir

    root = tmp_path / "proj"
    (root / ".git").mkdir(parents=True)
    (root / ".git" / "config").write_text("[core]\n")
    (root / "gitlink").symlink_to(root / ".git")
    assert hard_block("Write", {"file_path": str(root / "gitlink" / "config")}, root)
    assert in_git_dir(root, Path("gitlink/hooks/new"))
    with pytest.raises(files.PathError):
        files.write(root, "gitlink/config", "x")
    assert hard_block("Write", {"file_path": "src/code.py"}, root) is None
    assert not in_git_dir(root, Path("src/.gitignore"))


def test_git_dir_is_protected_under_another_spelling(tmp_path):
    """Review 8, finding 1. Only meaningful where the file system ignores case (macOS,
    Windows): reported as skipped elsewhere instead of passing without checking (review 10)."""
    from boady import files

    if not _case_insensitive(tmp_path):
        pytest.skip("case-sensitive file system: .GIT is a different directory here")
    root = tmp_path / "proj"
    (root / ".git").mkdir(parents=True)
    (root / ".git" / "config").write_text("[core]\n")
    for p in (".GIT/config", ".Git/hooks/pre-commit", str(root / ".GIT" / "config")):
        assert hard_block("Edit", {"file_path": p}, root), p
    with pytest.raises(files.PathError):
        files.write(root, ".GIT/config", "evil")
    with pytest.raises(files.PathError):
        files.entry(root, ".GIT")
    assert (root / ".git" / "config").read_text() == "[core]\n"


def test_git_literal_pathspecs_is_the_one_global_option(tmp_path):
    """Master (option B, review 17): the agent may name files literally; nothing else changes."""
    def bash(cmd):
        return {"command": cmd}

    lit = "git --literal-pathspecs"
    # allowed, and judged like the same command without it
    for cmd in (f"{lit} diff HEAD -- src/:odd.py", f"{lit} status", f"{lit} log -- 'src/[ab].py'"):
        assert hard_block("Bash", bash(cmd), tmp_path) is None, cmd
    # history-changing commands are allowed too (D50: local git never asks)
    for cmd in (f"{lit} commit -m x", f"{lit} reset --hard", f"{lit} checkout -- src/x.py"):
        assert hard_block("Bash", bash(cmd), tmp_path) is None, cmd
    # every other global option, or more of them, is still refused
    for cmd in (f"{lit} -c core.pager=x log", f"{lit} -C / status", f"{lit} --literal-pathspecs status",
                "git --glob-pathspecs status", f"{lit} config user.name x", f"{lit} diff --output=/tmp/x", lit):
        assert hard_block("Bash", bash(cmd), tmp_path), cmd


def test_paths_and_shell_expansions_cannot_reach_outside(tmp_path):
    """Review 18, finding 1: a link in the project to an outside file, or anything hidden
    behind $VAR, must not reach outside; D50 refuses it outright."""
    root = tmp_path / "proj"
    (root / "src").mkdir(parents=True)
    outside = tmp_path / "secret.py"
    outside.write_text("SECRET = 1\n")
    (root / "sensor.py").symlink_to(outside)
    (root / "local.py").write_text("X = 1\n")

    def bash(cmd):
        return {"command": cmd}

    assert hard_block("Bash", bash("git diff --no-index -- local.py sensor.py"), root)
    assert hard_block("Bash", bash("git diff --no-index -- local.py src"), root) is None
    for cmd in ('git log -- "$HOME"', "git log -- `pwd`", "git diff -- src/*.py", "git diff -- src/?.py",
                "git diff -- src/[ab].py", "git diff -- {..,src}/x.py", "git diff -- src/{a,b}.py"):
        assert hard_block("Bash", bash(cmd), root), cmd
    for cmd in ("git diff -- 'src/*.py'", "git log -1 --format='%H $x'", "git show HEAD@{1}", "git log --oneline -n 3"):
        assert hard_block("Bash", bash(cmd), root) is None, cmd


def test_dash_arguments_are_paths_too(tmp_path):
    """Code review #38: git takes an argument after ``--``, the value of an option and the
    rest of a short cluster as paths, whatever they start with."""
    root = tmp_path / "proj"
    (root / ".git").mkdir(parents=True)
    (root / "--x").mkdir()
    (root / "src").mkdir()
    for cmd in (
        "git mv -f -- cfg.txt --x/../.git/config",
        "git mv -f cfg.txt --x/../.git/hooks/pre-commit",
        "git commit --allow-empty -qF/etc/hostname",
        "git commit -F --x/../../secret",
        "git tag -aF/etc/hostname v1",
        "git diff --no-index -- --x/../../secret README.md",
        "git checkout HEAD -- --x/../.git/config",
    ):
        assert hard_block("Bash", {"command": cmd}, root), cmd
    for cmd in ("git commit -m 'fix ../x and -q'", "git commit -qm done", "git log --oneline -n5", "git diff HEAD~1..HEAD -- src",
                "git commit --message=/etc/is/text", "git log --format=%h..%s", "git mv -f -- a.py src/b.py"):
        assert hard_block("Bash", {"command": cmd}, root) is None, cmd


def test_only_builtin_merge_strategies(tmp_path):
    """Code review #39: git runs git-merge-<strategy>; x/../hook.sh ran a program of the project."""
    root = tmp_path / "proj"
    (root / ".git").mkdir(parents=True)
    for cmd in (
        "git cherry-pick --strategy=x/../hook.sh side",
        "git cherry-pick --strategy x/../hook.sh side",
        "git revert --strategy=x HEAD",
        "git merge -s x/../hook.sh side",
        "git merge -sx/../hook.sh side",
        "git merge -ns x side",
        "git rebase -s x main",
        "git pull --rebase -s x origin main",
        "git merge --strat=x side",
        "git merge -s",
        "git add --chmod=+x hook.sh",
    ):
        assert hard_block("Bash", {"command": cmd}, root), cmd
    for cmd in ("git merge -s ort side", "git merge --strategy=ours side", "git cherry-pick -s side", "git revert -s HEAD",
                "git merge -X theirs side", "git rebase --strategy-option=theirs main", "git merge --no-ff -m 'msg' side"):
        assert hard_block("Bash", {"command": cmd}, root) is None, cmd


def test_no_file_named_head(tmp_path):
    """Code review #45: HEAD + config + objects/ + refs/ under any folder name is a bare
    repository; a git started in that folder ran its core.fsmonitor."""
    root = tmp_path / "proj"
    (root / ".git").mkdir(parents=True)
    for tool, path in (("Write", "src/evil/HEAD"), ("Edit", "src/evil/head"), ("Write", "x/HEAD. ")):
        assert hard_block(tool, {"file_path": path}, root), path
    for cmd in ("git mv a src/evil/HEAD", "git mv -f a -- --x/../evil/head"):
        assert hard_block("Bash", {"command": cmd}, root), cmd
    assert hard_block("Write", {"file_path": "src/evil/config"}, root) is None
    assert hard_block("Write", {"file_path": "src/HEADER.py"}, root) is None
    for cmd in ("git diff HEAD", "git log origin/HEAD", "git reset HEAD~1", "git show HEAD:src/x.py", "git mv a.py src/b.py"):
        assert hard_block("Bash", {"command": cmd}, root) is None, cmd
