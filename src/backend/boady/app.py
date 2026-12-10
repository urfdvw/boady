"""The Python shell: one frontend connection, one open project, one agent session.

Protocol (JSON text frames) is documented in Specs/additional_specs.md (D6).
"""

from __future__ import annotations

import asyncio
import base64
import itertools
import json
import logging
import shutil
import time
from pathlib import Path
from typing import Any, Awaitable, Callable

from claude_agent_sdk import ClaudeAgentOptions, ClaudeSDKClient

from . import commitmsg, files, github_login, gitops, identify, libraries, login, mcp_tools, pairing, permissions, projects, sync
from .agent import AgentBusy, AgentClosed, AgentSession, claude_env
from .config import PROJECT_TYPES, Paths
from .hardware import INTERRUPTED, DeviceState, HardwareBridge, HardwareError
from .proc import ProcError, run
from .mirror import Mirror
from .project_table import Project, ProjectTable
from .util import read_json, write_json
from .watcher import Watcher

log = logging.getLogger("boady.app")

VERSION = "0.1.0"
Send = Callable[[dict[str, Any]], Awaitable[None]]


class Connection:
    """A frontend connection (wraps a websocket send/close)."""

    def __init__(self, send: Send, close: Callable[[], Awaitable[None]]):
        self.send = send
        self.close = close


class App:
    def __init__(self, paths: Paths, client_factory: Callable[[ClaudeAgentOptions], Any] = ClaudeSDKClient):
        self.paths = paths
        paths.ensure()
        self.token = pairing.load_or_create_token(paths.token_file)
        self.table = ProjectTable(paths.table_file)
        self.prefs: dict[str, Any] = read_json(paths.prefs_file, {"language": "en"})
        self.client_factory = client_factory
        self.conn: Connection | None = None
        self.bridge = HardwareBridge()
        self.bridge.on_lock_change = self.push_state
        self.project: Project | None = None
        self.session: AgentSession | None = None
        self.select_required: dict[str, Any] | None = None
        self._perm_ids = itertools.count(1)
        self.pending_perms: dict[str, tuple[asyncio.Future, dict[str, Any]]] = {}
        self.tool_ctx = mcp_tools.ToolContext(
            bridge=self.bridge,
            project_dir=lambda: self.project.path if self.project else None,
            on_mirror_changed=self.push_state,
        )
        self.auth_status: dict[str, Any] = {"claude": None, "github": None}
        self.tool_ctx.on_synced = self.on_synced
        self.tool_ctx.board_error = self.board_error
        self.tool_ctx.mirror = self.mirror
        self.tool_ctx.board_info = self.board_info
        # a DeviceState is replaced on every attach/detach, so its identity names one connection
        self.tool_ctx.binding = lambda: (self.project.id if self.project else None, id(self.bridge.device), self.bridge.device.uid)
        self.tool_ctx.project_info = lambda: (self.project.type, self.project.mpy_version) if self.project else None
        self.tool_ctx.project_board = lambda: self.project.board_uid if self.project else None
        self._tasks: set[asyncio.Task] = set()
        self._state_seq = itertools.count(1)
        self._state_sent = 0
        self._identify_task: asyncio.Task | None = None
        self.watcher: Watcher | None = None
        self.setup_token: login.SetupToken | None = None
        self.gh_flow: github_login.DeviceFlow | None = None
        # GitHub device-flow login shown in Settings: {status: waiting|done|error, code?, url?, error?}
        self.gh_login: dict[str, Any] | None = None
        self._auth_checked = False

    # ------------------------------------------------------------------ io
    async def send(self, msg: dict[str, Any]) -> None:
        conn = self.conn
        if conn is None:
            return
        try:
            await conn.send(msg)
        except Exception as e:  # connection went away
            log.debug("send failed: %s", e)

    async def emit_agent(self, ev: dict[str, Any]) -> None:
        await self.send({"type": "agent_event", **ev})

    def audit(self, line: str) -> None:
        try:
            with open(self.paths.audit_log, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except OSError:
            pass

    # ---------------------------------------------------------- connection
    async def authenticate(self, conn: Connection, hello: dict[str, Any]) -> bool:
        if hello.get("type") not in ("hello", "auth") or not pairing.check_token(self.token, hello.get("token")):
            await conn.send({"type": "hello.error", "reason": "bad_token"})
            return False
        old, self.conn = self.conn, conn
        # the board state changes hands before waiting for the old page: a takeover that waits
        # for it must not clear what a newer page connected meanwhile (review 2026-12-07 #3)
        if old is not None and old is not conn:
            self.bridge.detach_frontend()
        self.bridge.attach_frontend(self.send)
        if old is not None and old is not conn:
            try:
                await old.send({"type": "replaced"})
                await old.close()
            except Exception:
                pass
        await conn.send({"type": "hello.ok", "version": VERSION})
        # checked again while not logged in: a login made outside boady counts at the next
        # page load (code review #7)
        if not self._auth_checked or not (self.auth_status.get("claude") or {}).get("logged_in"):
            await self.refresh_auth()
        await self.resync()
        return True

    async def resync(self) -> None:
        """Full state snapshot + chat history + pending approvals (after hello)."""
        await self.push_state()
        if self.session:
            await self.emit_agent({"kind": "history", "items": self.session.items, "running": self.session.running, "partial": self.session.partial})
        else:
            await self.emit_agent({"kind": "history", "items": [], "running": False, "partial": ""})
        for _, req in self.pending_perms.values():
            await self.send(req)
        if self.select_required:
            await self.send(self.select_required)

    async def disconnected(self, conn: Connection) -> None:
        if self.conn is conn:
            self.conn = None
            self.bridge.detach_frontend()
            await self.bridge.release_all()

    # --------------------------------------------------------------- state
    async def snapshot(self) -> dict[str, Any]:
        p = self.project
        state: dict[str, Any] = {
            "type": "state",
            "version": VERSION,
            "prefs": self.prefs,
            "projects": [self._project_info(x) for x in self.table.all()],
            "project": self._project_info(p) if p else None,
            "device": self.bridge.device.to_dict(),
            "serial": {"lock": self.bridge.lock_owner},
            "agent": {"running": bool(self.session and self.session.running)},
            "auth": {**self.auth_status, "github_login": self.gh_login},
            "tree": [],
            "git": {"status": [], "log": [], "remotes": []},
            "board": {"status": [], "mirror_time": None, "stale": True, "complete": False},
        }
        if p and p.path.is_dir():
            try:
                m = self.mirror()
                if m is not None:
                    meta = m.meta()
                    state["board"] = {
                        "status": m.status(sync.local_src(p.path)),
                        "mirror_time": meta.get("time"),
                        "complete": bool(meta.get("complete")),
                        "stale": not meta.get("complete") or meta.get("board_uid") != self.bridge.device.uid,
                    }
            except Exception as e:
                log.warning("mirror state failed: %s", e)
                state["board"]["error"] = str(e)  # shown in the Files tab: the marks are unknown (#70)
            try:
                state["tree"] = files.tree(p.path)
                state["git"] = {
                    "status": await gitops.status(p.path),
                    "log": await gitops.log(p.path),
                    "remotes": await gitops.remotes(p.path),
                }
            except Exception as e:
                log.warning("state failed: %s", e)
        return state

    def _project_info(self, p: Project) -> dict[str, Any]:
        return {
            "id": p.id, "name": p.name, "type": p.type, "board_uid": p.board_uid,
            "last_opened": p.last_opened, "created_at": p.created_at, "dir": p.dir,
            "permission_level": p.permission_level, "initial_sync_pending": p.initial_sync_pending,
        }

    async def push_state(self) -> None:
        """Send a full state. Building it awaits git; a snapshot overtaken meanwhile by a
        newer one or by a project switch is dropped, so an old project's state can never
        arrive after the new one's (review 13)."""
        if self.conn is None:
            return
        seq = next(self._state_seq)
        snap = await self.snapshot()
        current = self.project.id if self.project else None
        if seq < self._state_sent or (snap.get("project") or {}).get("id") != current:
            return
        self._state_sent = seq
        await self.send(snap)

    def save_prefs(self) -> None:
        write_json(self.paths.prefs_file, self.prefs)

    # ---------------------------------------------------------- approvals
    async def _ask(self, kind: str, payload: dict[str, Any]) -> tuple[bool, str]:
        rid = f"perm{next(self._perm_ids)}"
        req = {"type": "permission_request", "request_id": rid, "kind": kind, **payload}
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self.pending_perms[rid] = (fut, req)
        if self.session:
            item = {"id": rid, "kind": "permission", "request_id": rid, "perm_kind": kind, "status": "pending", **payload}
            self.session.items.append(item)
        await self.send(req)
        try:
            allowed, message = await fut
        finally:
            self.pending_perms.pop(rid, None)
        if self.session:
            for it in self.session.items:
                if it.get("id") == rid:
                    it["status"] = "allowed" if allowed else "denied"
        await self.emit_agent({"kind": "permission_resolved", "request_id": rid, "allowed": allowed})
        return allowed, message

    async def ask_tool_permission(self, tool: str, tinput: dict[str, Any], tool_use_id: str) -> tuple[bool, str]:
        return await self._ask("tool", {"tool": tool, "input": tinput, "tool_use_id": tool_use_id})

    def resolve_permission(self, rid: str, allow: bool, message: str = "") -> None:
        entry = self.pending_perms.get(rid)
        if entry and not entry[0].done():
            entry[0].set_result((allow, message))

    def deny_all_permissions(self, message: str) -> None:
        for rid in list(self.pending_perms):
            self.resolve_permission(rid, False, message)

    # ------------------------------------------------------------- projects
    async def open_project(self, project_id: str, announce: bool = True) -> Project:
        p = self.table.get(project_id)
        if p is None:
            raise projects.ProjectError("unknown_project")
        if not p.path.is_dir():
            raise projects.ProjectError("project_dir_missing")
        actual = projects.read_type(p.path)
        if actual is None:
            raise projects.ProjectError("boady_json_missing")
        if actual != p.type:
            p = self.table.update(p.id, type=actual)
        if self.project and self.project.id == p.id and self.session:
            self.select_required = None
            return p
        await self.close_project()
        self.project = self.table.update(p.id, last_opened=time.time())
        self.select_required = None
        server, names = mcp_tools.build_server(self.tool_ctx)
        pid = p.id
        self.session = AgentSession(
            self.project, self.emit_agent, self.ask_tool_permission, server, names,
            env=claude_env(self.paths.claude_token_file), audit=self.audit, client_factory=self.client_factory,
            level_of=lambda: (self.table.get(pid).permission_level if self.table.get(pid) else permissions.DEFAULT_LEVEL),
            virtual_board=lambda: bool(self.bridge.device.virtual),
        )
        self.session.on_turn_end = self._turn_ended
        self.session.on_tool_result = self.push_state
        self.watcher = Watcher(p.path, lambda paths, pid=pid: self.files_changed(pid, paths))
        self.watcher.start()
        if announce:
            await self.resync()
        return self.project

    async def files_changed(self, project_id: str, paths: list[str]) -> None:
        """Seamless local git <-> UI (D49): tell the page which files changed on disk."""
        if not self.project or self.project.id != project_id:
            return
        await self.send({"type": "files.changed", "project": project_id, "paths": paths})
        await self.push_state()

    async def close_project(self) -> None:
        if self.watcher:
            await self.watcher.stop()
            self.watcher = None
        if self.session:
            self.deny_all_permissions("Project closed.")
            await self.bridge.cancel_all("Project closed.")
            await self.session.close()
        self.session = None
        self.project = None

    async def _turn_ended(self) -> None:
        await self.bridge.release_all()
        self.deny_all_permissions("Turn ended.")
        await self.push_state()

    # ------------------------------------------------------------- dispatch
    async def handle(self, msg: dict[str, Any], conn: Connection | None = None) -> None:
        t = msg.get("type")
        try:
            if t == "user_message":
                await self.on_user_message(str(msg.get("text", "")))
            elif t == "interrupt":
                await self.on_interrupt()
            elif t == "permission_reply":
                self.resolve_permission(str(msg.get("request_id")), bool(msg.get("allow")), str(msg.get("message", "")))
            elif t == "hw.response":
                self.bridge.handle_response(msg)
            elif t == "serial.data":
                data = base64.b64decode(msg["b64"]) if "b64" in msg else str(msg.get("data", "")).encode()
                await self.bridge.serial_data(str(msg.get("port", "repl")), data)
            elif t == "device.attached":
                await self.on_device_attached(msg)
            elif t == "device.detached":
                await self.on_device_detached()
            elif t == "device.update":
                d = self.bridge.device
                if "channel" in msg and msg["channel"] in ("msc", "serial", None):
                    d.channel = msg["channel"]  # an update without it (fs only) keeps it
                if msg.get("fs") in ("serial", "msc", "switch"):
                    first = d.fs is None
                    d.fs = msg.get("fs")
                    pending = self._identify_task is not None and not self._identify_task.done()
                    if first and d.uid and d.runtime == "circuitpython" and not d.identifying and not pending:
                        # the CircuitPython connect flow is complete (D51): now the project
                        # (a task still pending from the attach sees the access itself)
                        self._identify_task = self._spawn(self.project_for_device())
                await self.push_state()
            elif t and t.startswith("project.") or t == "action":
                await self.on_action(msg, conn)
            elif t == "hello":
                await self.resync()
            else:
                await self.send({"type": "error", "error": f"unknown message type: {t}"})
        except Exception as e:
            log.exception("handling %s failed", t)
            await self.send({"type": "error", "error": str(e)})

    async def on_user_message(self, text: str) -> None:
        if not text.strip():
            return
        if self.session is None:
            await self.send({"type": "error", "error": "no_project"})
            return
        session = self.session
        try:
            await session.send(text)
        except AgentBusy:
            # the running turn goes on; this message is not sent (code review #42)
            await self.emit_agent({"kind": "item", "item": {"id": f"n{time.time()}", "kind": "notice", "level": "error", "text": "agent_busy"}})
            return
        except AgentClosed:
            # its project was closed while the message started: dropped, and nothing of it
            # reaches the chat of the project open now (review 2026-12-05 #5)
            log.info("a message for a closed project was dropped")
            return
        except Exception as e:
            if self.session is not session:
                log.warning("a closed project's message failed to start: %s", e)
                return
            await self.emit_agent({"kind": "item", "item": {"id": f"n{time.time()}", "kind": "notice", "level": "error", "text": f"Claude Code could not start: {e}"}})
            await self.emit_agent({"kind": "turn_end", "result": {"is_error": True, "subtype": "start_failed"}})
            session.running = False
            await session.close()
        await self.push_state()

    async def on_interrupt(self) -> None:
        self.deny_all_permissions("Interrupted by the user.")
        await self.bridge.cancel_all(INTERRUPTED, turn_only=True)
        if self.session:
            await self.session.interrupt()
        await self.bridge.release_all()

    def _spawn(self, coro) -> asyncio.Task:
        task = asyncio.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def notice(self, text: str, level: str = "info") -> None:
        item = {"id": f"n{time.time_ns()}", "kind": "notice", "level": level, "text": text}
        if self.session:
            self.session.items.append(item)
        await self.emit_agent({"kind": "item", "item": item})

    async def on_device_attached(self, msg: dict[str, Any]) -> None:
        if self._identify_task:
            self._identify_task.cancel()
        d = DeviceState(attached=True)
        d.usb = dict(msg.get("usb") or {})
        d.ports = [p for p in msg.get("ports", ["repl"]) if p in ("repl", "data")]
        virtual = msg.get("virtual")
        self.bridge.device = d
        if isinstance(virtual, dict) and virtual.get("uid"):
            # a virtual board is never identified: its data is known since it was created (D52)
            d.virtual = str(virtual.get("id") or virtual["uid"])
            d.uid = str(virtual["uid"]).upper()
            d.runtime = str(virtual.get("runtime") or "")
            d.version = virtual.get("version")
            mpy = virtual.get("mpy")
            d.mpy_version = int(mpy) if isinstance(mpy, int) or (isinstance(mpy, str) and mpy.isdigit()) else None
            await self.push_state()
            self._identify_task = self._spawn(self.project_for_device())
            return
        await self.push_state()
        self._identify_task = self._spawn(self.identify_and_bind())

    async def on_device_detached(self) -> None:
        """The connect screen covers the app; the project, its session and a running
        turn stay as they are until a board connects again (D51)."""
        if self._identify_task:
            self._identify_task.cancel()
            self._identify_task = None
        await self.bridge.cancel_all("Device detached.")
        self.bridge.device = DeviceState()
        await self.bridge.release_all()
        await self.push_state()

    async def identify_and_bind(self) -> None:
        """Identification call (real boards only), then the board -> project flow."""
        d = self.bridge.device
        d.identifying, d.error = True, None
        await self.push_state()
        try:
            server, _ = mcp_tools.build_server(self.tool_ctx, only={"read_repl", "write_repl"}, check_board=False)
            info = await identify.identify(server, self.paths.home / "identify", self.paths.claude_token_file, self.client_factory)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log.warning("identification failed: %s", e)
            if self.bridge.device is d:
                d.identifying, d.error = False, f"identify_failed: {e}"
                await self.bridge.release_all()
                await self.push_state()
            return
        if self.bridge.device is not d:
            return
        await self.bridge.release_all()
        d.identifying = False
        d.uid, d.runtime, d.version, d.mpy_version = info["uid"], info["runtime"], info["version"], info["mpy_version"]
        await self.push_state()
        await self.project_for_device()

    async def project_for_device(self) -> None:
        """Spec「项目工作流 / 连接完成后」and「中途断开」. A CircuitPython board is connected
        only once the frontend reports its filesystem access (code review #11): until then
        nothing is opened, closed or rebound (a board left on the help page changes nothing)."""
        d = self.bridge.device
        uid, runtime = d.uid, d.runtime
        if not uid:
            return
        if runtime == "circuitpython" and not d.fs:
            return
        if runtime not in PROJECT_TYPES:
            d.error = f"unsupported_runtime: {runtime}"
            await self.push_state()
            return
        p = self.project and self._fresh_type(self.project)
        if p is not None and p.board_uid in (None, uid):
            # the same board again (resume), or the project being created binds this board
            if p.type != runtime:
                await self.runtime_mismatch(p, runtime)
                return
            self.project = self.table.update(p.id, board_uid=uid, mpy_version=d.mpy_version)
            await self.project_ready()
            return
        if p is not None:
            # another board: the current project is closed, then start over
            await self.on_interrupt()
            await self.close_project()
        cands = self.table.by_uid(uid)
        if len(cands) == 1:
            c = self._fresh_type(cands[0])
            if c.type != runtime:
                await self.runtime_mismatch(c, runtime)
                return
            await self.open_project(c.id)
            self.project = self.table.update(c.id, mpy_version=d.mpy_version)
            await self.project_ready()
            return
        self.select_required = {
            "type": "project.select_required",
            "reason": "multiple_projects" if cands else "unknown_board",
            "uid": uid,
            "runtime": runtime,
            "candidates": [self._project_info(c) for c in cands] if cands else None,
        }
        await self.resync()

    def mirror(self) -> Mirror | None:
        return Mirror(self.paths.mirrors_dir / self.project.id) if self.project else None

    def board_info(self) -> Any:
        m = self.mirror()
        return libraries.board_from_boot_out(m.boot_out() if m else None)

    def board_error(self) -> str | None:
        """Reason why the connected board must not be written to for the open project."""
        d, p = self.bridge.device, self.project
        if p is None or not d.attached:
            return None
        if not d.uid:
            return "The board has not been identified yet."
        if d.runtime != p.type:
            return f"runtime_mismatch: the board runs {d.runtime}, the project is {p.type}."
        if p.board_uid and p.board_uid != d.uid:
            return f"board_other_project: the connected board ({d.uid}) is bound to another project, not to '{p.name}' ({p.board_uid})."
        return None

    def _fresh_type(self, p: Project) -> Project:
        """``p`` with its type re-read from ``boady.json``: the table only caches it, and a
        pulled commit can change the file, so the board is checked against the file
        itself (code review #49)."""
        actual = projects.read_type(p.path) if p.path.is_dir() else None
        if actual is not None and actual != p.type:
            p = self.table.update(p.id, type=actual)
        return p

    async def runtime_mismatch(self, p: Project, runtime: str) -> None:
        """Stop everything, tell the user, back to the project page."""
        await self.on_interrupt()
        await self.close_project()
        self.select_required = {
            "type": "project.select_required",
            "reason": "runtime_mismatch",
            "uid": self.bridge.device.uid,
            "runtime": runtime,
            "expected": p.type,
            "project": p.name,
            "candidates": None,
        }
        await self.resync()

    async def project_ready(self) -> None:
        """Project and board determined: resume the session, read the board into the mirror."""
        await self.push_state()
        if self.session:
            try:
                await self.session.connect()
            except AgentClosed:
                return  # its project was closed meanwhile: the one open now has its own start
            except Exception as e:
                await self.notice(f"Claude Code could not start: {e}", "error")
        try:
            res = await mcp_tools.refresh_mirror(self.tool_ctx)
        except HardwareError as e:
            await self.notice(f"refresh_failed: {e}", "error")
            return
        await self.notice("mirror_refreshed: " + json.dumps({k: res.get(k) for k in ("files", "unsaved")}), "info")

    async def on_synced(self, direction: str, result: dict[str, Any]) -> None:
        summary = {k: len(v) for k, v in result.items() if isinstance(v, list)}
        self.bridge.device.last_sync = {"time": time.time(), "direction": direction, "summary": summary}
        if "channel" in result:
            self.bridge.device.channel = result["channel"]

    async def _after_login(self) -> dict[str, Any]:
        """A new login: the open session starts its next turn with the new token."""
        await self.refresh_auth()
        if self.session:
            self.session.env = claude_env(self.paths.claude_token_file)
        await self.push_state()
        return self.auth_status

    async def github_login_start(self) -> dict[str, Any]:
        """``gh auth login --web``: the code and page go to the frontend; the end of the
        flow (signed in and ``gh auth setup-git`` done, or an error) updates the state."""
        gh = github_login.gh_command()
        if gh is None:
            raise github_login.GithubLoginError("gh_missing: install the GitHub CLI (gh)")
        if self.gh_flow:
            self.gh_flow.cancel()

        async def done(error: str | None) -> None:
            if self.gh_flow is not flow:
                return  # cancelled or replaced
            self.gh_flow = None
            self.gh_login = {"status": "error", "error": error} if error else {"status": "done"}
            await self.refresh_auth()
            await self.push_state()

        flow = self.gh_flow = github_login.DeviceFlow(gh, done)
        try:
            shown = await flow.start()
        except github_login.GithubLoginError:
            if self.gh_flow is flow:
                self.gh_flow = None
            raise
        self.gh_login = {"status": "waiting", **shown}
        await self.push_state()
        return shown

    async def refresh_auth(self) -> dict[str, Any]:
        claude = await login.status(self.paths.claude_token_file)
        gh: dict[str, Any] = {"installed": shutil.which("gh") is not None, "logged_in": False}
        if gh["installed"]:
            res = await run(["gh", "auth", "status"], timeout=20)
            gh["logged_in"] = res.ok
        self.auth_status = {"claude": claude, "github": gh}
        self._auth_checked = True
        return self.auth_status

    # --------------------------------------------------------------- actions
    async def reply_to(self, conn: Connection | None, msg: dict[str, Any]) -> None:
        """Answer the connection that asked; drop the answer if it was replaced meanwhile."""
        if conn is None:
            await self.send(msg)
        elif conn is self.conn:
            try:
                await conn.send(msg)
            except Exception as e:
                log.debug("reply failed: %s", e)

    async def on_action(self, msg: dict[str, Any], conn: Connection | None = None) -> None:
        rid = msg.get("id")
        name = msg.get("type") if msg.get("type") != "action" else msg.get("action")
        params = msg.get("params") or {}
        try:
            result = await self.run_action(str(name), params)
            await self.reply_to(conn, {"type": "action.result", "id": rid, "ok": True, "result": result})
        except (projects.ProjectError, files.PathError, ProcError, ValueError, HardwareError, libraries.LibraryError, sync.SrcPathError, login.LoginError, github_login.GithubLoginError) as e:
            await self.reply_to(conn, {"type": "action.result", "id": rid, "ok": False, "error": str(e)})
        except Exception as e:
            log.exception("action %s failed", name)
            await self.reply_to(conn, {"type": "action.result", "id": rid, "ok": False, "error": str(e)})

    def _root(self) -> Path:
        if self.project is None:
            raise projects.ProjectError("no_project")
        return self.project.path

    # actions on the open project's files, git or board: refused if the page meant another project
    _PROJECT_SCOPED = ("file.", "git.", "lib.", "board.", "project.set_permission", "project.initial_sync")

    async def run_action(self, name: str, p: dict[str, Any]) -> Any:
        if name.startswith(self._PROJECT_SCOPED) and "project" in p:
            if p["project"] != (self.project.id if self.project else None):
                raise projects.ProjectError("project_changed")
        # --- onboarding (project.*): a board is connected and identified (D51) ---
        if name == "project.create":
            board = self._board()
            root = await projects.create(self.paths.projects_dir, p.get("name", ""), board[1])
            proj = self.table.add(root.name, root, board[1])
            self.table.update(proj.id, board_uid=board[0], mpy_version=board[2], initial_sync_pending=True)
            out: dict[str, Any] = {"project": self._project_info(self.table.get(proj.id))}
            if p.get("github"):
                try:
                    out["github"] = await projects.create_github_remote(root, root.name, private=not p.get("public"))
                except projects.ProjectError as e:
                    out["github_error"] = str(e)
            self._same_board(board)
            await self.open_project(proj.id)
            if "github_error" in out:
                # the project page is gone by now: the chat keeps the message (code review #12)
                await self.notice(f"github_failed: {out['github_error']}", "error")
            await self.project_ready()
            return out
        if name == "project.clone":
            board = self._board()
            taken = {x.name for x in self.table.all()}
            root, pname, ptype = await projects.clone(self.paths.projects_dir, p.get("url", ""), taken, board[1])
            proj = self.table.add(pname, root, ptype)
            self.table.update(proj.id, board_uid=board[0], mpy_version=board[2], initial_sync_pending=True)
            self._same_board(board)
            await self.open_project(proj.id)
            await self.project_ready()
            return {"project": self._project_info(self.table.get(proj.id))}
        if name == "project.select":
            # opened from the list while a board is connected: the project now belongs to it
            proj = self.table.get(str(p.get("id")))
            if proj is None:
                raise projects.ProjectError("unknown_project")
            proj = self._fresh_type(proj)
            runtime = self._board_runtime()
            if proj.type != runtime:
                raise projects.ProjectError(f"runtime_mismatch: the project is {proj.type}, the board runs {runtime}")
            self.table.update(proj.id, board_uid=self.bridge.device.uid, mpy_version=self.bridge.device.mpy_version)
            await self.open_project(proj.id)
            await self.project_ready()
            return {"project": self._project_info(self.table.get(proj.id))}
        if name == "project.initial_sync":
            assert_open = self._root()
            proj = self.project
            assert proj is not None and assert_open
            if not proj.initial_sync_pending:
                raise projects.ProjectError("initial_sync_done")
            direction = p.get("direction")
            if direction not in ("to_local", "to_board", "none"):
                raise ValueError("invalid direction")
            if direction == "to_local":
                res = await mcp_tools.discard_changes(self.tool_ctx)
            elif direction == "to_board":
                res = await mcp_tools.save_to_device(self.tool_ctx)
            else:
                res = {}
            done = self.table.update(proj.id, initial_sync_pending=False)
            if self.project is not None and self.project.id == proj.id:  # never undo a switch made meanwhile (#32)
                self.project = done
            await self.push_state()
            return res
        if name == "project.set_permission":
            level = p.get("level")
            if level not in permissions.LEVELS:
                raise ValueError("invalid permission level")
            self.project = self.table.update(self._open_project().id, permission_level=level)
            await self.push_state()
            return {}
        if name == "project.delete":
            if p.get("confirm") is not True:
                raise ValueError("confirmation required")
            proj = self.table.get(str(p.get("id")))
            if proj is None:
                raise projects.ProjectError("unknown_project")
            if self.project and self.project.id == proj.id:
                await self.close_project()
            projects.delete_dir(self.paths.projects_dir, proj.path)
            Mirror(self.paths.mirrors_dir / proj.id).clear()
            self.table.remove(proj.id)
            await self.resync()
            return {}
        # --- files (local git, seamless with the UI) ---
        if name == "file.read":
            return files.read(self._root(), str(p.get("path", "")))
        if name == "file.write":
            files.write(self._root(), str(p.get("path", "")), str(p.get("text", "")))
            await self._after_file_change()
            return {}
        if name == "file.create":
            files.create(self._root(), str(p.get("path", "")), bool(p.get("dir")))
            await self._after_file_change()
            return {}
        if name == "file.delete":
            files.delete(self._root(), str(p.get("path", "")))
            await self._after_file_change()
            return {}
        if name == "file.rename":
            files.rename(self._root(), str(p.get("from", "")), str(p.get("to", "")))
            await self._after_file_change()
            return {}
        # --- board: save / discard per file, refresh, diff (D49) ---
        if name == "board.save":
            return await mcp_tools.save_to_device(self.tool_ctx, self._paths_param(p))
        if name == "board.discard":
            return await mcp_tools.discard_changes(self.tool_ctx, self._paths_param(p))
        if name == "board.refresh":
            return await mcp_tools.refresh_mirror(self.tool_ctx)
        if name == "board.diff":
            return mcp_tools.device_diff(self.tool_ctx, str(p.get("path") or "") or None)
        # --- git: pull, commit+push, publish ---
        if name == "git.diff":
            return {"diff": await gitops.diff(self._root(), p.get("path"))}
        if name == "git.pull":
            out = await gitops.pull(self._root())
            await self.push_state()
            return {"output": out}
        if name == "git.commit_push":
            res = await gitops.commit_push(self._root(), str(p.get("message") or ""), self._generate_message)
            await self.push_state()
            return res
        if name == "git.publish":
            proj = self._open_project()
            if await gitops.remotes(proj.path):
                raise projects.ProjectError("already_published")
            out = await projects.create_github_remote(proj.path, proj.name, private=not p.get("public"))
            await self.push_state()
            return {"output": out}
        # --- libraries (local git src/lib) ---
        if name.startswith("lib."):
            src = sync.local_src(self._root())
            ptype = self.project.type if self.project else ""
            board = self.board_info()
            if name == "lib.list":
                return {"libraries": await libraries.list_installed(ptype, src, board=board)}
            if name == "lib.search":
                return {"results": await libraries.search(ptype, src, str(p.get("query", "")), board=board)}
            if name == "lib.install":
                out = await libraries.install(ptype, src, list(p.get("names") or []), self.project.mpy_version if self.project else None, board=board)
            elif name == "lib.update":
                out = await libraries.update(ptype, src, board=board)
            elif name == "lib.uninstall":
                out = await libraries.uninstall(ptype, src, list(p.get("names") or []), board=board)
            else:
                raise ValueError(f"unknown action: {name}")
            await self.push_state()
            return {"output": out}
        # --- login (Claude, required at the first start) ---
        if name == "login.start":
            if self.setup_token:
                self.setup_token.close()
            self.setup_token = login.SetupToken(self.paths.claude_token_file)
            try:
                url = await self.setup_token.start()
            except login.LoginError:
                self.setup_token.close()
                self.setup_token = None
                raise
            return {"url": url}
        if name == "login.code":
            if not self.setup_token:
                raise login.LoginError("not_started")
            try:
                await self.setup_token.submit(str(p.get("code", "")))
            finally:
                self.setup_token.close()
                self.setup_token = None
            return await self._after_login()
        if name == "login.token":
            login.save_token(self.paths.claude_token_file, str(p.get("token", "")))
            return await self._after_login()
        if name == "login.status":
            return await self._after_login()
        if name == "github.start":
            return await self.github_login_start()
        if name == "github.cancel":
            if self.gh_flow:
                self.gh_flow.cancel()
                self.gh_flow = None
            self.gh_login = None
            await self.push_state()
            return {}
        if name == "login.cancel":
            if self.setup_token:
                self.setup_token.close()
                self.setup_token = None
            return {}
        # --- settings ---
        if name == "prefs.set":
            for k in ("language",):
                if k in p:
                    self.prefs[k] = p[k]
            self.save_prefs()
            await self.push_state()
            return {}
        if name == "pairing.reset":
            self.token = pairing.reset_token(self.paths.token_file)
            return {"token": self.token}
        if name == "auth.status":
            await self.refresh_auth()
            await self.push_state()
            return self.auth_status
        if name == "state.refresh":
            await self.push_state()
            return {}
        raise ValueError(f"unknown action: {name}")

    def _open_project(self) -> Project:
        if self.project is None:
            raise projects.ProjectError("no_project")
        return self.project

    def _board_runtime(self) -> str:
        return self._board()[1]

    def _board(self) -> tuple[str, str, int | None]:
        """(uid, runtime, .mpy version) of the connected, identified board."""
        d = self.bridge.device
        if not d.attached or not d.uid or d.runtime not in PROJECT_TYPES:
            raise projects.ProjectError("no_board: connect and identify a board first")
        return d.uid, d.runtime, d.mpy_version

    def _same_board(self, board: tuple[str, str, int | None]) -> None:
        """After a long wait (git, clone, GitHub): the board the project was made for is
        still the connected one, or the project is left in the list, bound to that board,
        and not opened for another (code review, #32)."""
        d = self.bridge.device
        if not d.attached or d.uid != board[0]:
            raise projects.ProjectError("board_changed: the project was created for the board connected when you started; it is in the project list")

    @staticmethod
    def _paths_param(p: dict[str, Any]) -> list[str] | None:
        paths = p.get("paths")
        if paths is None:
            return None
        if not isinstance(paths, list) or not all(isinstance(x, str) for x in paths):
            raise ValueError("paths must be a list of src-relative paths")
        return paths

    async def _after_file_change(self) -> None:
        # the page learns about its own change at once; a state goes out even when the
        # scan sees no net change (a file made and removed between two scans)
        if not (self.watcher and await self.watcher.poll()):
            await self.push_state()

    async def _generate_message(self, stat: str, diff: str) -> str:
        return await commitmsg.generate(stat, diff, self.paths.home / "commitmsg", self.paths.claude_token_file, self.client_factory)


def dumps(msg: dict[str, Any]) -> str:
    return json.dumps(msg, ensure_ascii=False, default=str)
