"""MCP tool shells, the app's board checks and WebSocket actions not covered elsewhere (review 7)."""

import asyncio
import json
import shutil
import subprocess

import pytest

from boady.hardware import DeviceState
from test_device_flow import BOARD, attach_real, board, project_on_real_board  # noqa: F401  (fixture reuse)
from test_libraries import fake_circup  # noqa: F401
from test_server import attach_virtual, board_and_project, connect, env  # noqa: F401

BOOT_OUT = b"Adafruit CircuitPython 9.2.1 on 2024-11-20; Pico with rp2040\r\nBoard ID:raspberry_pi_pico\r\n"


def body(res):
    return json.loads(res["content"][0]["text"])


async def call(ws, tool, args):
    """Run a tool while the fake frontend answers its board requests."""
    task = asyncio.create_task(tool(args))
    while not task.done():
        try:
            ws.inbox.append(await ws.recv(timeout=0.05))
        except Exception:
            pass
    return body(await task)


def set_device(app, **kw):
    d = DeviceState(attached=True)
    d.ports = ["repl"]
    for k, v in kw.items():
        setattr(d, k, v)
    app.bridge.device = d


async def test_write_repl_refuses_a_board_the_project_must_not_use(env, tool_handlers):
    """D34/D35: the agent's REPL writes go through the board check (app.board_error)."""
    app, client = env
    ws = await connect(client, app.token)
    await board_and_project(ws, "cp")
    tools = tool_handlers(app.tool_ctx)
    cases = [
        ({"uid": None}, "not been identified"),
        ({"uid": "U1", "runtime": "micropython"}, "runtime_mismatch"),
        ({"uid": "U1", "runtime": "circuitpython"}, "board_other_project"),
    ]
    ws.board = None
    for dev, err in cases:
        set_device(app, **dev)
        for name in ("write_repl", "write_data"):
            res = await tools[name]({"data": "\\x04"})
            assert res.get("is_error") and err in body(res)["error"], (dev, name, res)
    assert not [m for m in ws.inbox if m.get("type") == "hw.request"]  # nothing reached the board


async def test_tool_shells_turn_errors_into_tool_errors(env, tool_handlers):
    app, client = env
    await connect(client, app.token)
    tools = tool_handlers(app.tool_ctx)
    for name in ("install_library", "list_libraries"):
        assert body(await tools[name]({"names": ["x"]}))["error"] == "No project is open."
    for name in ("sync_to_device", "refresh_from_device", "device_diff", "discard_changes"):
        assert body(await tools[name]({}))["error"] == "No project is open.", name
    res = await tools["read_data"]({})
    assert "not connected" in body(res)["error"].lower() or "No data serial port" in body(res)["error"]


async def test_discard_tool_checks_paths_and_spellings(env, board, tool_handlers):
    """Review 13, finding 2: an NFD name must not reach the uncommitted NFC file."""
    nfc, nfd = "café.py", "café.py"
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"x", nfd: b"board"})
    (app.project.path / "src" / nfc).write_text("uncommitted local edit")
    tools = tool_handlers(app.tool_ctx)
    res = await tools["discard_changes"]({"paths": [nfd]})
    assert res.get("is_error") and "different spelling" in body(res)["error"]
    assert (app.project.path / "src" / nfc).read_text() == "uncommitted local edit"
    res = await tools["discard_changes"]({"paths": ["../x"]})
    assert res.get("is_error") and "plain src-relative" in body(res)["error"]
    res = await tools["device_diff"]({})
    assert {e["path"] for e in body(res)["unsaved"]} >= {nfc, nfd}


async def test_tools_save_refresh_and_report_the_channel(env, board, tool_handlers):
    """Review 10, prompt 3: over the drive the program keeps running; over serial it is stopped."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"x"})
    tools = tool_handlers(app.tool_ctx)
    for channel, stopped in (("msc", False), ("serial", True)):
        orig = ws._answer
        ws._answer = lambda req, ch=channel, o=orig: {**o(req), "channel": ch} if req["op"] == "fs.read_all" else o(req)
        out = await call(ws, tools["refresh_from_device"], {})
        ws._answer = orig
        assert out["channel"] == channel and out["program_stopped"] is stopped, out
    (app.project.path / "src" / "code.py").write_text("new")
    out = await call(ws, tools["sync_to_device"], {"paths": ["code.py"]})
    assert out["written"] == ["code.py"] and ws.board["code.py"] == b"new"


async def test_unsupported_runtime_is_reported(env):
    app, client = env
    await connect(client, app.token)
    set_device(app, uid="U9", runtime="other")
    await app.project_for_device()
    assert app.bridge.device.error == "unsupported_runtime: other"


async def test_project_ready_reports_start_and_refresh_failures(env, monkeypatch):
    app, client = env
    ws = await connect(client, app.token)
    await board_and_project(ws)

    async def broken_connect():
        raise RuntimeError("no cli")

    monkeypatch.setattr(app.session, "connect", broken_connect)
    ws.board = None
    app.bridge.device = DeviceState()  # no device: the refresh fails too
    await app.project_ready()
    item = await ws.wait(lambda m: m.get("kind") == "item" and "refresh_failed" in m["item"]["text"])
    assert item["item"]["text"].startswith("refresh_failed: ")
    assert any("Claude Code could not start: no cli" in i.get("text", "") for i in app.session.items)


async def test_library_and_git_actions_over_the_websocket(env, fake_circup, monkeypatch):
    orig_which = shutil.which
    app, client = env
    ws = await connect(client, app.token)
    await board_and_project(ws, "libs", files={"boot_out.txt": BOOT_OUT})
    r = await ws.action("lib.list", {}, "l")
    assert r["ok"] and r["result"]["libraries"][0]["name"] == "adafruit_bme280"
    assert "--cpy-version 9.2.1 --board-id raspberry_pi_pico" in fake_circup.read_text()
    assert (await ws.action("lib.search", {"query": "bme"}, "s"))["result"]["results"] == ["adafruit_bme280"]
    for name, params in (("lib.install", {"names": ["adafruit_bme280"]}), ("lib.update", {}), ("lib.uninstall", {"names": ["adafruit_bme280"]})):
        r = await ws.action(name, params, name)
        assert r["ok"] and r["result"]["output"].startswith("ok"), (name, r)
    assert not (await ws.action("lib.nope", {}, "n"))["ok"]
    src = app.project.path / "src"
    (src / "code.py").write_text("edited")
    r = await ws.action("git.commit_push", {"message": "edit"}, "c")
    assert r["ok"] and r["result"]["hash"] and not r["result"]["pushed"]
    r = await ws.action("git.publish", {}, "pub")
    assert not r["ok"] and "fake gh: not logged in" in r["error"]  # nothing created
    monkeypatch.setattr(shutil, "which", lambda name, *a, **k: None if name == "gh" else orig_which(name, *a, **k))
    r = await ws.action("git.publish", {}, "pub2")
    assert not r["ok"] and r["error"].startswith("gh_missing")


async def test_clone_action_opens_the_cloned_project(env, tmp_path):
    app, client = env
    ws = await connect(client, app.token)
    origin = tmp_path / "origin"
    (origin / "src").mkdir(parents=True)
    (origin / "src" / "main.py").write_text("print(1)\n")
    (origin / "boady.json").write_text(json.dumps({"type": "micropython"}))
    for cmd in (["git", "init", "-q", "-b", "main"], ["git", "add", "-A"], ["git", "commit", "-qm", "init"]):
        subprocess.run(cmd, cwd=origin, check=True)
    await attach_virtual(ws, {"main.py": b"print(1)\n"}, runtime="micropython")
    await ws.wait(lambda m: m["type"] == "project.select_required")
    r = await ws.action("project.clone", {"url": str(origin)}, "c")
    assert r["ok"] and r["result"]["project"]["type"] == "micropython" and r["result"]["project"]["initial_sync_pending"]
    assert app.project.name == "origin" and (app.project.path / "src" / "main.py").exists()
    st = await ws.wait(lambda m: m["type"] == "state" and m["board"]["complete"])
    assert st["board"]["status"] == []  # board and clone already agree


async def test_library_tools_succeed_for_the_agent(env, fake_circup, tool_handlers):
    app, client = env
    ws = await connect(client, app.token)
    await board_and_project(ws, "libtools", files={"boot_out.txt": BOOT_OUT})
    tools = tool_handlers(app.tool_ctx)
    res = await tools["install_library"]({"names": ["adafruit_bme280"]})
    assert not res.get("is_error") and body(res)["output"].startswith("ok")
    assert "install adafruit_bme280" in fake_circup.read_text()
    libs = body(await tools["list_libraries"]({}))
    assert libs[0]["name"] == "adafruit_bme280" and libs[0]["outdated"] is True


async def test_an_old_projects_state_never_overtakes_the_new_one(env, monkeypatch):
    """Review 13, finding 1: A's slow git status, then B opened: states went out B, A."""
    from boady import app as app_mod

    app, client = env
    ws = await connect(client, app.token)
    a = await board_and_project(ws, "a", rid="1")
    b = (await ws.action("project.create", {"name": "b"}, "2"))["result"]["project"]["id"]
    await ws.action("project.select", {"id": a}, "3")
    real = app_mod.gitops.status
    gate = asyncio.Event()

    async def slow_for_a(root):
        if root.name == "a":
            await gate.wait()
        return await real(root)

    monkeypatch.setattr(app_mod.gitops, "status", slow_for_a)
    slow = asyncio.create_task(app.push_state())  # A's state, stuck in git status
    await asyncio.sleep(0.05)
    ws.inbox = [m for m in ws.inbox if m.get("type") != "state"]
    await ws.action("project.select", {"id": b}, "4")
    gate.set()
    await slow
    await ws.action("state.refresh", {}, "5")
    for _ in range(3):
        try:
            ws.inbox.append(await ws.recv(timeout=0.2))
        except Exception:
            break
    ids = [(m["project"] or {}).get("id") for m in ws.inbox if m.get("type") == "state"]
    assert ids and set(ids) == {b}, ids

    # a write meant for A (the page still showed A) must not land in B
    r = await ws.action("file.write", {"path": "src/code.py", "text": "for A", "project": a}, "6")
    assert not r["ok"] and r["error"] == "project_changed"
    assert (app.project.path / "src" / "code.py").read_text() != "for A"
    assert (await ws.action("file.write", {"path": "src/code.py", "text": "for B", "project": b}, "7"))["ok"]
    r = await ws.action("board.save", {"project": a}, "8")
    assert not r["ok"] and r["error"] == "project_changed"


async def test_login_actions(env, monkeypatch):
    from boady import login

    app, client = env
    ws = await connect(client, app.token)
    r = await ws.action("login.token", {"token": "nope"}, "t1")
    assert not r["ok"] and "invalid_token" in r["error"]
    calls = {}

    async def fake_status(token_file):
        calls["file"] = token_file.read_text().strip() if token_file.exists() else None
        return {"logged_in": token_file.exists(), "method": "oauth_token", "token_file": token_file.exists()}

    monkeypatch.setattr(login, "status", fake_status)
    tok = "sk-ant-oat01-" + "a" * 40
    r = await ws.action("login.token", {"token": tok}, "t2")
    assert r["ok"] and r["result"]["claude"]["logged_in"] and calls["file"] == tok
    assert oct(app.paths.claude_token_file.stat().st_mode & 0o777) == "0o600"
    st = await ws.wait(lambda m: m["type"] == "state" and (m["auth"]["claude"] or {}).get("logged_in"))
    assert st["auth"]["claude"]["logged_in"] is True
    r = await ws.action("login.code", {"code": "x"}, "t3")
    assert not r["ok"] and "not_started" in r["error"]


async def test_login_status_is_checked_again_while_logged_out(env, monkeypatch):
    """Code review #7: a login made outside boady counts at the next page load or on
    "check again"; once logged in, a page load does not run the CLI again."""
    from boady import login

    app, client = env
    state = {"logged_in": False, "calls": 0}

    async def fake_status(token_file):
        state["calls"] += 1
        return {"logged_in": state["logged_in"], "method": None, "token_file": False}

    monkeypatch.setattr(login, "status", fake_status)
    app._auth_checked = False

    async def load():
        ws = await connect(client, app.token)
        await ws.wait(lambda m: m["type"] == "state")
        return ws

    ws = await load()
    assert state["calls"] == 1
    state["logged_in"] = True  # e.g. `claude /login` in a terminal
    ws = await load()
    assert state["calls"] == 2 and app.auth_status["claude"]["logged_in"]
    ws = await load()
    assert state["calls"] == 2
    state["logged_in"] = False
    r = await ws.action("login.status", {}, "s1")
    assert r["ok"] and r["result"]["claude"]["logged_in"] is False and state["calls"] == 3


async def test_a_second_message_leaves_the_running_turn_alone(env, fake_client):
    """Code review #42: a message sent before turn_start reached the page made the running
    turn fail (start_failed) and disconnected its client."""

    app, client = env
    ws = await connect(client, app.token)
    await board_and_project(ws, files={"code.py": b"x\n"})
    await ws.send({"type": "user_message", "text": "first"})
    await ws.send({"type": "user_message", "text": "second"})
    note = await ws.wait(lambda m: m.get("type") == "agent_event" and m.get("kind") == "item" and m["item"].get("text") == "agent_busy", timeout=5)
    assert note
    c = fake_client.instances[-1]
    assert c.queries == ["first"] and c.connected and app.session.running and app.session.client is c
    assert not any(m.get("kind") == "turn_end" for m in ws.inbox if m.get("type") == "agent_event")


async def test_stop_withdraws_the_turns_board_requests_only(env, tool_handlers):
    """Code review #43: Stop cancelled every pending board request, the user's own save
    from the Files tab included; now only those made by the agent's tools."""
    app, client = env
    ws = await connect(client, app.token)
    await board_and_project(ws, files={"code.py": b"x\n"})
    ws.board = None  # answer by hand
    (app.project.path / "src" / "code.py").write_text("y\n")
    # the user's save, pending: Stop leaves it alone
    await ws.send({"type": "action", "id": "s1", "action": "board.save", "params": {}})
    user_req = await ws.wait(lambda m: m.get("type") == "hw.request" and m["op"] == "fs.apply")
    await ws.send({"type": "interrupt"})
    await asyncio.sleep(0.1)
    await ws.send({"type": "hw.response", "id": user_req["id"], "ok": True, "result": {"written": ["code.py"], "deleted": []}})
    res = await ws.wait(lambda m: m.get("type") == "action.result" and m["id"] == "s1")
    assert res["ok"] and app.mirror().meta()["complete"] is True
    assert not any(m.get("type") == "hw.cancel" for m in ws.inbox)
    # the agent's read, pending: Stop withdraws it
    tools = tool_handlers(app.tool_ctx)
    agent = asyncio.create_task(tools["refresh_from_device"]({}))
    agent_req = await ws.wait(lambda m: m.get("type") == "hw.request" and m["op"] == "fs.read_all")
    await ws.send({"type": "interrupt"})
    cancel = await ws.wait(lambda m: m.get("type") == "hw.cancel")
    assert cancel["ids"] == [agent_req["id"]]
    assert (await agent).get("is_error")


async def test_stop_also_ends_agent_calls_queued_or_still_running(env, tool_handlers):
    """Code review #47: an agent save queued behind the user's save (mirror lock) when Stop
    came ran afterwards; so did any board request a tool made after Stop."""
    app, client = env
    ws = await connect(client, app.token)
    await board_and_project(ws, files={"code.py": b"x\n"})
    ws.board = None
    (app.project.path / "src" / "code.py").write_text("y\n")
    tools = tool_handlers(app.tool_ctx)
    await ws.send({"type": "action", "id": "s1", "action": "board.save", "params": {}})
    user_req = await ws.wait(lambda m: m.get("type") == "hw.request" and m["op"] == "fs.apply")
    agent = asyncio.create_task(tools["sync_to_device"]({}))
    await asyncio.sleep(0.1)  # queued behind the user's save
    await ws.send({"type": "interrupt"})
    await asyncio.sleep(0.1)
    await ws.send({"type": "hw.response", "id": user_req["id"], "ok": True, "result": {"written": ["code.py"], "deleted": []}})
    assert (await ws.wait(lambda m: m.get("type") == "action.result" and m["id"] == "s1"))["ok"]
    res = await agent
    assert res.get("is_error") and "Interrupted" in res["content"][0]["text"]
    assert not any(m.get("type") == "hw.request" for m in ws.inbox)
    assert app.mirror().meta()["complete"] is True
    # a tool started after Stop works as usual
    (app.project.path / "src" / "code.py").write_text("z\n")
    later = asyncio.create_task(tools["sync_to_device"]({}))
    req = await ws.wait(lambda m: m.get("type") == "hw.request" and m["op"] == "fs.apply")
    await ws.send({"type": "hw.response", "id": req["id"], "ok": True, "result": {"written": ["code.py"], "deleted": []}})
    assert not (await later).get("is_error")


@pytest.mark.parametrize("a_connect", ["connects late", "fails", "old client goes slowly"])
async def test_a_message_for_a_project_closed_while_claude_connects_never_runs(env, fake_client, a_connect):
    """Review 2026-12-05 #5: a message to A restarted A's Claude Code; B opened meanwhile
    (an action already on its way: the reviewer cloned B); A's client then connected and ran
    the message, its answer in B's chat and out of reach of Stop."""
    app, client = env
    ws = await connect(client, app.token)
    a = await board_and_project(ws, "a", rid="1")
    b = (await ws.action("project.create", {"name": "b"}, "2"))["result"]["project"]["id"]
    await ws.action("project.select", {"id": a}, "3")
    session_a = app.session
    for _ in range(100):  # A's Claude Code is up (opening A connects it in the background)
        if session_a.client is not None:
            break
        await asyncio.sleep(0.02)
    assert session_a.client is not None
    session_a.env = {"CLAUDE_CODE_OAUTH_TOKEN": "new"}  # the next message restarts it

    async def pump():  # the page keeps reading (heartbeat, board requests) all along
        while True:
            try:
                m = await ws.recv(timeout=0.1)
            except asyncio.CancelledError:
                raise
            except Exception:
                await asyncio.sleep(0.01)
                continue
            if m["type"] in ("_CLOSE", "_CLOSING", "_CLOSED", "_ERROR"):
                return
            ws.inbox.append(m)

    pumping = asyncio.create_task(pump())
    gate = asyncio.Event()
    if a_connect == "old client goes slowly":  # B opens while A's old client disconnects (#6)
        fake_client.disconnect_hold = gate
    else:
        fake_client.hold = gate
    if a_connect == "fails":  # its failure is A's: B's chat and B's Claude Code stay as they are
        fake_client.held_fails = "cli crashed"
    await ws.send({"type": "user_message", "text": "for A"})
    held = lambda: fake_client.hold is None and fake_client.disconnect_hold is None  # noqa: E731
    for _ in range(100):  # the message's restart is what is being held
        if held() and session_a._starting:
            break
        await asyncio.sleep(0.01)
    assert held() and session_a._starting
    late = fake_client.instances[-1]
    # actions run next to the message, as the server runs them; opening B reads the board,
    # whose answer the server reads after the message (one at a time), as in the app
    selecting = asyncio.create_task(app.handle({"type": "action", "id": "4", "action": "project.select", "params": {"id": b}}, app.conn))
    for _ in range(200):
        if app.project and app.project.id == b:
            break
        await asyncio.sleep(0.01)
    assert app.project.id == b and app.session is not session_a
    gate.set()  # A's client connects only now
    await asyncio.wait_for(selecting, 10)
    for _ in range(100):  # the message has run its course
        if not session_a._starting:
            break
        await asyncio.sleep(0.01)
    await asyncio.sleep(0.2)
    pumping.cancel()
    assert app.conn is not None  # the page stayed connected: nothing cancelled the message
    assert not session_a._starting
    assert late.queries == [] and not late.connected and session_a.client is None
    assert all(c.queries == [] for c in fake_client.instances)
    events = [m for m in ws.inbox if m.get("type") == "agent_event"]
    assert not any(m.get("kind") == "item" and m["item"].get("text") == "for A" for m in events)
    assert not any(m.get("kind") in ("turn_start", "turn_end") for m in events)
    assert not any("could not start" in str(m.get("item", {}).get("text", "")) for m in events)
    assert app.session.project.id == b and not app.session.running
    assert app.session.client is not None and app.session.client.connected


async def test_opening_a_project_closed_while_claude_connects_says_nothing_in_the_next_one(env, fake_client):
    """Review 2026-12-05 #6: A's start went stale (B opened while it connected): no
    "could not start" in B's chat, and A's start does not go on to read the board for B."""
    app, client = env
    ws = await connect(client, app.token)
    a = await board_and_project(ws, "a", rid="1")
    b = (await ws.action("project.create", {"name": "b"}, "2"))["result"]["project"]["id"]
    await ws.action("project.select", {"id": a}, "3")
    session_a = app.session
    for _ in range(100):
        if session_a.client is not None:
            break
        await asyncio.sleep(0.02)
    session_a.env = {"CLAUDE_CODE_OAUTH_TOKEN": "new"}  # the next start restarts Claude Code
    gate = fake_client.hold = asyncio.Event()
    starting_a = asyncio.create_task(app.project_ready())  # A's start, held in its connect
    for _ in range(100):
        if fake_client.hold is None:
            break
        await asyncio.sleep(0.01)
    assert fake_client.hold is None
    selecting = asyncio.create_task(app.handle({"type": "action", "id": "4", "action": "project.select", "params": {"id": b}}, app.conn))
    for _ in range(300):
        if app.project and app.project.id == b:
            break
        try:
            ws.inbox.append(await ws.recv(timeout=0.01))
        except Exception:
            pass
    assert app.project.id == b
    reads = len(ws.hw_log)
    gate.set()
    while not (starting_a.done() and selecting.done()):  # the page answers the board meanwhile
        try:
            ws.inbox.append(await ws.recv(timeout=0.05))
        except Exception:
            pass
    await asyncio.sleep(0.1)
    for _ in range(5):
        try:
            ws.inbox.append(await ws.recv(timeout=0.05))
        except Exception:
            break
    starting_a.result()
    notices = [m["item"].get("text", "") for m in ws.inbox if m.get("type") == "agent_event" and m.get("kind") == "item"]
    assert not any("could not start" in t for t in notices), notices
    assert len([h for h in ws.hw_log[reads:] if h["op"] == "fs.read_all"]) <= 1  # B's own read only
