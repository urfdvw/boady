"""MicroPython packages into the mirror with mpremote's own mip code.

Spec「库管理」: call ``mpremote.mip._install_package(transport, package, index,
target, version, mpy)`` with a local transport. mip (mpremote 1.29.0) only uses
``fs_exists``, ``fs_mkdir``, ``fs_hashfile``, ``fs_writefile``, ``exec`` and
``eval`` on it: the four fs methods map to ``src/``, ``exec`` is ignored and
``eval`` only answers the ``.mpy`` version query with the project table value.
``_install_package`` is internal, so mpremote is pinned (requirements.txt).

mip also reads local ``.json`` and source files (a package name ending in ``.json``,
a dependency, or a url relative to a local package.json). The library tool installs
from the network only: while it runs, mip's ``open`` refuses every local file
(code review, #22), so a package can never copy a file of this computer into ``src/``.
Downloads go only to https URLs on public addresses, redirects included (code review, #36):
a package's ``urls`` or ``deps`` cannot fetch a page of the local network into ``src/``.

mip runs in a worker thread. A cancelled install stops it: no download starts and no file is
written after the cancellation, and the cancellation goes on only once the thread has stopped
(review 2026-12-07 round 3 #3).
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import http.client
import io
import ipaddress
import json
import socket
import threading
import types
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from mpremote import mip
from mpremote.commands import CommandError

from . import sync

INDEX = "https://micropython.org/pi/v2"
TARGET = "lib"
_lock = threading.Lock()  # redirect_stdout is process-wide


class MirrorTransport:
    """The subset of mpremote's Transport that mip uses, backed by ``src/``."""

    def __init__(self, src: Path, mpy_version: int | None, stop: threading.Event | None = None):
        self.src = src.resolve()
        self.mpy_version = mpy_version
        self.written: list[str] = []
        self.stop = stop or threading.Event()

    def check(self) -> None:
        """The install was cancelled: mip stops at its next download or write."""
        if self.stop.is_set():
            raise CommandError("cancelled")

    def _path(self, p: str) -> Path:
        if sync.excluded(p):  # e.g. lib/.git/config: never installed (code review #40)
            raise CommandError(f"path never installed: {p}")
        target = (self.src / p.lstrip("/")).resolve()
        if target != self.src and self.src not in target.parents:
            raise CommandError(f"path outside the mirror: {p}")
        return target

    def fs_exists(self, p: str) -> bool:
        return self._path(p).exists()

    def fs_mkdir(self, p: str) -> None:
        self._path(p).mkdir(parents=True, exist_ok=True)

    def fs_hashfile(self, p: str, algo: str) -> bytes:
        f = self._path(p)
        if not f.is_file():
            raise FileNotFoundError(p)
        return hashlib.new(algo, f.read_bytes()).digest()

    def fs_writefile(self, p: str, data: bytes, progress_callback: Any = None) -> None:
        self.check()
        f = self._path(p)
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(data)
        self.written.append(f.relative_to(self.src).as_posix())

    def exec(self, cmd: str, data_consumer: Any = None) -> bytes:
        return b""

    def eval(self, expr: str, parse: bool = True) -> Any:
        # only "getattr(sys.implementation, '_mpy', 0) & 0xFF"
        return (self.mpy_version or 0) & 0xFF


def _no_local_files(path: Any, *args: Any, **kwargs: Any) -> Any:
    raise OSError(0, "local files are not installed (network packages only)")


def _resolve(host: str, port: int) -> list[str]:
    return [i[4][0] for i in socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)]


def _public(host: str, port: int, what: str) -> list[str]:
    addrs = _resolve(host, port)
    for addr in addrs:
        if not ipaddress.ip_address(addr.split("%")[0]).is_global:
            raise CommandError(f"{host} is not a public address ({addr}): {what}")
    return addrs


def _check_url(url: str) -> None:
    u = urllib.parse.urlsplit(url)
    if u.scheme != "https" or not u.hostname:
        raise CommandError(f"only https downloads are installed: {url}")
    _public(u.hostname, u.port or 443, url)


class _PublicHTTPSConnection(http.client.HTTPSConnection):
    """Resolves the host once when connecting, refuses any address that is not public and
    connects to an address it checked: a second DNS answer between the URL check and the
    connection (rebinding to the loopback or the local network) is never used (review
    2026-12-06 round 4 #6). TLS still verifies the host name. Through a proxy the proxy
    connects; the URL check is all that applies then."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._create_connection = self._connect_checked

    def _connect_checked(self, address: tuple[str, int], timeout: Any = None, source_address: Any = None) -> socket.socket:
        if self._tunnel_host:  # address is the proxy's
            return socket.create_connection(address, timeout, source_address)
        host, port = address
        err: OSError | None = None
        for addr in _public(host, port, f"https://{host}"):
            try:
                return socket.create_connection((addr, port), timeout, source_address)
            except OSError as e:
                err = e
        raise err or OSError(f"could not connect to {host}")


class _PublicHTTPS(urllib.request.HTTPSHandler):
    def https_open(self, req):  # type: ignore[no-untyped-def]
        return self.do_open(_PublicHTTPSConnection, req, context=self._context)


class _CheckedRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        _check_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _open(url: str) -> Any:
    return urllib.request.build_opener(_CheckedRedirect, _PublicHTTPS).open(url, timeout=60)


def _fetch(url: str, *args: Any, **kwargs: Any) -> Any:
    _check_url(url)
    return _open(url)


def _mip_urllib(t: MirrorTransport) -> Any:
    """What mip sees as ``urllib`` while it installs: urlopen checks every URL, and downloads
    nothing once the install was cancelled."""

    def urlopen(url: str, *args: Any, **kwargs: Any) -> Any:
        t.check()
        return _fetch(url)

    return types.SimpleNamespace(request=types.SimpleNamespace(urlopen=urlopen), error=urllib.error)


def _install_sync(src: Path, package: str, version: str | None, mpy_version: int | None, stop: threading.Event | None = None) -> dict[str, Any]:
    t = MirrorTransport(src, mpy_version, stop)
    out = io.StringIO()
    with _lock, contextlib.redirect_stdout(out):
        mip.open = _no_local_files  # shadows the builtin inside mip only
        mip.urllib = _mip_urllib(t)  # type: ignore[attr-defined]
        try:
            # never connected (no .mpy version known): install .py sources
            mip._install_package(t, package, INDEX, TARGET, version, bool(mpy_version))
        finally:
            del mip.open
            mip.urllib = urllib  # type: ignore[attr-defined]
    return {"written": t.written, "log": out.getvalue()}


async def install(src: Path, package: str, version: str | None, mpy_version: int | None) -> dict[str, Any]:
    stop = threading.Event()
    work = asyncio.ensure_future(asyncio.to_thread(_install_sync, src, package, version, mpy_version, stop))
    try:
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        # a thread cannot be cancelled: it stops before its next download or write, and has
        # stopped when the cancellation goes on (nothing is written into the project after it)
        stop.set()
        await asyncio.wait([work])
        raise
    except CommandError as e:
        raise RuntimeError(str(e)) from e


_index_cache: list[dict[str, Any]] | None = None


def _fetch_index() -> list[dict[str, Any]]:
    with urllib.request.urlopen(f"{INDEX}/index.json", timeout=30) as r:
        return list(json.load(r).get("packages", []))


async def index() -> list[dict[str, Any]]:
    global _index_cache
    if _index_cache is None:
        _index_cache = await asyncio.to_thread(_fetch_index)
    return _index_cache
