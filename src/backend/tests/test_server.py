"""Protocol tests over a real WebSocket with a fake Claude client."""

import asyncio
import base64
import json
import subprocess

import pytest
from aiohttp.test_utils import TestClient, TestServer
from claude_agent_sdk import AssistantMessage, ResultMessage, TextBlock, ToolResultBlock, ToolUseBlock, UserMessage

from boady import agent as agent_mod
from boady import gitops
from boady import projects
from boady.app import App
from boady.server import make_app


class WS:
    def __init__(self, ws):
        self.ws = ws
        self.inbox: list[dict] = []
        # a fake board answering hw requests (path -> bytes), or None to leave them to the test
        self.board: dict[str, bytes] | None = None
        self.hw_log: list[dict] = []

    async def send(self, msg):
        await self.ws.send_str(json.dumps(msg))

    async def recv(self, timeout=5):
        loop = asyncio.get_running_loop()
        end = loop.time() + timeout
        while True:
            m = await self.ws.receive(timeout=max(0.01, end - loop.time()))
            if m.type.name != "TEXT":
                return {"type": f"_{m.type.name}"}
            data = json.loads(m.data)
            if data.get("type") == "hw.request" and self.board is not None:
                self.hw_log.append(data)
                await self.send({"type": "hw.response", "id": data["id"], "ok": True, "result": self._answer(data)})
                continue
            return data

    def _answer(self, req):
        op, params = req["op"], req.get("params") or {}
        if op == "fs.read_all":
            return {"files": {k: base64.b64encode(v).decode() for k, v in self.board.items()}, "channel": "serial"}
        if op == "fs.apply":
            for k, v in (params.get("files") or {}).items():
                self.board[k] = base64.b64decode(v)
            for k in params.get("delete") or []:
                self.board.pop(k, None)
            return {"written": sorted(params.get("files") or {}), "deleted": sorted(params.get("delete") or []), "channel": "serial", "restarted": False}
        return {}

    async def wait(self, pred, timeout=5):
        loop = asyncio.get_running_loop()
        end = loop.time() + timeout
        while True:
            for i, m in enumerate(self.inbox):
                if pred(m):
                    return self.inbox.pop(i)
            m = await self.recv(max(0.01, end - loop.time()))
            self.inbox.append(m)

    async def action(self, name, params=None, rid="a1"):
        await self.send({"type": "action", "id": rid, "action": name, "params": params or {}})
        res = await self.wait(lambda m: m.get("type") == "action.result" and m.get("id") == rid, timeout=20)
        return res


class Server(TestServer):
    """The test server as ``web.run_app`` runs boady: a socket that goes away does not cancel
    its handler (aiohttp's test server cancels it, which hid review 2026-12-07 #3)."""

    async def _make_runner(self, **kwargs):
        kwargs["handler_cancellation"] = False
        return await super()._make_runner(**kwargs)


@pytest.fixture
async def env(paths, fake_client, monkeypatch, tmp_path):
    monkeypatch.setattr(agent_mod, "session_exists", lambda sid, d: False)
    app = App(paths, client_factory=fake_client)
    client = TestClient(Server(make_app(app, web_dir=tmp_path / "noweb")))
    await client.start_server()
    yield app, client
    await client.close()


async def connect(client, token):
    ws = WS(await client.ws_connect("/ws"))
    await ws.send({"type": "hello", "token": token, "mode": "browser", "hw": {"serial": False, "msc": False}})
    return ws


VIRTUAL_UID = "E66038B713849D31"


async def attach_virtual(ws, files=None, runtime="circuitpython", uid=VIRTUAL_UID, board_id="v1"):
    """Connect a virtual board (never identified, D52) answering hw requests from ``files``."""
    ws.board = dict(files or {})
    await ws.send({"type": "device.attached", "usb": {}, "ports": ["repl"],
                   "virtual": {"id": board_id, "uid": uid, "runtime": runtime, "version": "10.3.2", "mpy": 6}})
    if runtime == "circuitpython":
        await ws.send({"type": "device.update", "fs": "switch"})  # the filesystem step (D60)


async def board_and_project(ws, name="p", runtime="circuitpython", files=None, rid="create", uid=VIRTUAL_UID):
    await attach_virtual(ws, files, runtime, uid=uid)
    await ws.wait(lambda m: m["type"] == "project.select_required")
    res = await ws.action("project.create", {"name": name}, rid)
    assert res["ok"], res
    return res["result"]["project"]["id"]


async def test_bad_token_closes(env):
    app, client = env
    ws = await connect(client, "wrong")
    assert (await ws.recv())["type"] == "hello.error"
    assert (await ws.recv())["type"].startswith("_CLOS")


async def test_hello_sends_state_and_history(env):
    app, client = env
    ws = await connect(client, app.token)
    assert (await ws.recv())["type"] == "hello.ok"
    st = await ws.wait(lambda m: m["type"] == "state")
    assert st["project"] is None and st["projects"] == []
    h = await ws.wait(lambda m: m["type"] == "agent_event")
    assert h["kind"] == "history"


async def test_single_frontend(env):
    app, client = env
    ws1 = await connect(client, app.token)
    await ws1.wait(lambda m: m["type"] == "hello.ok")
    ws2 = await connect(client, app.token)
    await ws2.wait(lambda m: m["type"] == "hello.ok")
    assert (await ws1.wait(lambda m: m["type"] == "replaced"))["type"] == "replaced"


async def test_a_takeover_that_waited_for_its_old_page_leaves_a_newer_one_alone(env, fake_client, repo):
    """A page B takes over from A, whose socket does not answer the close; meanwhile page C
    takes over and connects a board. When A finally goes, B's takeover must not clear C's
    board (review 2026-12-07 #3)."""
    app, client = env
    app._auth_checked = True
    app.auth_status = {"claude": {"logged_in": True}, "github": None}
    projects.write_skeleton(repo, "p", "micropython")
    await app.open_project(app.table.add("p", repo, "micropython").id, announce=False)
    a = WS(await client.ws_connect("/ws", autoclose=False))  # A does not answer a close
    await a.send({"type": "hello", "token": app.token})
    await a.wait(lambda m: m["type"] == "hello.ok")
    # A's page handler is busy (its chat session is starting), so its socket is not read
    gate = asyncio.Event()
    fake_client.hold = gate
    await a.send({"type": "user_message", "text": "hello"})
    for _ in range(100):
        if fake_client.instances and fake_client.hold is None:
            break
        await asyncio.sleep(0.01)
    b = await connect(client, app.token)
    await a.wait(lambda m: m["type"] == "replaced")  # B's takeover now waits for A's close
    c = await connect(client, app.token)
    await b.wait(lambda m: m["type"] == "replaced")
    await b.ws.receive(timeout=3)  # B answers its close (A still does not)
    await c.wait(lambda m: m["type"] == "hello.ok")
    await attach_virtual(c, runtime="micropython", uid="CCCC")
    await c.wait(lambda m: m["type"] == "state" and m["device"]["uid"] == "CCCC")
    await a.ws.close()  # B's takeover goes on
    await asyncio.sleep(0.2)
    try:
        assert app.bridge.device.uid == "CCCC" and app.bridge.connected
    finally:
        gate.set()
        await asyncio.sleep(0.1)
        if app._identify_task:
            app._identify_task.cancel()
            await asyncio.gather(app._identify_task, return_exceptions=True)


def _save_script(outcome):
    """The agent asks to save (sync_to_device); the decision is recorded."""

    async def script(c, text):
        res = await c.options.can_use_tool("mcp__boady__sync_to_device", {}, None)
        outcome["res"] = res
        await c.queue.put(AssistantMessage(content=[ToolUseBlock(id="t1", name="mcp__boady__sync_to_device", input={})], model="m"))
        await c.queue.put(UserMessage(content=[ToolResultBlock(tool_use_id="t1", content=res.behavior, is_error=res.behavior == "deny")]))
        await c.queue.put(AssistantMessage(content=[TextBlock(text=f"echo: {text}")], model="m"))
        await c.queue.put(ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="s"))

    return script


async def test_create_project_chat_and_permission(env, fake_client):
    app, client = env
    outcome = {}
    fake_client.script = _save_script(outcome)
    ws = await connect(client, app.token)
    await ws.wait(lambda m: m["type"] == "hello.ok")
    pid = await board_and_project(ws, "blinky")
    st = await ws.wait(lambda m: m["type"] == "state" and m["project"] is not None)
    assert st["project"]["name"] == "blinky" and st["project"]["permission_level"] == "write_protect"
    assert any(e["path"] == "src/code.py" for e in st["tree"])

    # write-protect: the agent's save asks
    await ws.send({"type": "user_message", "text": "hi"})
    req = await ws.wait(lambda m: m["type"] == "permission_request")
    assert req["tool"] == "mcp__boady__sync_to_device" and req["kind"] == "tool"
    await ws.send({"type": "permission_reply", "request_id": req["request_id"], "allow": False})
    end = await ws.wait(lambda m: m.get("kind") == "turn_end")
    assert end["result"]["subtype"] == "success" and outcome["res"].behavior == "deny"
    items = [m["item"] for m in ws.inbox if m.get("kind") == "item"]
    assert any(i["kind"] == "assistant" and i["text"] == "echo: hi" for i in items)

    # full auto: switched at once, no card
    assert (await ws.action("project.set_permission", {"level": "auto"}, "lvl"))["ok"]
    ws.inbox.clear()
    await ws.send({"type": "user_message", "text": "again"})
    await ws.wait(lambda m: m.get("kind") == "turn_end")
    assert outcome["res"].behavior == "allow"
    assert not any(m["type"] == "permission_request" for m in ws.inbox)
    assert not (await ws.action("project.set_permission", {"level": "nope"}, "bad"))["ok"]

    # system prompt + CLAUDE.md injected; no filesystem settings; session id preset
    opts = fake_client.instances[-1].options
    assert opts.setting_sources == []
    append = opts.system_prompt["append"]
    assert "boady" in append and "Project CLAUDE.md" in append and "virtual board" in append
    assert opts.session_id == app.table.get(pid).session_id and opts.resume is None
    assert "boady" in opts.mcp_servers


async def test_pending_permission_resent_on_reconnect(env, fake_client):
    app, client = env
    outcome = {}
    fake_client.script = _save_script(outcome)
    ws = await connect(client, app.token)
    await ws.wait(lambda m: m["type"] == "hello.ok")
    await board_and_project(ws, "p", "micropython")
    await ws.send({"type": "user_message", "text": "save it"})
    req = await ws.wait(lambda m: m["type"] == "permission_request")
    await ws.ws.close()

    ws2 = await connect(client, app.token)
    req2 = await ws2.wait(lambda m: m["type"] == "permission_request")
    assert req2["request_id"] == req["request_id"]
    hist = await ws2.wait(lambda m: m.get("kind") == "history")
    assert hist["running"] is True and any(i.get("text") == "save it" for i in hist["items"])
    await ws2.send({"type": "permission_reply", "request_id": req2["request_id"], "allow": True})
    await ws2.wait(lambda m: m.get("kind") == "turn_end")
    assert outcome["res"].behavior == "allow"


async def test_interrupt_denies_pending_and_calls_client(env, fake_client):
    app, client = env
    outcome = {}

    async def script(c, text):
        outcome["res"] = await c.options.can_use_tool("mcp__boady__sync_to_device", {}, None)

    fake_client.script = script
    ws = await connect(client, app.token)
    await board_and_project(ws)
    await ws.send({"type": "user_message", "text": "x"})
    await ws.wait(lambda m: m["type"] == "permission_request")
    await ws.send({"type": "interrupt"})
    for _ in range(100):
        if "res" in outcome:
            break
        await asyncio.sleep(0.02)
    assert outcome["res"].behavior == "deny"
    assert fake_client.instances[-1].interrupted


async def test_session_resumes_after_backend_restart(paths, fake_client, monkeypatch, tmp_path):
    exists = {"v": False}
    monkeypatch.setattr(agent_mod, "session_exists", lambda sid, d: exists["v"])
    app = App(paths, client_factory=fake_client)
    client = TestClient(TestServer(make_app(app, web_dir=tmp_path / "noweb")))
    await client.start_server()
    ws = await connect(client, app.token)
    pid = await board_and_project(ws, "keep")
    sid = app.table.get(pid).session_id
    await client.close()

    # "restart": a new App on the same data dir; transcript now exists
    exists["v"] = True
    app2 = App(paths, client_factory=fake_client)
    client2 = TestClient(TestServer(make_app(app2, web_dir=tmp_path / "noweb")))
    await client2.start_server()
    ws2 = await connect(client2, app2.token)
    st = await ws2.wait(lambda m: m["type"] == "state")
    assert st["project"] is None  # starting the app never opens a project by itself (D51)
    await attach_virtual(ws2)  # the same board: its project opens
    await ws2.wait(lambda m: m["type"] == "state" and (m["project"] or {}).get("id") == pid)
    await ws2.send({"type": "user_message", "text": "again"})
    for _ in range(100):
        if fake_client.instances and fake_client.instances[-1].queries:
            break
        await asyncio.sleep(0.02)
    opts = fake_client.instances[-1].options
    assert opts.resume == sid and opts.session_id is None
    await client2.close()


async def test_create_and_clone_need_an_identified_board(env):
    app, client = env
    ws = await connect(client, app.token)
    r = await ws.action("project.create", {"name": "x"}, "c")
    assert not r["ok"] and "no_board" in r["error"]
    r = await ws.action("project.clone", {"url": "https://example.invalid/x.git"}, "k")
    assert not r["ok"] and "no_board" in r["error"]


async def test_new_project_takes_the_boards_runtime_and_asks_initial_sync_once(env):
    app, client = env
    ws = await connect(client, app.token)
    pid = await board_and_project(ws, "mp", "micropython", files={"main.py": b"print('board')\n", "boot.py": b"# b\n"})
    p = app.table.get(pid)
    assert p.type == "micropython" and p.board_uid == VIRTUAL_UID and p.initial_sync_pending
    st = await ws.wait(lambda m: m["type"] == "state" and m["board"]["complete"])
    assert {e["path"]: e["status"] for e in st["board"]["status"]} == {
        "main.py": "modified", "boot.py": "board_only", "CIRCUIT.md": "local_only"}
    r = await ws.action("project.initial_sync", {"direction": "to_local"}, "is")
    assert r["ok"], r
    root = p.path / "src"
    assert (root / "main.py").read_text() == "print('board')\n" and (root / "boot.py").exists()
    assert not (root / "CIRCUIT.md").exists()
    assert not app.table.get(pid).initial_sync_pending
    again = await ws.action("project.initial_sync", {"direction": "to_board"}, "is2")
    assert not again["ok"] and "initial_sync_done" in again["error"]
    assert not any(m["type"] == "permission_request" for m in ws.inbox)  # user actions never ask


async def test_initial_sync_to_board_and_none(env):
    app, client = env
    ws = await connect(client, app.token)
    await board_and_project(ws, "a", files={"old.py": b"x"})
    r = await ws.action("project.initial_sync", {"direction": "to_board"}, "tb")
    assert r["ok"] and r["result"]["deleted"] == ["old.py"]
    assert set(ws.board) == {"code.py", "CIRCUIT.md"}
    ws2 = await connect(client, app.token)
    await board_and_project(ws2, "b", files={"keep.py": b"k"}, rid="c2", uid="0000000000000009")
    assert (await ws2.action("project.initial_sync", {"direction": "none"}, "n"))["ok"]
    assert ws2.board == {"keep.py": b"k"}


async def test_disconnect_keeps_the_project_and_the_same_board_resumes(env, fake_client):
    app, client = env
    started = asyncio.Event()

    async def script(c, text):
        started.set()  # a turn that keeps running

    fake_client.script = script
    ws = await connect(client, app.token)
    pid = await board_and_project(ws)
    await ws.send({"type": "user_message", "text": "long work"})
    await asyncio.wait_for(started.wait(), 5)
    await ws.send({"type": "device.detached"})
    st = await ws.wait(lambda m: m["type"] == "state" and not m["device"]["attached"] and m["project"])
    assert st["project"]["id"] == pid and app.session.running  # nothing else changes
    r = await ws.action("board.save", {}, "s")
    assert not r["ok"] and "not connected" in r["error"].lower()
    await attach_virtual(ws, ws.board)
    await ws.wait(lambda m: m["type"] == "state" and m["device"]["attached"] and (m["project"] or {}).get("id") == pid)
    assert app.session.running and not fake_client.instances[-1].interrupted


async def test_a_circuitpython_board_changes_nothing_until_its_filesystem_step(env, fake_client):
    """Code review #11: the project is opened, closed or rebound only once the connect
    flow is complete; a board left on the help page ("none" is never sent) changes nothing."""
    app, client = env
    fake_client.script = None
    ws = await connect(client, app.token)
    pid = await board_and_project(ws)
    await ws.send({"type": "device.detached"})
    await ws.wait(lambda m: m["type"] == "state" and not m["device"]["attached"])
    ws.board = {}
    await ws.send({"type": "device.attached", "usb": {}, "ports": ["repl"],
                   "virtual": {"id": "v2", "uid": "0000000000000002", "runtime": "circuitpython", "version": "10.3.2", "mpy": 6}})
    await ws.wait(lambda m: m["type"] == "state" and m["device"].get("uid") == "0000000000000002")
    await asyncio.sleep(0.2)
    assert app.project is not None and app.project.id == pid
    await ws.send({"type": "device.update", "fs": "switch"})
    sel = await ws.wait(lambda m: m["type"] == "project.select_required")
    assert sel["reason"] == "unknown_board" and app.project is None


async def test_a_failed_github_repository_is_reported_in_the_chat(env, fake_client, monkeypatch):
    """Code review #12: the project page unmounts once the project is open, so the
    GitHub error must reach the chat."""
    from boady import projects

    async def no_gh(root, name, private=True):
        raise projects.ProjectError("gh_missing: gh is not installed")

    monkeypatch.setattr(projects, "create_github_remote", no_gh)
    app, client = env
    ws = await connect(client, app.token)
    await attach_virtual(ws, {})
    await ws.wait(lambda m: m["type"] == "project.select_required")
    r = await ws.action("project.create", {"name": "gh", "github": True}, "c")
    assert r["ok"] and "gh_missing" in r["result"]["github_error"]
    assert any(i["kind"] == "notice" and i["text"].startswith("github_failed: gh_missing") for i in app.session.items)


async def test_a_filesystem_update_keeps_the_channel(env, fake_client):
    app, client = env
    ws = await connect(client, app.token)
    await board_and_project(ws)
    await ws.send({"type": "device.update", "channel": "msc"})
    await ws.wait(lambda m: m["type"] == "state" and m["device"].get("channel") == "msc")
    await ws.send({"type": "device.update", "fs": "msc"})
    await ws.send({"type": "hello"})
    st = await ws.wait(lambda m: m["type"] == "state" and m["device"].get("fs") == "msc")
    assert st["device"]["channel"] == "msc"


async def test_another_board_closes_the_project(env, fake_client):
    app, client = env
    fake_client.script = None
    ws = await connect(client, app.token)
    pid = await board_and_project(ws)
    await ws.send({"type": "device.detached"})
    await ws.wait(lambda m: m["type"] == "state" and not m["device"]["attached"])
    await attach_virtual(ws, {}, uid="0000000000000002", board_id="v2")
    sel = await ws.wait(lambda m: m["type"] == "project.select_required")
    assert sel["reason"] == "unknown_board" and app.project is None
    # opening the project from the list rebinds it to this board
    r = await ws.action("project.select", {"id": pid}, "sel")
    assert r["ok"] and app.table.get(pid).board_uid == "0000000000000002"


async def test_select_refuses_another_runtime(env):
    app, client = env
    ws = await connect(client, app.token)
    pid = await board_and_project(ws, "cp", "circuitpython")
    await ws.send({"type": "device.detached"})
    await attach_virtual(ws, {}, runtime="micropython", uid="0000000000000003", board_id="v3")
    await ws.wait(lambda m: m["type"] == "project.select_required")
    r = await ws.action("project.select", {"id": pid}, "s")
    assert not r["ok"] and "runtime_mismatch" in r["error"]
    assert app.table.get(pid).board_uid == VIRTUAL_UID


@pytest.mark.parametrize("how", ["resume", "uid", "select"])
async def test_board_checked_against_boady_json_itself(env, how):
    """Code review #49: the table only caches the type; a pulled commit that changed
    boady.json must not open the project on a board with the other runtime."""
    app, client = env
    ws = await connect(client, app.token)
    pid = await board_and_project(ws, "p")
    (app.project.path / "boady.json").write_text('{"type": "micropython"}')
    if how != "resume":
        await app.close_project()  # e.g. a restart of the backend
    await ws.send({"type": "device.detached"})
    ws.inbox.clear()
    if how == "select":
        await attach_virtual(ws, {}, uid="0000000000000004", board_id="v4")
        await ws.wait(lambda m: m["type"] == "project.select_required")
        r = await ws.action("project.select", {"id": pid}, "s")
        assert not r["ok"] and "runtime_mismatch" in r["error"]
    else:
        await attach_virtual(ws, {})
        sel = await ws.wait(lambda m: m["type"] == "project.select_required" and m["reason"] == "runtime_mismatch")
        assert sel["expected"] == "micropython"
    assert app.project is None and app.table.get(pid).type == "micropython"


async def test_virtual_board_is_never_identified(env, fake_client):
    app, client = env
    ws = await connect(client, app.token)
    await attach_virtual(ws)
    await ws.wait(lambda m: m["type"] == "project.select_required")
    assert fake_client.instances == []  # no identification call
    assert app.bridge.device.uid == VIRTUAL_UID and app.bridge.device.virtual == "v1"


async def test_file_and_git_actions(env):
    app, client = env
    ws = await connect(client, app.token)
    await board_and_project(ws, "g")
    assert (await ws.action("file.write", {"path": "src/code.py", "text": "print(2)\n"}, "w"))["ok"]
    r = await ws.action("file.read", {"path": "src/code.py"}, "r")
    assert r["result"]["text"] == "print(2)\n"
    bad = await ws.action("file.read", {"path": "../../etc/passwd"}, "bad")
    assert not bad["ok"]
    d = await ws.action("git.diff", {"path": "src/code.py"}, "d")
    assert "+print(2)" in d["result"]["diff"]
    c = await ws.action("git.commit_push", {"message": "two"}, "c")
    assert c["ok"] and c["result"]["pushed"] is False and c["result"]["message"] == "two"
    for removed in ("git.reset_all", "git.reset_file", "git.commit", "git.push", "device.pull", "device.push"):
        r = await ws.action(removed, {}, removed)
        assert not r["ok"] and "unknown action" in r["error"], removed
    p = await ws.action("git.pull", {}, "p")
    assert not p["ok"] and p["error"] == "no_remote"  # a code the page translates


async def test_a_conflicted_pull_is_an_error_and_the_page_sees_the_pulled_commits(env, tmp_path):
    """git pull --autostash exits 0 when uncommitted edits conflict with the pulled commits;
    the page is told with a code it translates, and gets the new state (the watcher sees the
    changed files; review 2026-12-07 round 3 #5)."""
    app, client = env
    ws = await connect(client, app.token)
    pid = await board_and_project(ws, "pc")
    root = app.table.get(pid).path
    bare, other = tmp_path / "remote.git", tmp_path / "other"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(bare)], check=True)
    subprocess.run(["git", "remote", "add", "origin", str(bare)], cwd=root, check=True)
    await gitops.push(root)
    subprocess.run(["git", "clone", "-q", str(bare), str(other)], check=True)
    (other / "src" / "code.py").write_text("from the other machine\n")
    await gitops.commit_push(other, "elsewhere")
    (root / "src" / "code.py").write_text("typed here\n")
    p = await ws.action("git.pull", {}, "p")
    assert not p["ok"] and p["error"].startswith("pull_conflict: src/code.py")
    st = await ws.wait(lambda m: m["type"] == "state" and any(c["subject"] == "elsewhere" for c in m["git"]["log"]))
    assert any(c["path"] == "src/code.py" for c in st["git"]["status"])


async def test_file_create_delete_rename(env):
    app, client = env
    ws = await connect(client, app.token)
    pid = await board_and_project(ws, "f")
    root = app.table.get(pid).path
    assert (await ws.action("file.create", {"path": "src/lib/new.py"}, "c"))["ok"]
    assert (root / "src/lib/new.py").read_text() == ""
    assert not (await ws.action("file.create", {"path": "src/lib/new.py"}, "c2"))["ok"]
    assert (await ws.action("file.rename", {"from": "src/lib/new.py", "to": "src/other.py"}, "r"))["ok"]
    assert (root / "src/other.py").exists() and not (root / "src/lib/new.py").exists()
    assert (await ws.action("file.delete", {"path": "src/lib"}, "d"))["ok"]
    assert not (root / "src/lib").exists()
    assert not (await ws.action("file.delete", {"path": ".git"}, "g"))["ok"]
    changed = await ws.wait(lambda m: m["type"] == "files.changed")
    assert changed["project"] == pid and changed["paths"]

    # made outside the app and deleted in it between two watcher scans: no net change for
    # the watcher, but the page still gets a state (its tree may show the file)
    await app.watcher.stop()
    await app.watcher.poll()
    (root / "src/flash.py").write_text("x")
    ws.inbox = []
    assert (await ws.action("file.delete", {"path": "src/flash.py"}, "fd"))["ok"]
    st = await ws.wait(lambda m: m["type"] == "state")
    assert all(e["path"] != "src/flash.py" for e in st["tree"])


async def test_delete_project(env):
    app, client = env
    ws = await connect(client, app.token)
    pid = await board_and_project(ws, "d")
    root = app.table.get(pid).path
    mirror = app.paths.mirrors_dir / pid
    assert mirror.is_dir()
    assert not (await ws.action("project.delete", {"id": pid}, "x"))["ok"]
    assert (await ws.action("project.delete", {"id": pid, "confirm": True}, "y"))["ok"]
    assert not root.exists() and not mirror.exists() and app.table.get(pid) is None and app.project is None


async def test_pairing_reset(env):
    app, client = env
    ws = await connect(client, app.token)
    old = app.token
    r = await ws.action("pairing.reset", {}, "pr")
    assert r["ok"] and r["result"]["token"] != old
    assert app.paths.token_file.read_text().strip() == r["result"]["token"]
    assert oct(app.paths.token_file.stat().st_mode & 0o777) == "0o600"


async def test_action_result_goes_to_the_asking_window(env, monkeypatch):
    """Review 2, finding 7: a slow action finishing after a reload is not delivered to the new window."""
    from boady import projects

    app, client = env
    gate = asyncio.Event()
    real = projects.create

    async def slow_create(*a, **k):
        await gate.wait()
        return await real(*a, **k)

    monkeypatch.setattr(projects, "create", slow_create)
    ws1 = await connect(client, app.token)
    await ws1.wait(lambda m: m["type"] == "hello.ok")
    await attach_virtual(ws1)
    await ws1.wait(lambda m: m["type"] == "project.select_required")
    await ws1.send({"type": "action", "id": "a1", "action": "project.create", "params": {"name": "slow"}})
    await asyncio.sleep(0.05)
    ws2 = await connect(client, app.token)  # page reloaded: replaces ws1
    await ws2.wait(lambda m: m["type"] == "hello.ok")
    await attach_virtual(ws2)  # the reloaded page reconnects its board
    gate.set()
    await ws2.wait(lambda m: m["type"] == "state" and m["project"] is not None, timeout=10)
    with pytest.raises(asyncio.TimeoutError):
        await ws2.wait(lambda m: m.get("type") == "action.result", timeout=1)
