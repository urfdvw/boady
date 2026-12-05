"""GitHub login from the frontend (spec「GitHub 登录」): ``gh auth login --web`` (device flow).

gh runs without a terminal, so it does not prompt: it prints the one-time code and the
device page (``Open this URL to continue in your web browser``) and then waits until the
user has authorised it in a browser. The frontend shows the code and opens the page.
When gh exits successfully, ``gh auth setup-git`` makes git use the new credentials.
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
from typing import Awaitable, Callable

from .proc import run

CODE = re.compile(r"one-time code(?: \(|: )([A-Z0-9]{4}-[A-Z0-9]{4})")
URL = re.compile(r"https://\S*github\.com/login/device\S*")
ESC = re.compile(r"\x1b\[[0-9;]*m")
DEVICE_URL = "https://github.com/login/device"


class GithubLoginError(Exception):
    pass


def gh_command() -> list[str] | None:
    exe = shutil.which("gh")
    return [exe] if exe else None


def _env() -> dict[str, str]:
    env = dict(os.environ)
    # never a token from the environment instead of the login the user is making
    for k in ("GH_TOKEN", "GITHUB_TOKEN"):
        env.pop(k, None)
    env.update({"GH_PROMPT_DISABLED": "1", "NO_COLOR": "1", "BROWSER": "true", "GH_NO_UPDATE_NOTIFIER": "1"})
    return env


class DeviceFlow:
    """One ``gh auth login --web`` run. ``start`` returns the code and page; ``done``
    is called once with ``None`` (signed in, git set up) or an error text."""

    def __init__(self, gh: list[str], done: Callable[[str | None], Awaitable[None]]):
        self.gh = gh
        self.done = done
        self.proc: asyncio.subprocess.Process | None = None
        self.out = ""
        self._task: asyncio.Task | None = None
        self._cancelled = False

    async def start(self, timeout: float = 30) -> dict[str, str]:
        self.proc = await asyncio.create_subprocess_exec(
            *self.gh, "auth", "login", "--web", "--hostname", "github.com", "--git-protocol", "https",
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
            env=_env(),
        )
        loop = asyncio.get_running_loop()
        end = loop.time() + timeout
        assert self.proc.stdout is not None
        while True:
            m = CODE.search(ESC.sub("", self.out))
            if m:
                u = URL.search(self.out)
                self._task = asyncio.create_task(self._finish())
                return {"code": m.group(1), "url": u.group(0) if u else DEVICE_URL}
            left = end - loop.time()
            if left <= 0:
                self.cancel()
                raise GithubLoginError("no_code: gh printed no one-time code")
            try:
                chunk = await asyncio.wait_for(self.proc.stdout.read(4096), left)
            except asyncio.TimeoutError:
                continue
            if not chunk:  # gh exited before showing a code
                await self.proc.wait()
                raise GithubLoginError(f"gh_failed: {self._tail() or f'exit code {self.proc.returncode}'}")
            self.out += chunk.decode(errors="replace")

    def _tail(self) -> str:
        lines = [x.strip() for x in ESC.sub("", self.out).splitlines() if x.strip()]
        return lines[-1] if lines else ""

    async def _finish(self) -> None:
        assert self.proc is not None and self.proc.stdout is not None
        while True:
            chunk = await self.proc.stdout.read(4096)
            if not chunk:
                break
            self.out += chunk.decode(errors="replace")
        code = await self.proc.wait()
        if self._cancelled:
            return
        if code != 0:
            await self.done(f"gh_failed: {self._tail() or f'exit code {code}'}")
            return
        res = await run([*self.gh, "auth", "setup-git"], env=_env(), timeout=60)
        await self.done(None if res.ok else f"setup_git_failed: {(res.stderr or res.stdout).strip()}")

    def cancel(self) -> None:
        self._cancelled = True
        if self.proc and self.proc.returncode is None:
            try:
                self.proc.terminate()
            except ProcessLookupError:
                pass
