"""Claude login from the frontend (spec「Claude 登录」, required at the app's first start, D51).

``claude auth status --json`` says whether Claude Code can run (its own login, or the
long-lived token boady passes as ``CLAUDE_CODE_OAUTH_TOKEN``). To log in, boady runs
``claude setup-token`` in a pseudo-terminal: the authorization link is sent to the
frontend, the user pastes the code back, and the token the CLI prints is saved
(mode 600). A token can also be pasted directly.
"""

from __future__ import annotations

import asyncio
import fcntl
import json
import os
import pty
import re
import signal
import struct
import termios
from pathlib import Path

from .agent import claude_env, cli_path
from .proc import run
from .util import atomic_write_text

OSC8_URL = re.compile(r"\x1b\]8;[^;\x07]*;(https://[^\x07\x1b]+)\x07")
PLAIN_URL = re.compile(r"https://claude\.ai/oauth/authorize\S+")
TOKEN = re.compile(r"sk-ant-oat\w*-[A-Za-z0-9_\-]{20,}")
ESC = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][A-Za-z0-9]")


class LoginError(Exception):
    pass


async def status(token_file: Path) -> dict:
    """``{"logged_in": bool, "method": str|None, "token_file": bool}``."""
    exe = cli_path()
    out = {"logged_in": False, "method": None, "token_file": token_file.exists(), "cli": exe}
    if not exe:
        out["error"] = "claude_missing"
        return out
    try:
        res = await run([exe, "auth", "status", "--json"], env=claude_env(token_file), timeout=30)
        data = json.loads(res.stdout or "{}")
    except Exception as e:  # CLI too old, timeout, bad JSON
        out["error"] = f"status_failed: {e}"
        return out
    out["logged_in"] = bool(data.get("loggedIn"))
    out["method"] = data.get("authMethod")
    return out


def save_token(token_file: Path, token: str) -> None:
    token = token.strip()
    if not TOKEN.fullmatch(token):
        raise LoginError("invalid_token: a Claude long-lived token starts with sk-ant-oat")
    atomic_write_text(token_file, token + "\n", mode=0o600)


class SetupToken:
    """One ``claude setup-token`` run in a pty."""

    def __init__(self, token_file: Path):
        self.token_file = token_file
        self.pid: int | None = None
        self.fd: int | None = None
        self.buf = ""
        self._changed = asyncio.Event()

    async def start(self, timeout: float = 60) -> str:
        exe = cli_path()
        if not exe:
            raise LoginError("claude_missing")
        env = dict(os.environ)
        env.update({"BROWSER": "true", "TERM": "xterm-256color", "DISABLE_AUTOUPDATER": "1"})
        env.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
        pid, fd = pty.fork()
        if pid == 0:  # child
            try:
                os.execvpe(exe, [exe, "setup-token"], env)
            finally:
                os._exit(127)
        self.pid, self.fd = pid, fd
        # wide terminal: the link is never wrapped
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 1000, 0, 0))
        asyncio.get_running_loop().add_reader(fd, self._on_read)
        return await self._wait(self._url, timeout, "no_link: claude setup-token printed no sign-in link")

    def _on_read(self) -> None:
        try:
            data = os.read(self.fd, 65536) if self.fd is not None else b""
        except OSError:
            data = b""
        if not data:
            self._detach()
        else:
            self.buf += data.decode("utf-8", errors="replace")
        self._changed.set()

    def _url(self) -> str | None:
        m = OSC8_URL.search(self.buf) or PLAIN_URL.search(ESC.sub(" ", self.buf))
        return m.group(1) if m and m.re is OSC8_URL else (m.group(0) if m else None)

    def _token(self) -> str | None:
        m = TOKEN.search(ESC.sub(" ", self.buf))
        return m.group(0) if m else None

    async def _wait(self, find, timeout: float, error: str) -> str:
        loop = asyncio.get_running_loop()
        end = loop.time() + timeout
        while True:
            found = find()
            if found:
                return found
            if self.fd is None or loop.time() >= end:
                raise LoginError(error)
            self._changed.clear()
            try:
                await asyncio.wait_for(self._changed.wait(), max(0.05, end - loop.time()))
            except asyncio.TimeoutError:
                pass

    async def submit(self, code: str, timeout: float = 90) -> None:
        """Paste the code; save the token the CLI prints."""
        if self.fd is None:
            raise LoginError("not_started")
        code = code.strip()
        if not code or any(c in code for c in "\r\n\x03\x04"):
            raise LoginError("invalid_code")
        os.write(self.fd, code.encode() + b"\r")
        token = await self._wait(self._token, timeout, "no_token: the code was not accepted")
        save_token(self.token_file, token)
        self.close()

    def _detach(self) -> None:
        if self.fd is not None:
            try:
                asyncio.get_running_loop().remove_reader(self.fd)
            except Exception:
                pass
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = None

    def close(self) -> None:
        self._detach()
        if self.pid:
            pid, self.pid = self.pid, None
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                return
            try:  # reap it without blocking the event loop
                asyncio.get_running_loop().run_in_executor(None, _reap, pid)
            except RuntimeError:
                _reap(pid)


def _reap(pid: int) -> None:
    try:
        os.waitpid(pid, 0)
    except (OSError, ChildProcessError):
        pass
