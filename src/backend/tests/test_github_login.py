"""GitHub login from the frontend: ``gh auth login --web`` device flow, then ``gh auth setup-git``."""

import asyncio
import sys
import textwrap

import pytest

from boady import github_login
from test_server import connect, env  # noqa: F401  (fixture reuse)


@pytest.fixture
def fake_gh(tmp_path):
    """A stand-in for gh. ``mode`` file: ok | fail | nocode; it waits for ``go`` before finishing."""
    script = tmp_path / "gh.py"
    log = tmp_path / "calls.txt"
    go = tmp_path / "go"
    mode = tmp_path / "mode"
    mode.write_text("ok")
    script.write_text(textwrap.dedent(f"""
        import os, sys, time
        args = sys.argv[1:]
        open({str(log)!r}, "a").write(" ".join(args) + "\\n")
        m = open({str(mode)!r}).read()
        if args[:2] == ["auth", "setup-git"]:
            sys.exit(0)
        assert not os.isatty(0)  # no terminal: gh must not prompt
        if m == "nocode":
            print("error connecting to github.com", file=sys.stderr)
            sys.exit(1)
        print("! First copy your one-time code: AB12-CD34", file=sys.stderr, flush=True)
        print("Open this URL to continue in your web browser: https://github.com/login/device", file=sys.stderr, flush=True)
        while not os.path.exists({str(go)!r}):
            time.sleep(0.02)
        if m == "fail":
            print("authentication failed: expired", file=sys.stderr)
            sys.exit(1)
        print("✓ Logged in as someone", file=sys.stderr)
    """))
    return {"cmd": [sys.executable, str(script)], "log": log, "go": go, "mode": mode}


async def _results(fake):
    got: list = []
    done = asyncio.Event()

    async def cb(err):
        got.append(err)
        done.set()

    return got, done, cb


async def test_device_flow_shows_the_code_then_sets_up_git(fake_gh):
    got, done, cb = await _results(fake_gh)
    flow = github_login.DeviceFlow(fake_gh["cmd"], cb)
    shown = await flow.start(timeout=10)
    assert shown == {"code": "AB12-CD34", "url": "https://github.com/login/device"}
    assert not done.is_set()  # still waiting for the user
    fake_gh["go"].touch()
    await asyncio.wait_for(done.wait(), 10)
    assert got == [None]
    calls = fake_gh["log"].read_text().splitlines()
    assert calls[0] == "auth login --web --hostname github.com --git-protocol https"
    assert calls[1] == "auth setup-git"


async def test_device_flow_reports_a_failed_login_and_skips_setup_git(fake_gh):
    fake_gh["mode"].write_text("fail")
    got, done, cb = await _results(fake_gh)
    flow = github_login.DeviceFlow(fake_gh["cmd"], cb)
    await flow.start(timeout=10)
    fake_gh["go"].touch()
    await asyncio.wait_for(done.wait(), 10)
    assert got == ["gh_failed: authentication failed: expired"]
    assert "setup-git" not in fake_gh["log"].read_text()


async def test_device_flow_without_a_code_fails_at_start(fake_gh):
    fake_gh["mode"].write_text("nocode")
    got, _done, cb = await _results(fake_gh)
    with pytest.raises(github_login.GithubLoginError, match="gh_failed: error connecting"):
        await github_login.DeviceFlow(fake_gh["cmd"], cb).start(timeout=10)
    assert got == []


async def test_cancelled_flow_reports_nothing(fake_gh):
    got, _done, cb = await _results(fake_gh)
    flow = github_login.DeviceFlow(fake_gh["cmd"], cb)
    await flow.start(timeout=10)
    flow.cancel()
    await asyncio.wait_for(flow.proc.wait(), 10)
    await asyncio.sleep(0.1)
    assert got == []


async def test_github_login_through_the_websocket(env, fake_gh, monkeypatch):
    app, client = env
    monkeypatch.setattr(github_login, "gh_command", lambda: fake_gh["cmd"])
    ws = await connect(client, app.token)
    r = await ws.action("github.start", {}, "g1")
    assert r["ok"] and r["result"]["code"] == "AB12-CD34"
    st = await ws.wait(lambda m: m["type"] == "state" and (m["auth"].get("github_login") or {}).get("status") == "waiting", timeout=10)
    assert st["auth"]["github_login"]["url"] == "https://github.com/login/device"
    fake_gh["go"].touch()
    await ws.wait(lambda m: m["type"] == "state" and (m["auth"].get("github_login") or {}).get("status") == "done", timeout=10)
    assert "auth setup-git" in fake_gh["log"].read_text()


async def test_github_login_without_gh(env, monkeypatch):
    app, client = env
    monkeypatch.setattr(github_login, "gh_command", lambda: None)
    ws = await connect(client, app.token)
    r = await ws.action("github.start", {}, "g2")
    assert not r["ok"] and r["error"].startswith("gh_missing")
