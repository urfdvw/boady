"""Seamless local git <-> UI (D49): poll the project for changed files.

Polling with ``os.scandir`` every 0.5 s (no watchfiles: it needs a Rust build on
Termux). Skips ``.git`` and symbolic links. ``on_change(paths)`` gets the
project-relative paths that were added, changed or removed since the last scan.
"""

from __future__ import annotations

import asyncio
import logging
import os
from pathlib import Path
from typing import Awaitable, Callable

log = logging.getLogger("boady.watcher")

INTERVAL = 0.5
MAX_ENTRIES = 20000


def scan(root: Path) -> dict[str, tuple[int, int]]:
    out: dict[str, tuple[int, int]] = {}
    stack = [(root, "")]
    while stack and len(out) < MAX_ENTRIES:
        d, prefix = stack.pop()
        try:
            it = os.scandir(d)
        except OSError:
            continue
        with it:
            for e in it:
                if e.name == ".git" and not prefix:
                    continue
                try:
                    if e.is_symlink():
                        continue
                    rel = prefix + e.name
                    if e.is_dir(follow_symlinks=False):
                        stack.append((Path(e.path), rel + "/"))
                    elif e.is_file(follow_symlinks=False):
                        st = e.stat(follow_symlinks=False)
                        out[rel] = (st.st_mtime_ns, st.st_size)
                except OSError:
                    continue
    return out


def changes(old: dict[str, tuple[int, int]], new: dict[str, tuple[int, int]]) -> list[str]:
    return sorted(p for p in set(old) | set(new) if old.get(p) != new.get(p))


class Watcher:
    def __init__(self, root: Path, on_change: Callable[[list[str]], Awaitable[None]], interval: float = INTERVAL):
        self.root = root
        self.on_change = on_change
        self.interval = interval
        self._task: asyncio.Task | None = None
        self._last: dict[str, tuple[int, int]] = {}

    def start(self) -> None:
        if self._task is None:
            self._last = scan(self.root)
            self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        task, self._task = self._task, None
        if task:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass

    async def poll(self) -> list[str]:
        """One scan now (also used by tests)."""
        new = await asyncio.to_thread(scan, self.root)
        changed = changes(self._last, new)
        self._last = new
        if changed:
            await self.on_change(changed)
        return changed

    async def _run(self) -> None:
        while True:
            await asyncio.sleep(self.interval)
            try:
                await self.poll()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # keep watching
                log.warning("watcher: %s", e)
