import asyncio
import os
import subprocess
from pathlib import Path
from typing import Any

import pytest

from boady.config import Paths


@pytest.fixture(autouse=True)
def no_real_gh(tmp_path_factory, monkeypatch):
    """Tests never reach GitHub: a fake ``gh`` that is not logged in comes first on PATH
    (code review #14: the publish test ran the real gh where one was installed)."""
    d = tmp_path_factory.mktemp("fake-gh")
    gh = d / "gh"
    gh.write_text("#!/bin/sh\necho 'fake gh: not logged in' >&2\nexit 1\n")
    gh.chmod(0o755)
    monkeypatch.setenv("PATH", f"{d}{os.pathsep}{os.environ.get('PATH', '')}")
    return gh

os.environ.setdefault("GIT_AUTHOR_NAME", "test")
os.environ.setdefault("GIT_AUTHOR_EMAIL", "test@example.com")
os.environ.setdefault("GIT_COMMITTER_NAME", "test")
os.environ.setdefault("GIT_COMMITTER_EMAIL", "test@example.com")


@pytest.fixture
def paths(tmp_path: Path) -> Paths:
    p = Paths(tmp_path / "home")
    p.ensure()
    return p


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    r = tmp_path / "repo"
    r.mkdir()
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=r, check=True)
    return r


class FakeClient:
    """Stands in for ClaudeSDKClient. ``script`` decides what a query does."""

    instances: list["FakeClient"] = []
    script = None  # async fn(client, text)
    hold: asyncio.Event | None = None  # the next connect waits for it
    held_fails: str | None = None  # ... and then fails with this message
    disconnect_hold: asyncio.Event | None = None  # the next disconnect waits for it

    def __init__(self, options: Any):
        self.options = options
        self.queue: asyncio.Queue = asyncio.Queue()
        self.connected = False
        self.queries: list[str] = []
        self.interrupted = False
        FakeClient.instances.append(self)

    async def connect(self, prompt=None):
        gate, FakeClient.hold = FakeClient.hold, None
        if gate is not None:
            await gate.wait()
            if FakeClient.held_fails:
                raise RuntimeError(FakeClient.held_fails)
        self.connected = True

    async def disconnect(self):
        gate, FakeClient.disconnect_hold = FakeClient.disconnect_hold, None
        if gate is not None:
            await gate.wait()
        self.connected = False

    async def query(self, text: str, session_id: str = "default"):
        self.queries.append(text)
        if FakeClient.script:
            asyncio.create_task(FakeClient.script(self, text))

    async def interrupt(self):
        self.interrupted = True

    async def receive_messages(self):
        while True:
            yield await self.queue.get()

    async def receive_response(self):
        from claude_agent_sdk import ResultMessage

        while True:
            m = await self.queue.get()
            yield m
            if isinstance(m, ResultMessage):
                return


@pytest.fixture
def fake_client():
    FakeClient.instances = []
    FakeClient.script = None
    FakeClient.hold = None
    FakeClient.held_fails = None
    FakeClient.disconnect_hold = None
    FakeClient.disconnect_hold = None
    yield FakeClient
    FakeClient.instances = []
    FakeClient.script = None
    FakeClient.hold = None
    FakeClient.held_fails = None
    FakeClient.disconnect_hold = None


@pytest.fixture
def tool_handlers(monkeypatch):
    """Build the boady MCP server and return its tools' handlers by name."""
    from boady import mcp_tools

    built: list[dict] = []
    real = mcp_tools.create_sdk_mcp_server

    def record(name, version, tools):
        built.append({t.name: t.handler for t in tools})
        return real(name, version, tools)

    monkeypatch.setattr(mcp_tools, "create_sdk_mcp_server", record)

    def build(ctx, **kw):
        mcp_tools.build_server(ctx, **kw)
        return built[-1]

    return build


@pytest.fixture
def sdk_run_tool(monkeypatch):
    """The SDK's own run_tool for the boady server: input validation against the
    published schema, the handler, and result shaping, exactly as a call from
    Claude takes them (review 11)."""
    import claude_agent_sdk

    from boady import mcp_tools

    captured = {}
    real = claude_agent_sdk.build_tool_server

    def capture(name, version, tools, run_tool):
        captured["run"] = run_tool
        return real(name, version, tools, run_tool)

    monkeypatch.setattr(claude_agent_sdk, "build_tool_server", capture)

    def build(ctx, **kw):
        mcp_tools.build_server(ctx, **kw)
        return captured["run"]

    return build
