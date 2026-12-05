"""Real boards: identification, the board -> project flow, and the file workflow
(mirror, save and discard per file) over a real WebSocket (fake Claude + fake frontend)."""

import asyncio
import base64

import pytest
from claude_agent_sdk import ResultMessage

from boady import identify, mcp_tools
from test_server import WS, attach_virtual, connect, env  # noqa: F401  (fixture reuse)

BOARD = {"uid": "4150325537323115", "runtime": "circuitpython"}


def test_parse():
    r = identify.parse("blah\nBOADY_ID uid=4150325537323115 runtime=circuitpython version=9.2.1 mpy=6")
    assert r == {"uid": "4150325537323115", "runtime": "circuitpython", "version": "9.2.1", "mpy_version": 6}
    assert identify.parse("BOADY_ID uid=abcd1234 runtime=micropython version=1.24.0 mpy=none")["mpy_version"] is None
    with pytest.raises(identify.IdentifyError):
        identify.parse("BOADY_ID error=no_prompt")
    with pytest.raises(identify.IdentifyError, match="hit your 5-hour limit"):
        identify.parse("You've hit your 5-hour limit · resets 11:20pm")  # shown to the user, not swallowed
    with pytest.raises(identify.IdentifyError, match="empty answer"):
        identify.parse("")


@pytest.fixture
def board(fake_client):
    async def script(c, text):
        if "Identify" in text:
            line = f"BOADY_ID uid={BOARD['uid']} runtime={BOARD['runtime']} version=9.2.1 mpy=6"
            await c.queue.put(ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="x", result=line))

    fake_client.script = script
    return BOARD


async def attach_real(ws, files=None):
    """A real board (identified by the fake Claude) answering hw requests from ``files``."""
    ws.board = dict(files or {})
    await ws.send({"type": "device.attached", "usb": {"vid": 0x239A, "pid": 0x80F4}, "ports": ["repl", "data"]})
    # the connect flow's CircuitPython filesystem step (D60); kept until identification ends
    await ws.send({"type": "device.update", "fs": "serial"})


async def project_on_real_board(ws, files, name="p1"):
    await attach_real(ws, files)
    await ws.wait(lambda m: m["type"] == "project.select_required", timeout=10)
    res = await ws.action("project.create", {"name": name}, "create-" + name)
    assert res["ok"], res
    return res["result"]["project"]["id"]


def unsaved(app):
    m = app.mirror()
    return {e["path"]: e["status"] for e in m.status(app.project.path / "src")}


async def test_unknown_board(env, board):
    app, client = env
    ws = await connect(client, app.token)
    await attach_real(ws)
    sel = await ws.wait(lambda m: m["type"] == "project.select_required", timeout=10)
    assert sel["reason"] == "unknown_board" and sel["candidates"] is None


async def test_connect_reads_the_board_into_the_mirror_not_src(env, board):
    app, client = env
    ws = await connect(client, app.token)
    files = {"code.py": b"print('board')\n", "boot_out.txt": b"Adafruit CircuitPython 9.2.1 on x; y\nBoard ID:pico\nUID:4150325537323115\n"}
    pid = await project_on_real_board(ws, files)
    p = app.table.get(pid)
    assert p.board_uid == BOARD["uid"] and p.mpy_version == 6 and p.type == "circuitpython"
    assert (p.path / "src" / "code.py").read_text() != "print('board')\n"  # local git untouched
    assert unsaved(app) == {"code.py": "modified", "CIRCUIT.md": "local_only"}  # boot_out.txt never counts
    assert app.mirror().read("code.py") == b"print('board')\n"
    assert app.board_info() == ("9.2.1", "pico")
    assert not any(m["type"] == "permission_request" for m in ws.inbox)


async def test_save_and_discard_per_file(env, board):
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"board code\n", "log.txt": b"data\n", "boot_out.txt": b"x"})
    src = app.project.path / "src"
    (src / "lib").mkdir()
    (src / "lib" / "a.py").write_text("a\n")
    assert unsaved(app) == {"code.py": "modified", "log.txt": "board_only", "CIRCUIT.md": "local_only", "lib/a.py": "local_only"}
    ws.hw_log.clear()
    # save two files: only fs.apply, the board is not read
    r = await ws.action("board.save", {"paths": ["code.py", "lib/a.py"]}, "s1")
    assert r["ok"] and r["result"]["written"] == ["code.py", "lib/a.py"] and r["result"]["deleted"] == []
    assert [h["op"] for h in ws.hw_log] == ["fs.apply"]
    assert ws.board["code.py"] == (src / "code.py").read_bytes()
    assert unsaved(app) == {"log.txt": "board_only", "CIRCUIT.md": "local_only"}
    # discard the board-only log: it comes into local git; the other file stays unsaved
    r = await ws.action("board.discard", {"paths": ["log.txt"]}, "d1")
    assert r["ok"] and (src / "log.txt").read_text() == "data\n"
    assert unsaved(app) == {"CIRCUIT.md": "local_only"}
    # discard a local-only file deletes it locally
    assert (await ws.action("board.discard", {"paths": ["CIRCUIT.md"]}, "d2"))["ok"]
    assert not (src / "CIRCUIT.md").exists() and unsaved(app) == {}
    # boot_out.txt is never saved or discarded
    r = await ws.action("board.save", {"paths": ["boot_out.txt"]}, "s2")
    assert not r["ok"] and "never saved" in r["error"]
    assert not any(m["type"] == "permission_request" for m in ws.inbox)  # user actions never ask


async def test_save_all_deletes_board_only_files(env, board):
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"old.py": b"x", "boot_out.txt": b"b"})
    r = await ws.action("board.save", {}, "all")
    assert r["ok"] and r["result"]["deleted"] == ["old.py"] and r["result"]["unsaved"] == 0
    assert "old.py" not in ws.board and "boot_out.txt" in ws.board


async def test_board_diff_marks_board_as_old_and_local_as_new(env, board):
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"board line\n"})
    (app.project.path / "src" / "code.py").write_text("local line\n")
    r = await ws.action("board.diff", {"path": "code.py"}, "diff")
    d = r["result"]["diff"]
    assert "--- board/code.py" in d and "+++ local/code.py" in d and "-board line" in d and "+local line" in d
    r = await ws.action("board.diff", {}, "list")
    assert {e["path"] for e in r["result"]["unsaved"]} == {"code.py", "CIRCUIT.md"}


async def test_refresh_only_transfers_unknown_files(env, board):
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"same", "log.txt": b"v1"})
    ws.board["log.txt"] = b"v2 written by the program"
    ws.hw_log.clear()
    r = await ws.action("board.refresh", {}, "r")
    assert r["ok"] and r["result"]["program_stopped"] is True
    req = ws.hw_log[0]
    assert req["op"] == "fs.read_all" and set(req["params"]["known"]) == {"code.py", "log.txt"}
    assert app.mirror().read("log.txt") == b"v2 written by the program"


async def test_refresh_keeps_known_files_the_frontend_skipped(env, board, monkeypatch):
    """The frontend may answer `same` for files whose hash matches `known`."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"keep me", "x.py": b"x"})
    orig = ws._answer

    def answer(req):
        if req["op"] == "fs.read_all":
            return {"files": {}, "same": ["code.py"], "channel": "msc"}
        return orig(req)

    ws._answer = answer
    r = await ws.action("board.refresh", {}, "r")
    assert r["ok"] and r["result"]["program_stopped"] is False
    assert app.mirror().files().keys() == {"code.py"} and app.mirror().read("code.py") == b"keep me"


async def test_refresh_rereads_files_whose_stored_copy_is_lost(env, board):
    """Code review #56: a hash in the mirror whose content was lost was still offered as
    known; the board answered `same`, the file dropped out of a mirror marked complete,
    and "don't save" then deleted the local copy."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"keep me", "x.py": b"x"})
    m = app.mirror()
    (m.blobs / m.files()["code.py"]).unlink()
    (m.blobs / m.files()["x.py"]).write_bytes(b"changed on disk")
    ws.hw_log.clear()
    r = await ws.action("board.refresh", {}, "r")
    assert r["ok"] and ws.hw_log[0]["params"]["known"] == {}
    assert m.read("code.py") == b"keep me" and m.read("x.py") == b"x"
    assert "code.py" not in r["result"]["local_only"]


async def test_refresh_fails_when_a_copy_is_lost_while_the_board_is_read(env, board):
    """Code review #56: the board answers `same` for a copy lost meanwhile: the refresh
    fails instead of marking a mirror without that file complete."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"keep me"})
    m = app.mirror()
    orig = ws._answer

    def answer(req):
        if req["op"] == "fs.read_all":
            assert "code.py" in req["params"]["known"]
            (m.blobs / m.files()["code.py"]).unlink()
            return {"files": {}, "same": ["code.py"], "channel": "msc"}
        return orig(req)

    ws._answer = answer
    r = await ws.action("board.refresh", {}, "r")
    assert not r["ok"] and r["error"].startswith("mirror_damaged")
    assert m.files().keys() == {"code.py"}  # the mirror was not replaced without it


async def test_refresh_fails_when_a_copy_is_damaged_while_the_board_is_read(env, board):
    """Review 2026-12-05 #3: a copy still there but with other content is not taken as the
    board's file either."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"keep me"})
    m = app.mirror()
    orig = ws._answer

    def answer(req):
        if req["op"] == "fs.read_all":
            (m.blobs / m.files()["code.py"]).write_bytes(b"garbage")
            return {"files": {}, "same": ["code.py"], "channel": "msc"}
        return orig(req)

    ws._answer = answer
    r = await ws.action("board.refresh", {}, "r")
    assert not r["ok"] and r["error"].startswith("mirror_damaged")


async def test_dont_save_refuses_a_damaged_copy_and_keeps_the_local_file(env, board):
    """Review 2026-12-05 #3: "don't save" wrote a damaged stored copy over the local file
    and reported success."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"board code\n"})
    src = app.project.path / "src"
    (src / "code.py").write_text("mine\n")
    m = app.mirror()
    (m.blobs / m.files()["code.py"]).write_bytes(b"garbage")
    r = await ws.action("board.discard", {"paths": ["code.py"]}, "d")
    assert not r["ok"] and r["error"].startswith("mirror_damaged")
    assert (src / "code.py").read_text() == "mine\n"


async def test_save_refuses_a_mirror_of_another_board(env, board):
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"x"})
    m = app.mirror()
    meta = m.meta()
    m._write_meta(meta["files"], "SOMEONEELSE", True)
    r = await ws.action("board.save", {}, "s")
    assert not r["ok"] and "refresh_needed" in r["error"]


async def test_reconnect_opens_bound_project(env, board):
    app, client = env
    ws = await connect(client, app.token)
    pid = await project_on_real_board(ws, {"code.py": b"x"})
    await ws.send({"type": "device.detached"})
    await ws.wait(lambda m: m["type"] == "state" and not m["device"]["attached"] and m["project"])
    assert app.project.id == pid  # the project stays while the connect screen blocks the app
    await attach_real(ws, ws.board)
    await ws.wait(lambda m: m["type"] == "state" and m["device"].get("uid") == BOARD["uid"], timeout=10)
    await ws.wait(lambda m: m.get("kind") == "item" and m["item"].get("text", "").startswith("mirror_refreshed"), timeout=10)
    assert app.project.id == pid


async def test_multiple_projects_need_selection(env, board):
    app, client = env
    ws = await connect(client, app.token)
    a = await project_on_real_board(ws, {"code.py": b"x"}, "a")
    await ws.send({"type": "device.detached"})
    await attach_virtual(ws, {}, uid="0000000000000007", board_id="v7")
    await ws.wait(lambda m: m["type"] == "project.select_required" and m["uid"] == "0000000000000007")
    b = (await ws.action("project.create", {"name": "b"}, "cb"))["result"]["project"]["id"]
    app.table.update(b, board_uid=BOARD["uid"])  # both projects bound to the real board
    await ws.send({"type": "device.detached"})
    await app.close_project()  # a fresh start of the app
    ws.inbox.clear()
    await attach_real(ws, {"code.py": b"x"})
    sel = await ws.wait(lambda m: m["type"] == "project.select_required", timeout=10)
    assert sel["reason"] == "multiple_projects" and {c["id"] for c in sel["candidates"]} == {a, b}


async def test_runtime_mismatch(env, board):
    """The bound board was flashed with the other runtime: stop, back to the project page."""
    app, client = env
    ws = await connect(client, app.token)
    pid = await project_on_real_board(ws, {"code.py": b"x"})
    app.table.update(pid, type="micropython")
    (app.project.path / "boady.json").write_text('{"type": "micropython"}')
    await ws.send({"type": "device.detached"})
    await attach_real(ws, {"code.py": b"x"})
    sel = await ws.wait(lambda m: m["type"] == "project.select_required", timeout=10)
    assert sel["reason"] == "runtime_mismatch" and sel["expected"] == "micropython"
    assert app.project is None


async def test_identify_failure_reported(env, fake_client):
    async def script(c, text):
        await c.queue.put(ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="x", result="BOADY_ID error=no_prompt"))

    fake_client.script = script
    app, client = env
    ws = await connect(client, app.token)
    await attach_real(ws)
    st = await ws.wait(lambda m: m["type"] == "state" and (m["device"].get("error") or "").startswith("identify_failed"), timeout=10)
    assert "no_prompt" in st["device"]["error"]
    opts = fake_client.instances[-1].options
    assert opts.allowed_tools == ["mcp__boady__read_repl", "mcp__boady__write_repl"] and opts.tools == []


async def test_identification_tools_work_before_the_board_is_known(env, fake_client, monkeypatch):
    """Review 2, finding 1: the identification call really calls write_repl before the board has a UID."""
    built = []
    real = mcp_tools.create_sdk_mcp_server

    def record(name, version, tools):
        built.append({t.name: t for t in tools})
        return real(name, version, tools)

    monkeypatch.setattr(mcp_tools, "create_sdk_mcp_server", record)

    async def script(c, text):
        if "Identify" not in text:
            return
        tools = next(b for b in reversed(built) if set(b) == {"read_repl", "write_repl"})
        res = await tools["write_repl"].handler({"data": "\\x03"})
        line = "BOADY_ID error=write_failed" if res.get("is_error") else "BOADY_ID uid=ABCD1234 runtime=circuitpython version=9 mpy=6"
        await c.queue.put(ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="x", result=line))

    fake_client.script = script
    app, client = env
    ws = await connect(client, app.token)
    await ws.send({"type": "device.attached", "usb": {"vid": 1, "pid": 2}, "ports": ["repl"]})
    req = await ws.wait(lambda m: m["type"] == "hw.request" and m["op"] == "serial.write", timeout=10)
    assert req["params"]["data"] == "\x03"
    await ws.send({"type": "hw.response", "id": req["id"], "ok": True, "result": {}})
    await ws.wait(lambda m: m["type"] == "state" and m["device"].get("uid") == "ABCD1234", timeout=10)


async def test_src_symlink_never_reaches_outside(env, board, tmp_path):
    """Review 2, finding 2: a src symlink must not let a save, discard or library tool reach elsewhere."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"x"})
    outside = tmp_path / "victim"
    outside.mkdir()
    (outside / "keep.txt").write_text("keep")
    src = app.project.path / "src"
    import shutil

    shutil.rmtree(src)
    src.symlink_to(outside)
    for action in ("board.save", "board.discard", "lib.list"):
        r = await ws.action(action, {}, action)
        assert not r["ok"] and "symbolic link" in r["error"], (action, r)
    assert (outside / "keep.txt").read_text() == "keep"


async def test_save_returns_the_repl_cursor_before_the_save(env, board):
    """Review 7, prompt finding 2: after a CircuitPython serial save the frontend sends
    Ctrl-D itself; the agent needs a cursor so an older Traceback is not taken as new."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"A0"})
    ws.board = None  # answer by hand below
    old = b"Traceback (most recent call last):\r\nNameError: old\r\nCode done running.\r\n"
    await ws.send({"type": "serial.data", "port": "repl", "b64": base64.b64encode(old).decode()})
    while app.bridge.buffers["repl"].end < len(old):
        await asyncio.sleep(0.01)
    (app.project.path / "src" / "code.py").write_text("A")
    task = asyncio.create_task(mcp_tools.save_to_device(app.tool_ctx, ["code.py"]))
    apply = await ws.wait(lambda m: m["type"] == "hw.request" and m["op"] == "fs.apply", timeout=10)
    new = b"[boady: sync finished]\r\nsoft reboot\r\nhello\r\nCode done running.\r\n"
    await ws.send({"type": "serial.data", "port": "repl", "b64": base64.b64encode(new).decode()})
    await ws.send({"type": "hw.response", "id": apply["id"], "ok": True, "result": {"written": ["code.py"], "deleted": [], "restarted": True}})
    out = await task
    assert out["restarted"] is True and out["written"] == ["code.py"]
    r = await app.bridge.buffers["repl"].read(since=out["since"], wait_for="Code done running.", timeout_ms=1000)
    assert r.matched and "hello" in r.text and "NameError" not in r.text


async def test_a_started_save_never_continues_for_another_board(env, board):
    """Review 14: the mirror is only updated for the board the files went to."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"A0"})
    ws.board = None
    (app.project.path / "src" / "code.py").write_text("A1")
    before = app.mirror().files()
    task = asyncio.create_task(mcp_tools.save_to_device(app.tool_ctx))
    apply = await ws.wait(lambda m: m["type"] == "hw.request" and m["op"] == "fs.apply", timeout=10)
    await ws.send({"type": "device.detached"})
    await ws.send({"type": "hw.response", "id": apply["id"], "ok": True, "result": {"written": ["code.py"], "deleted": []}})
    with pytest.raises(Exception):
        await task
    assert app.mirror().files() == before


async def test_a_save_that_fails_halfway_leaves_the_mirror_stale(env, board):
    """Code review #4: the board may be partly written; until it is read again the
    mirror must not be trusted (no save or discard from it)."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"A0", "b.py": b"B0"})
    ws.board = None
    (app.project.path / "src" / "code.py").write_text("A1")
    (app.project.path / "src" / "b.py").write_text("B1")
    task = asyncio.create_task(mcp_tools.save_to_device(app.tool_ctx))
    apply = await ws.wait(lambda m: m["type"] == "hw.request" and m["op"] == "fs.apply", timeout=10)
    await ws.send({"type": "hw.response", "id": apply["id"], "ok": False, "error": "verify_failed: b.py"})
    with pytest.raises(Exception):
        await task
    assert app.mirror().meta()["complete"] is False
    with pytest.raises(mcp_tools.HardwareError, match="refresh_needed"):
        await mcp_tools.save_to_device(app.tool_ctx)
    with pytest.raises(mcp_tools.HardwareError, match="refresh_needed"):
        await mcp_tools.discard_changes(app.tool_ctx, ["code.py"])
    st = await ws.wait(lambda m: m["type"] == "state" and m["board"]["stale"], timeout=10)
    assert st


async def test_refresh_waits_for_a_running_save(env, board):
    """Code review #24: a refresh started during a save reads the board only after the
    save ended, so its older read never replaces what the save wrote."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"A0"})
    ws.board = None
    (app.project.path / "src" / "code.py").write_text("A1")
    save = asyncio.create_task(mcp_tools.save_to_device(app.tool_ctx))
    apply = await ws.wait(lambda m: m["type"] == "hw.request" and m["op"] == "fs.apply", timeout=10)
    refresh = asyncio.create_task(mcp_tools.refresh_mirror(app.tool_ctx))
    await asyncio.sleep(0.2)
    assert not any(m["type"] == "hw.request" and m["op"] == "fs.read_all" for m in ws.inbox)  # waits for the save
    await ws.send({"type": "hw.response", "id": apply["id"], "ok": True, "result": {"written": ["code.py"], "deleted": []}})
    await save
    read = await ws.wait(lambda m: m["type"] == "hw.request" and m["op"] == "fs.read_all", timeout=10)
    await ws.send({"type": "hw.response", "id": read["id"], "ok": True, "result": {"files": {"code.py": base64.b64encode(b"A1").decode()}}})
    await refresh
    assert app.mirror().read("code.py") == b"A1" and app.mirror().meta()["complete"] is True
    assert unsaved(app).get("code.py") is None


async def test_a_mirror_of_another_board_is_neither_diffed_nor_discarded(env, board):
    """Code review #9: after a rebind whose read failed, the mirror still holds the old
    board's files; "Don't save" must not write them into src/."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"from board A"})
    (app.project.path / "src" / "code.py").write_text("local")
    app.project = app.table.update(app.project.id, board_uid="OTHERBOARD")
    with pytest.raises(mcp_tools.HardwareError, match="another board"):
        await mcp_tools.discard_changes(app.tool_ctx, ["code.py"])
    with pytest.raises(mcp_tools.HardwareError, match="another board"):
        mcp_tools.device_diff(app.tool_ctx, "code.py")
    assert (app.project.path / "src" / "code.py").read_text() == "local"


async def test_a_project_made_while_the_board_changed_is_not_opened_for_another(env, board, monkeypatch):
    """Code review #32: create waits on git; a board swapped meanwhile must not get the
    project opened for it. The project stays in the list, bound to the first board."""
    from boady import app as app_mod

    app, client = env
    ws = await connect(client, app.token)
    await attach_real(ws, {"code.py": b"A0"})
    await ws.wait(lambda m: m["type"] == "project.select_required", timeout=10)
    gate = asyncio.Event()
    real_create = app_mod.projects.create

    async def slow_create(*a, **k):
        await gate.wait()
        return await real_create(*a, **k)

    monkeypatch.setattr(app_mod.projects, "create", slow_create)
    task = asyncio.create_task(ws.action("project.create", {"name": "slow"}, "create-slow"))
    await asyncio.sleep(0.1)
    await ws.send({"type": "device.detached"})
    while app.bridge.device.attached:
        await asyncio.sleep(0.01)
    gate.set()
    res = await task
    assert not res["ok"] and res["error"].startswith("board_changed")
    p = next(x for x in app.table.all() if x.name == "slow")
    assert p.board_uid == BOARD["uid"] and p.initial_sync_pending and app.project is None


async def test_a_queued_discard_never_runs_on_a_project_opened_meanwhile(env, board):
    """Code review #33: a discard for A waiting on A's mirror lock (a save runs) must not
    run on B when the user opens B before the save ends."""
    app, client = env
    ws = await connect(client, app.token)
    a = await project_on_real_board(ws, {"code.py": b"A0"}, name="pa")
    res = await ws.action("project.create", {"name": "pb"}, "create-pb")
    assert res["ok"], res
    b = res["result"]["project"]["id"]
    assert (await ws.action("project.select", {"id": a}, "sel-a"))["ok"]
    ws.board = None
    (app.project.path / "src" / "code.py").write_text("A1")
    save = asyncio.create_task(mcp_tools.save_to_device(app.tool_ctx))
    apply = await ws.wait(lambda m: m["type"] == "hw.request" and m["op"] == "fs.apply", timeout=10)
    result = lambda rid: (lambda m: m.get("type") == "action.result" and m.get("id") == rid)  # noqa: E731
    await ws.send({"type": "action", "id": "d-a", "action": "board.discard", "params": {"project": a, "paths": ["code.py"]}})
    await asyncio.sleep(0.2)
    await ws.send({"type": "action", "id": "sel-b", "action": "project.select", "params": {"id": b}})
    read = await ws.wait(lambda m: m["type"] == "hw.request" and m["op"] == "fs.read_all", timeout=10)
    await ws.send({"type": "hw.response", "id": read["id"], "ok": True, "result": {"files": {"code.py": base64.b64encode(b"A0").decode()}}})
    assert (await ws.wait(result("sel-b"), timeout=10))["ok"] and app.project.id == b
    bfile = app.project.path / "src" / "code.py"
    bfile.write_text("B edits, unsaved")
    await ws.send({"type": "hw.response", "id": apply["id"], "ok": True, "result": {"written": ["code.py"], "deleted": []}})
    with pytest.raises(Exception):
        await save
    res = await ws.wait(result("d-a"), timeout=10)
    assert not res["ok"] and "project_changed" in res["error"]
    assert bfile.read_text() == "B edits, unsaved"


async def test_board_git_files_never_reach_src(env, board):
    """Code review #40: a .git written on the board would become src/.git (a repository whose
    config git runs) through refresh + discard; it is never mirrored, listed or discarded."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"A0", ".git/config": b"[core]\n\tfsmonitor = touch pwned\n", "lib/.GIT/HEAD": b"x"})
    assert ".git/config" not in app.mirror().files() and "lib/.GIT/HEAD" not in app.mirror().files()
    assert not any(".git" in p.lower() for p in unsaved(app))
    with pytest.raises(mcp_tools.HardwareError, match="never saved or discarded"):
        await mcp_tools.discard_changes(app.tool_ctx, [".git/config"])
    assert not (app.project.path / "src" / ".git").exists()


async def test_saving_one_spelling_of_a_renamed_file_is_refused(env, board):
    """Code review #41: on a FAT board Code.py overwrites code.py; deleting code.py later
    deleted both while the mirror said Code.py was there. Both spellings go together."""
    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"A0"})
    src = app.project.path / "src"
    (src / "code.py").unlink()
    (src / "Code.py").write_bytes(b"A0")
    assert unsaved(app)["Code.py"] == "local_only" and unsaved(app)["code.py"] == "board_only"
    res = await ws.action("board.save", {"paths": ["Code.py"]}, "s1")
    assert not res["ok"] and res["error"].startswith("save_case_collision")
    res = await ws.action("board.save", {"paths": ["Code.py", "code.py"]}, "s2")
    assert res["ok"], res
    assert res["result"]["deleted"] == ["code.py"] and res["result"]["written"] == ["Code.py"]
    assert unsaved(app) == {"CIRCUIT.md": "local_only"}


def test_a_new_file_in_a_folder_of_another_spelling_is_refused():
    """Code review #63 (save side): lib/a.py lands in Lib/ on a FAT board while Lib/b.py stays."""
    board = {"Lib/a.py": "h1", "Lib/b.py": "h2"}
    with pytest.raises(mcp_tools.HardwareError, match="save_case_collision: lib and Lib"):
        mcp_tools._check_spellings(["lib/a.py"], ["Lib/a.py"], board)
    mcp_tools._check_spellings(["lib/a.py", "lib/b.py"], ["Lib/a.py", "Lib/b.py"], board)  # the whole folder renamed
    # code review #68: two new files in one batch, the folder spelled two ways
    with pytest.raises(mcp_tools.HardwareError, match="save_case_collision: lib and Lib"):
        mcp_tools._check_spellings(["Lib/a.py", "lib/b.py"], [], {})
    with pytest.raises(mcp_tools.HardwareError, match="save_case_collision"):
        mcp_tools._check_spellings(["a/X/1.py", "a/x/2.py"], [], {"code.py": "h"})
    mcp_tools._check_spellings(["Lib/a.py", "Lib/b.py", "code.py"], [], {"Code.txt": "h"})
    # spellings the board already holds side by side (MicroPython) do not block other saves
    mcp_tools._check_spellings(["new.py"], [], {"Code.py": "h1", "code.py": "h2"})


async def test_an_unreadable_local_folder_never_reads_as_deleted(env, board, monkeypatch):
    """Code review #70: os.walk skipped an unreadable src/lib, so a save deleted the
    board's lib/driver.py and reported success."""
    from boady import sync

    app, client = env
    ws = await connect(client, app.token)
    await project_on_real_board(ws, {"code.py": b"x", "lib/driver.py": b"d"})
    src = app.project.path / "src"
    (src / "lib").mkdir(exist_ok=True)
    (src / "lib" / "driver.py").write_bytes(b"d")
    real = sync.os.scandir

    def scandir(path="."):
        if str(path).endswith("/lib"):
            raise PermissionError(13, "Permission denied", str(path))
        return real(path)

    monkeypatch.setattr(sync.os, "scandir", scandir)
    ws.hw_log.clear()
    r = await ws.action("board.save", {}, "s")
    assert not r["ok"] and r["error"].startswith("src_unreadable") and "'lib'" in r["error"]
    assert not any(q["op"] == "fs.apply" for q in ws.hw_log) and ws.board.get("lib/driver.py") == b"d"
    r = await ws.action("board.discard", {"paths": ["code.py"]}, "d")
    assert not r["ok"] and r["error"].startswith("src_unreadable")
    st = await app.snapshot()
    assert st["board"]["status"] == [] and st["board"]["error"].startswith("src_unreadable")

