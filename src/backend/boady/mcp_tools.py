"""The ``boady`` in-process MCP server: abstract file and serial tools.

Project type and transport differences are handled entirely by the frontend;
these tools do not distinguish them. File workflow (D49): the mirror is the board's
trusted copy; save = local src/ -> board (per file), discard = mirror -> local src/.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable

from claude_agent_sdk import create_sdk_mcp_server
from claude_agent_sdk import tool as sdk_tool

from . import libraries, sync
from .hardware import TURN_REQUEST, HardwareBridge, HardwareError
from .mirror import Mirror, ignored

_CTRL = re.compile(r"\\x0([1-4])")

log = logging.getLogger("boady.tools")


_TRAILING_ENTER = re.compile(r"(?:\\r|\\n)+$")


def decode_ctrl(data: str) -> str:
    r"""Turn literal ``\x01``..``\x04`` escapes into Ctrl-A..Ctrl-D, and a literal
    ``\r`` / ``\n`` at the very end into Enter.

    Models sometimes write Enter the same way as the Ctrl escapes (a backslash
    followed by ``r``). Only the end of ``data`` is decoded: there it can never be
    meaningful Python, while ``\n`` inside the code (e.g. ``exec("a\nb")``) must
    stay a Python escape.
    """
    data = _TRAILING_ENTER.sub(lambda m: "\r" * max(1, m.group(0).count("\\r")), data)
    return _CTRL.sub(lambda m: chr(int(m.group(1))), data)


_WAIT_TAIL = re.compile(r"(?:\\r|\\n)+$")


def decode_wait_for(text: str) -> str:
    r"""``wait_for`` written the way the prompt teaches writing: ``\x01``..``\x04``
    anywhere, and a run of ``\r`` / ``\n`` escapes at the very end (a line end), become
    the real characters. Elsewhere ``\n`` stays literal: ``repr()`` output such as
    ``'done\n'`` contains it (review 10)."""
    text = _WAIT_TAIL.sub(lambda m: m.group(0).replace("\\r", "\r").replace("\\n", "\n"), text)
    return _CTRL.sub(lambda m: chr(int(m.group(1))), text)


def _wait_arg(w: Any) -> str | list[str] | None:
    if isinstance(w, list):
        return [decode_wait_for(str(x)) for x in w if x] or None
    return decode_wait_for(str(w)) if w else None


@dataclass
class ToolContext:
    bridge: HardwareBridge
    project_dir: Callable[[], Path | None]
    on_mirror_changed: Callable[[], Awaitable[None]]
    on_synced: Callable[[str, dict[str, Any]], Awaitable[None]] | None = None
    # (project type, .mpy version) of the open project, or None
    project_info: Callable[[], tuple[str, int | None] | None] = lambda: None
    # why the connected board must not be used with the open project, or None
    board_error: Callable[[], str | None] = lambda: None
    # the open project's mirror (the board's trusted copy), or None
    mirror: Callable[[], Mirror | None] = lambda: None
    # identity of (open project, connected board): an operation started for one never
    # continues for another (review 14)
    binding: Callable[[], Any] = lambda: None
    # (CircuitPython version, board id) from the mirror's boot_out.txt, for circup
    board_info: Callable[[], Any] = lambda: None
    # the board UID the open project is bound to, or None
    project_board: Callable[[], str | None] = lambda: None


def _ok(data: Any) -> dict[str, Any]:
    return {"content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False)}]}


def _err(msg: str) -> dict[str, Any]:
    return {"content": [{"type": "text", "text": json.dumps({"error": msg})}], "is_error": True}


READ_SCHEMA = {
    "type": "object",
    "properties": {
        "since": {"type": "integer", "description": "Cursor (byte position) to read from; use the cursor returned by a write."},
        "tail": {"type": "integer", "description": "Only return the last N lines."},
        "wait_for": {
            "anyOf": [{"type": "string"}, {"type": "array", "items": {"type": "string"}}],
            "description": "Wait until this text (or any of these texts) appears after `since`; `match` tells which came first. "
            "\\x01-\\x04, \\r and \\n may be written as escapes.",
        },
        "timeout_ms": {"type": "integer", "description": "Max wait for `wait_for` (default 0)."},
    },
}
WRITE_SCHEMA = {
    "type": "object",
    "properties": {"data": {"type": "string", "description": "Text to write. \\x01-\\x04 mean Ctrl-A..Ctrl-D. End a line with a real carriage return (Enter); a trailing backslash-r is also accepted as Enter."}},
    "required": ["data"],
}


def _read_channel(res: Any) -> dict[str, Any]:
    """How the board was read: over serial the raw REPL interrupted the program,
    over the CIRCUITPY drive it kept running (review 10)."""
    ch = (res or {}).get("channel")
    return {"channel": ch, "program_stopped": ch != "msc"} if ch in ("msc", "serial") else {}


def _src(root: Path) -> Path:
    try:
        return sync.local_src(root)
    except sync.SrcPathError as e:
        raise HardwareError(str(e)) from e


def _bound(ctx: ToolContext) -> Callable[[], None]:
    """A check for after every wait: the project and the board are still the ones the
    operation started with, or it stops before writing anything more."""
    start = ctx.binding()

    def check() -> None:
        if ctx.binding() != start:
            raise HardwareError("project_changed: another project or board was selected while this ran; it stopped without writing anything more.")

    return check


def _check_board(ctx: ToolContext) -> None:
    err = ctx.board_error()
    if err:
        raise HardwareError(err)


def _open(ctx: ToolContext) -> tuple[Path, Mirror]:
    root, m = ctx.project_dir(), ctx.mirror()
    if root is None or m is None:
        raise HardwareError("No project is open.")
    return root, m


def _scope(paths: list[str] | None, default: list[str]) -> list[str]:
    if paths is None:
        return default
    bad = [p for p in paths if sync.canonical_rel(p) is None]
    if bad:
        raise HardwareError(f"paths must be plain src-relative paths like 'lib/x.py' (got {bad[0]!r})")
    skipped = [p for p in paths if ignored(p)]
    if skipped:
        raise HardwareError("These files are never saved or discarded: " + ", ".join(sorted(skipped)))
    return sorted(set(paths))


def _check_spellings(need: list[str], delete: list[str], board: dict[str, str]) -> None:
    """A new file whose name differs only in case or Unicode form from a board file that
    stays is the same file on a CircuitPython (FAT) board: writing it overwrites that
    file, and deleting the old spelling later deletes both (code review #41). Refused
    unless both spellings are saved together (the deletion runs first)."""
    staying: dict[str, list[str]] = {}
    folders: dict[str, set[str]] = {}  # the folders of staying files, by key (code review #63)
    for q in board:
        if q not in delete:
            staying.setdefault(sync.name_key(q), []).append(q)
            parts = q.split("/")
            for i in range(1, len(parts)):
                d = "/".join(parts[:i])
                folders.setdefault(sync.name_key(d), set()).add(d)
    seen: dict[str, str] = {}
    for p in need:
        if p in board:
            continue
        key = sync.name_key(p)
        other = [q for q in staying.get(key, []) if q != p] or ([seen[key]] if key in seen else [])
        if other:
            raise HardwareError(f"save_case_collision: {p} and {other[0]}")
        # a folder of another spelling that stays: lib/a.py would land in Lib/ on the board
        parts = p.split("/")
        for i in range(1, len(parts)):
            d = "/".join(parts[:i])
            spelled = sorted(folders.get(sync.name_key(d), set()) - {d})
            if spelled:
                raise HardwareError(f"save_case_collision: {d} and {spelled[0]}")
        seen[key] = p


def _ready_mirror(ctx: ToolContext, m: Mirror) -> None:
    meta = m.meta()
    if not meta.get("complete") or meta.get("board_uid") != ctx.bridge.device.uid:
        raise HardwareError("refresh_needed: the mirror does not describe the connected board yet; call refresh_from_device first")


_mirror_locks: dict[Path, asyncio.Lock] = {}


def _mirror_lock(m: Mirror) -> asyncio.Lock:
    """One at a time per mirror: refresh, save and discard. A refresh that read the board
    before a save wrote it must not replace the mirror after the save, and a save must
    not plan from a mirror a refresh is rebuilding (code review, #24)."""
    return _mirror_locks.setdefault(m.root.resolve(), asyncio.Lock())


async def _locked(ctx: ToolContext, run: Callable[[Path, Mirror, Callable[[], None]], Awaitable[dict[str, Any]]]) -> dict[str, Any]:
    """Run ``run(root, mirror, still)`` holding the mirror's lock. The project and the
    board are taken before the wait and checked right after it: an operation queued
    behind another never runs on a project opened meanwhile (code review, #33)."""
    root, m = _open(ctx)
    still = _bound(ctx)
    async with _mirror_lock(m):
        still()
        ctx.bridge.check_turn()  # an agent call queued behind the lock when Stop came (#47)
        return await run(root, m, still)


async def refresh_mirror(ctx: ToolContext) -> dict[str, Any]:
    """Read every board file into the mirror (the local src/ is not touched)."""
    return await _locked(ctx, lambda root, m, still: _refresh_mirror(ctx, root, m, still))


async def _refresh_mirror(ctx: ToolContext, root: Path, m: Mirror, still: Callable[[], None]) -> dict[str, Any]:
    if not ctx.bridge.connected:
        raise HardwareError("Device not connected.")
    _check_board(ctx)
    src = _src(root)
    # only copies the mirror really holds: a hash whose content is lost would come back as
    # `same` and the file would drop out of a mirror marked complete (code review #56)
    known = m.intact() if m.meta().get("board_uid") == ctx.bridge.device.uid else {}
    res = await ctx.bridge.request("fs.read_all", {"known": known}, timeout=300) or {}
    still()
    log.debug("fs.read_all: read %s, same %s (known %s)", sorted((res.get("files") or {}).keys()), res.get("same"), sorted(known))
    board: dict[str, bytes] = {}
    for rel, b64 in (res.get("files") or {}).items():
        rel = rel.strip("/")
        if rel and not sync.excluded(rel):
            board[rel] = base64.b64decode(b64)
    for rel in res.get("same") or []:
        if isinstance(rel, str) and rel in known and rel not in board and not sync.excluded(rel):
            data = m.read(rel)
            if data is None:  # lost since: never mark a mirror complete without the file
                raise ValueError(f"mirror_damaged: the stored copy of {rel!r} is missing; refresh again")
            board[rel] = data
    m.replace_all(board, ctx.bridge.device.uid)
    status = m.status(src)
    out: dict[str, Any] = {
        "files": len(board),
        "unsaved": len(status),
        "local_only": [e["path"] for e in status if e["status"] == "local_only"],
        "board_only": [e["path"] for e in status if e["status"] == "board_only"],
        "modified": [e["path"] for e in status if e["status"] == "modified"],
        **_read_channel(res),
    }
    if ctx.on_synced:
        await ctx.on_synced("refresh", {k: out[k] for k in ("local_only", "board_only", "modified")})
    await ctx.on_mirror_changed()
    return out


async def save_to_device(ctx: ToolContext, paths: list[str] | None = None) -> dict[str, Any]:
    """Save: make the board equal to local src/ for ``paths`` (default: every unsaved
    file). Files local has are written, files only the board has are deleted
    (``boot_out.txt`` never). The plan comes from the mirror; the board is not read."""
    return await _locked(ctx, lambda root, m, still: _save_to_device(ctx, paths, root, m, still))


async def _save_to_device(ctx: ToolContext, paths: list[str] | None, root: Path, m: Mirror, still: Callable[[], None]) -> dict[str, Any]:
    if not ctx.bridge.connected:
        raise HardwareError("Device not connected.")
    _check_board(ctx)
    _ready_mirror(ctx, m)
    src = _src(root)
    snap = {rel: data for rel, data in sync.snapshot(src).items() if not ignored(rel)}
    board = {rel: h for rel, h in m.files().items() if not ignored(rel)}
    unsaved = m.unsaved(src)
    scope = _scope(paths, unsaved)
    need = [p for p in scope if p in snap and sync.sha256(snap[p]) != board.get(p)]
    delete = [p for p in scope if p not in snap and p in board]
    _check_spellings(need, delete, board)
    since = ctx.bridge.buffers["repl"].end
    if not need and not delete:
        return {"written": [], "deleted": [], "since": since, "unsaved": len(unsaved)}
    files = {rel: base64.b64encode(snap[rel]).decode() for rel in need}
    m.set_complete(False)  # until the save is known to have finished (code review #4)
    try:
        res = await ctx.bridge.request("fs.apply", {"files": files, "delete": delete}, timeout=600) or {}
        still()  # the mirror belongs to the board the files went to
    except BaseException:
        await ctx.on_mirror_changed()  # the page shows the mirror as stale
        raise
    written = [p for p in res.get("written", need) if p in snap]
    deleted = [p for p in res.get("deleted", delete) if p in board]
    m.apply_written({p: snap[p] for p in written}, deleted, ctx.bridge.device.uid)
    m.set_complete(True)
    out: dict[str, Any] = {"written": written, "deleted": deleted, "since": since}
    for k in ("channel", "restarted", "note"):
        if k in res:
            out[k] = res[k]
    out["unsaved"] = len(m.unsaved(src))
    if ctx.on_synced:
        await ctx.on_synced("save", out)
    await ctx.on_mirror_changed()
    return out


def _other_board(ctx: ToolContext, m: Mirror) -> None:
    """A mirror read from another board than the project's says nothing about its board
    (the project was rebound and the read failed; code review #9)."""
    bound, read = ctx.project_board(), m.meta().get("board_uid")
    if read and bound and read != bound:
        raise HardwareError("refresh_needed: the mirror was read from another board; read the project's board first")


def device_diff(ctx: ToolContext, path: str | None = None) -> dict[str, Any]:
    """Unsaved files, or one file's diff (mirror = board as ``a/``, local as ``b/``).
    A mirror not completely read is still shown, with a note."""
    root, m = _open(ctx)
    _other_board(ctx, m)
    src = _src(root)
    meta = m.meta()
    out: dict[str, Any] = {"mirror_time": meta.get("time"), "mirror_board": meta.get("board_uid")}
    if not meta.get("complete"):
        out["note"] = "The board has not been read yet: refresh_from_device."
    if path is None:
        out["unsaved"] = m.status(src)
    else:
        if sync.canonical_rel(path) is None:
            raise HardwareError(f"not a plain src-relative path: {path!r}")
        out["path"] = path
        out["diff"] = m.diff(src, path)
    return out


async def discard_changes(ctx: ToolContext, paths: list[str] | None = None) -> dict[str, Any]:
    """Discard: the mirror overwrites local src/ for ``paths`` (default: every unsaved file)."""
    return await _locked(ctx, lambda root, m, still: _discard_changes(ctx, paths, root, m))


async def _discard_changes(ctx: ToolContext, paths: list[str] | None, root: Path, m: Mirror) -> dict[str, Any]:
    if not m.meta().get("complete"):
        raise HardwareError("refresh_needed: the board has not been read yet")
    _other_board(ctx, m)
    src = _src(root)
    scope = _scope(paths, m.unsaved(src))
    if not scope:
        return {"added": [], "modified": [], "deleted": []}
    try:
        res = m.discard(src, scope)
    except ValueError as e:
        raise HardwareError(str(e)) from e
    await ctx.on_mirror_changed()
    return res


def build_server(ctx: ToolContext, only: set[str] | None = None, check_board: bool = True):
    """``check_board=False`` only for the identification call: it must talk to a
    board that is not identified yet (and it only gets read/write_repl)."""
    b = ctx.bridge

    def tool(name: str, description: str, schema: Any) -> Callable[[Callable[[Any], Awaitable[Any]]], Any]:
        """The SDK's ``tool``; board requests made while the handler runs belong to the
        agent's turn (Stop withdraws them, code review #43)."""
        def wrap(fn: Callable[[Any], Awaitable[Any]]) -> Any:
            async def run(args: Any) -> Any:
                token = TURN_REQUEST.set(b.stops)
                try:
                    return await fn(args)
                finally:
                    TURN_REQUEST.reset(token)
            return sdk_tool(name, description, schema)(run)
        return wrap

    async def _read(port: str, args: dict[str, Any]) -> dict[str, Any]:
        try:
            b.require_port(port)
        except HardwareError as e:
            return _err(str(e))
        r = await b.buffers[port].read(
            since=args.get("since"),
            tail=args.get("tail"),
            wait_for=_wait_arg(args.get("wait_for")),
            timeout_ms=int(args.get("timeout_ms") or 0),
        )
        return _ok(r.to_dict())

    async def _write(port: str, args: dict[str, Any]) -> dict[str, Any]:
        try:
            if check_board:
                _check_board(ctx)
            cursor = await b.write(port, decode_ctrl(str(args.get("data", ""))))
        except HardwareError as e:
            return _err(str(e))
        return _ok({"cursor": cursor})

    @tool("read_repl", "Read the REPL serial port history (never clears it).", READ_SCHEMA)
    async def read_repl(args):
        return await _read("repl", args)

    @tool("write_repl", "Write to the REPL serial port. Returns the cursor at write time; read with since=cursor.", WRITE_SCHEMA)
    async def write_repl(args):
        return await _write("repl", args)

    @tool("read_data", "Read the data serial port history (CircuitPython usb_cdc data).", READ_SCHEMA)
    async def read_data(args):
        return await _read("data", args)

    @tool("write_data", "Write to the data serial port. Returns the cursor at write time.", WRITE_SCHEMA)
    async def write_data(args):
        return await _write("data", args)

    PATHS = {"type": "array", "items": {"type": "string"}, "description": "src-relative paths, e.g. ['code.py', 'lib/x.py']; omit for every unsaved file"}

    @tool(
        "sync_to_device",
        "Save: write local src/ to the board for the given files (default: every unsaved file). Files only on the board "
        "are deleted from it. The result's `since` is the REPL cursor before the save: read the board's output after it "
        "with read_repl(since=...). Call device_diff first.",
        {"type": "object", "properties": {"paths": PATHS}},
    )
    async def sync_to_device(args):
        paths = args.get("paths")
        try:
            return _ok(await save_to_device(ctx, list(paths) if isinstance(paths, list) else None))
        except HardwareError as e:
            return _err(str(e))

    @tool(
        "refresh_from_device",
        "Read every board file into the mirror (boady's copy of the board). Local src/ is not touched. Use it when "
        "a program on the board may have written files. Over serial this stops the running program.",
        {"type": "object", "properties": {}},
    )
    async def refresh_from_device(args):
        try:
            return _ok(await refresh_mirror(ctx))
        except HardwareError as e:
            return _err(str(e))

    @tool(
        "device_diff",
        "Unsaved files (local src/ differs from the board's copy): local_only, board_only, modified. With `path`, "
        "that file's unified diff (a/ = board, b/ = local). Does not read the board.",
        {"type": "object", "properties": {"path": {"type": "string"}}},
    )
    async def device_diff_tool(args):
        try:
            return _ok(device_diff(ctx, args.get("path") or None))
        except HardwareError as e:
            return _err(str(e))

    @tool(
        "discard_changes",
        "Discard: make the given local src/ files equal to the board's copy (written, or deleted when the board has "
        "no such file). Default: every unsaved file. Use it to keep the board's version of a file.",
        {"type": "object", "properties": {"paths": PATHS}},
    )
    async def discard_tool(args):
        paths = args.get("paths")
        try:
            return _ok(await discard_changes(ctx, list(paths) if isinstance(paths, list) else None))
        except HardwareError as e:
            return _err(str(e))

    @tool(
        "install_library",
        "Install libraries into local src/lib (CircuitPython: circup bundle names; MicroPython: "
        "mip package names, github:org/repo[/path], or URLs, optionally name@version). Reaches the board with the next save.",
        {"type": "object", "properties": {"names": {"type": "array", "items": {"type": "string"}}}, "required": ["names"]},
    )
    async def install_library(args):
        info, root = ctx.project_info(), ctx.project_dir()
        if info is None or root is None:
            return _err("No project is open.")
        try:
            out = await libraries.install(info[0], sync.local_src(root), list(args.get("names") or []), info[1], board=ctx.board_info())
        except (libraries.LibraryError, sync.SrcPathError) as e:
            return _err(str(e))
        await ctx.on_mirror_changed()
        return _ok({"output": out[-4000:]})

    @tool("list_libraries", "List libraries installed in local src/lib.", {"type": "object", "properties": {}})
    async def list_libraries(args):
        info, root = ctx.project_info(), ctx.project_dir()
        if info is None or root is None:
            return _err("No project is open.")
        try:
            return _ok(await libraries.list_installed(info[0], sync.local_src(root), board=ctx.board_info()))
        except (libraries.LibraryError, sync.SrcPathError) as e:
            return _err(str(e))

    tools = [read_repl, write_repl, read_data, write_data, sync_to_device, refresh_from_device, device_diff_tool, discard_tool, install_library, list_libraries]
    if only is not None:
        tools = [t for t in tools if t.name in only]
    return create_sdk_mcp_server("boady", "1.0.0", tools), [t.name for t in tools]
