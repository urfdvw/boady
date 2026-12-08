"""AgentSession pieces that need no real Claude: options, hooks, transcript history."""

import asyncio
import json

import pytest

from boady import agent as agent_mod
from boady import projects
from boady.agent import AgentClosed, AgentSession
from boady.project_table import Project


@pytest.fixture
async def project(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_mod, "session_exists", lambda sid, d: False)
    root = await projects.create(tmp_path / "projects", "p", "circuitpython")
    return Project(id="p1", name="p", dir=str(root), type="circuitpython", session_id="00000000-0000-4000-8000-000000000001")


def session(project, audit=None, emit=None):
    async def _emit(ev):
        if emit is not None:
            emit.append(ev)

    async def ask(name, tinput, tid):
        return False, "no"

    return AgentSession(project, _emit, ask, None, [], env={}, audit=audit)


async def test_virtual_board_prompt_describes_the_emulator(project):
    """D52: the agent must know when the connected board is a virtual board."""
    virtual = {"on": False}
    s = AgentSession(project, None, None, None, [], env={}, virtual_board=lambda: virtual["on"])
    assert "Emulator tab" not in s.build_options().system_prompt["append"]
    virtual["on"] = True  # the board can change after the session object exists
    append = s.build_options().system_prompt["append"]
    assert "virtual board" in append.lower() and "Emulator tab" in append


async def test_pre_tool_use_denies_in_the_hook_format_and_audits(project):
    lines: list[str] = []
    s = session(project, audit=lines.append)
    out = await s._pre_tool_use({"tool_name": "Bash", "tool_input": {"command": "git status | cat"}}, "t1", None)
    assert out["hookSpecificOutput"]["hookEventName"] == "PreToolUse"
    assert out["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert "single git commands" in out["hookSpecificOutput"]["permissionDecisionReason"]
    assert await s._pre_tool_use({"tool_name": "Bash", "tool_input": {"command": "git status"}}, "t2", None) == {}
    logged = [json.loads(x) for x in lines]
    assert [x["tool"] for x in logged] == ["Bash", "Bash"]
    assert logged[0]["blocked"] and logged[1]["blocked"] is None
    assert logged[0]["input"] == {"command": "git status | cat"}


def test_history_items_rebuild_the_chat(project, monkeypatch):
    """D12: the chat is rebuilt from the stored transcript."""
    from types import SimpleNamespace as NS

    msgs = [
        NS(type="user", uuid="u1", message={"content": "make it blink"}),
        NS(type="assistant", uuid="a1", message={"content": [
            {"type": "text", "text": "Sure."},
            {"type": "tool_use", "id": "tu1", "name": "Edit", "input": {"file_path": "src/code.py"}},
        ]}),
        NS(type="user", uuid="u2", message={"content": [
            {"type": "tool_result", "tool_use_id": "tu1", "content": [{"type": "text", "text": "ok"}, {"type": "image"}], "is_error": False},
            {"type": "text", "text": "thanks"},
        ]}),
        NS(type="assistant", uuid="a2", message={"content": [{"type": "text", "text": ""}]}),  # empty text dropped
    ]
    monkeypatch.setattr(agent_mod, "get_session_messages", lambda sid, directory: msgs)
    items = agent_mod.history_items("sid", project.path)
    assert [(i["kind"], i.get("text") or i.get("name") or i.get("content")) for i in items] == [
        ("user", "make it blink"), ("assistant", "Sure."), ("tool_use", "Edit"), ("tool_result", "ok\n[image]"), ("user", "thanks"),
    ]
    assert items[2]["tool_use_id"] == "tu1" and items[3]["tool_use_id"] == "tu1" and items[3]["is_error"] is False

    def broken(sid, directory):
        raise RuntimeError("corrupt transcript")

    monkeypatch.setattr(agent_mod, "get_session_messages", broken)
    assert agent_mod.history_items("sid", project.path) == []


async def test_stream_deltas_errors_and_turn_end(project):
    from claude_agent_sdk import AssistantMessage, ResultMessage, StreamEvent, TextBlock

    events: list[dict] = []
    s = session(project, emit=events)
    ended = []

    async def on_end():
        ended.append(True)

    s.on_turn_end = on_end
    s.running = True
    delta = {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hel"}}
    await s._handle(StreamEvent(uuid="e1", session_id="x", event=delta, parent_tool_use_id=None))
    await s._handle(StreamEvent(uuid="e2", session_id="x", event=delta, parent_tool_use_id="sub"))  # subagent: ignored
    assert s.partial == "Hel" and [e for e in events if e["kind"] == "delta"] == [{"kind": "delta", "text": "Hel"}]
    await s._handle(AssistantMessage(content=[TextBlock(text="Hello")], model="m", error="rate_limit"))
    assert s.partial == ""
    await s._handle(ResultMessage(subtype="error_during_execution", duration_ms=1, duration_api_ms=1, is_error=True,
                                  num_turns=1, session_id="x", result="boom"))
    kinds = [(e["kind"], e.get("item", {}).get("kind"), e.get("item", {}).get("text")) for e in events if e["kind"] == "item"]
    assert ("item", "notice", "rate_limit") in kinds and ("item", "assistant", "Hello") in kinds and ("item", "notice", "boom") in kinds
    assert events[-1]["kind"] == "turn_end" and events[-1]["result"]["is_error"] is True
    assert s.running is False and ended == [True]


class Ending:
    """A client whose messages end: Claude Code exited (EOF) or sent what could not be read."""

    def __init__(self, error: str | None = None):
        self.error = error
        self.disconnected = 0

    async def receive_messages(self):
        if self.error:
            raise RuntimeError(self.error)
        return
        yield  # pragma: no cover

    async def disconnect(self):
        self.disconnected += 1


@pytest.mark.parametrize("error", ["cli died", None])
async def test_a_stream_that_ends_ends_the_turn_and_shuts_its_client(project, error):
    """Review 2026-12-07 round 3 #7: an end of the stream (EOF) left the turn running (every
    message after it was busy), and a broken stream forgot its client without shutting it."""
    events: list[dict] = []
    s = session(project, emit=events)
    ended = []

    async def on_end():
        ended.append(True)

    s.on_turn_end = on_end
    s.client = c = Ending(error)
    s.running = True
    await s._read_loop()
    assert s.client is None and s.running is False and ended == [True]
    assert c.disconnected == 1
    text = f"Claude Code stopped: {error}" if error else "Claude Code stopped."
    assert any(e.get("item", {}).get("text") == text for e in events)
    assert events[-1] == {"kind": "turn_end", "result": {"is_error": True, "subtype": "crash"}}


async def test_a_stream_that_ends_between_turns_shuts_its_client_quietly(project):
    events: list[dict] = []
    s = session(project, emit=events)
    s.client = c = Ending()
    await s._read_loop()
    assert s.client is None and c.disconnected == 1 and events == []


async def test_a_message_sent_while_the_ended_client_shuts_is_not_ended(project):
    """The client is forgotten before it is shut: a turn started meanwhile (on a new client)
    is not the one that ended."""
    events: list[dict] = []
    s = session(project, emit=events)
    gate = asyncio.Event()

    class Slow(Ending):
        async def disconnect(self):
            await gate.wait()

    s.client = Slow()
    reader = asyncio.create_task(s._read_loop())
    await asyncio.sleep(0.01)
    assert s.client is None
    s.running = True  # a new turn began
    gate.set()
    await reader
    assert s.running is True and not [e for e in events if e["kind"] == "turn_end"]


async def test_claude_md_through_a_link_is_not_loaded(project, tmp_path):
    """Review 9, finding 1: reading it through Read would need approval; boady must not load it silently."""
    secret = tmp_path / "outside.txt"
    secret.write_text("SECRET outside the project")
    (project.path / "CLAUDE.md").unlink()
    (project.path / "CLAUDE.md").symlink_to(secret)
    assert "SECRET" not in session(project).build_options().system_prompt["append"]


async def test_connect_restarts_only_for_a_changed_prompt_and_never_mid_turn(project, fake_client):
    """Review 10, coverage 2: a mistake here would restart Claude Code on every message."""

    async def emit(ev):
        pass

    async def ask(name, tinput, tid):
        return False, "no"

    s = AgentSession(project, emit, ask, None, [], env={}, client_factory=fake_client)
    await s.connect()
    await s.connect()
    await s.send("hi")  # send() connects too
    assert len(fake_client.instances) == 1 and fake_client.instances[0].queries == ["hi"]
    # the prompt changes while a turn runs: kept until the turn is over
    (project.path / "CLAUDE.md").write_text("new rules\n")
    assert s.running
    await s.connect()
    assert len(fake_client.instances) == 1
    s.running = False
    await s.connect()
    assert len(fake_client.instances) == 2 and not fake_client.instances[0].connected
    assert "new rules" in fake_client.instances[1].options.system_prompt["append"]
    # a new login token (code review #7): the next connect restarts with it
    s.env = {"CLAUDE_CODE_OAUTH_TOKEN": "new"}
    await s.connect()
    assert len(fake_client.instances) == 3 and fake_client.instances[2].options.env == {"CLAUDE_CODE_OAUTH_TOKEN": "new"}
    await s.connect()
    assert len(fake_client.instances) == 3
    await s.close()


async def test_a_session_closed_while_it_connects_drops_the_message_and_the_late_client(project, fake_client):
    """Review 2026-12-05 #5: close() during a (re)connect could not stop it: the client was
    registered afterwards and the message ran in a session that was closed."""
    events = []

    async def emit(ev):
        events.append(ev)

    async def ask(name, tinput, tid):
        return False, "no"

    s = AgentSession(project, emit, ask, None, [], env={}, client_factory=fake_client)
    gate = fake_client.hold = asyncio.Event()
    sending = asyncio.create_task(s.send("for A"))
    while not fake_client.instances:
        await asyncio.sleep(0.01)
    await s.close()  # another project opened
    gate.set()
    with pytest.raises(AgentClosed):
        await sending
    late = fake_client.instances[-1]
    assert late.queries == [] and not late.connected and s.client is None and not s.running
    assert events == []


async def test_a_session_closed_while_the_message_starts_sends_nothing(project, fake_client):
    """Review 2026-12-05 #5: closed between the connect and the query."""

    s = None
    after_close = []

    async def emit(ev):
        if s.client is None:
            after_close.append(ev)
        if ev.get("kind") == "item":
            await s.close()

    async def ask(name, tinput, tid):
        return False, "no"

    s = AgentSession(project, emit, ask, None, [], env={}, client_factory=fake_client)
    with pytest.raises(AgentClosed):
        await s.send("for A")
    assert fake_client.instances[-1].queries == [] and not s.running
    assert after_close == []  # no turn start in the chat for a turn that never runs


async def _until(cond, what):
    for _ in range(200):
        if cond():
            return
        await asyncio.sleep(0.01)
    raise AssertionError(what)


async def test_a_session_closed_while_its_old_client_goes_drops_the_message(project, fake_client):
    """Review 2026-12-05 #6: closed while the restart waited for the old client to
    disconnect; the connect took the closed session for a live one and ran the message."""
    events = []

    async def emit(ev):
        events.append(ev)

    async def ask(name, tinput, tid):
        return False, "no"

    s = AgentSession(project, emit, ask, None, [], env={}, client_factory=fake_client)
    await s.connect()
    old = s.client
    s.env = {"CLAUDE_CODE_OAUTH_TOKEN": "new"}  # the message restarts Claude Code
    gate = fake_client.disconnect_hold = asyncio.Event()
    sending = asyncio.create_task(s.send("for A"))
    await _until(lambda: fake_client.disconnect_hold is None, "the old client did not start to go")
    await s.close()  # another project opened
    gate.set()
    with pytest.raises(AgentClosed):
        await sending
    assert all(c.queries == [] for c in fake_client.instances)
    assert not any(c.connected for c in fake_client.instances) and s.client is None and not old.connected
    assert events == []


async def test_a_connect_waiting_for_another_one_is_stale_after_close(project, fake_client):
    """Review 2026-12-05 #6: a close() while a connect waits for the lock makes it stale too."""

    async def emit(ev):
        pass

    async def ask(name, tinput, tid):
        return False, "no"

    s = AgentSession(project, emit, ask, None, [], env={}, client_factory=fake_client)
    gate = fake_client.hold = asyncio.Event()
    first = asyncio.create_task(s.connect())
    await _until(lambda: fake_client.hold is None, "the first connect did not start")
    second = asyncio.create_task(s.connect())  # waits for the lock
    await asyncio.sleep(0.01)
    await s.close()
    gate.set()
    for t in (first, second):
        with pytest.raises(AgentClosed):
            await t
    assert len(fake_client.instances) == 1 and s.client is None
