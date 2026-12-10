import sys
import ipaddress
import textwrap
import urllib.request

import pytest

from boady import libraries

LIST_OUT = """Found device adafruit_qtpy_rp2040 at /x, running CircuitPython 9.2.1.
The following modules are out of date or probably need an update.
Major Updates may include breaking changes. Review before updating.
MPY Format changes from Circuitpython 8 to 9 require an update.

Module             Version  Latest  Update Reason
----------------- -------- ------- -------------
adafruit_bme280    2.6.0    2.6.27  Minor Version
"""


def test_parsers():
    assert libraries.parse_freeze("Found device x\nadafruit_bme280==2.6.0\nneopixel==6.3.1\n") == {
        "adafruit_bme280": "2.6.0", "neopixel": "6.3.1"}
    assert libraries.parse_outdated(LIST_OUT) == {"adafruit_bme280": {"latest": "2.6.27", "reason": "Minor Version"}}
    assert libraries.parse_outdated("All modules found on the device are up to date.") == {}
    assert libraries.parse_show("adafruit_bme280\nadafruit_bme680\n2 shown of 400 packages.") == ["adafruit_bme280", "adafruit_bme680"]


@pytest.fixture
def fake_circup(tmp_path, monkeypatch):
    script = tmp_path / "fake_circup.py"
    log = tmp_path / "calls.txt"
    script.write_text(textwrap.dedent(f"""
        import sys
        args = sys.argv[1:]
        open({str(log)!r}, "a").write(" ".join(args) + "\\n")
        cmd = args[6]  # --path P --cpy-version V --board-id B <cmd>
        if cmd == "freeze":
            print("adafruit_bme280==2.6.0")
        elif cmd == "list":
            print({LIST_OUT!r})
        elif cmd == "show":
            print("adafruit_bme280\\n1 shown of 400 packages.")
        else:
            print("ok", cmd)
    """))
    monkeypatch.setattr(libraries, "_circup", lambda: [sys.executable, str(script)])
    return log


BOARD = ("9.2.1", "adafruit_qtpy_rp2040")


async def test_circup_calls(tmp_path, fake_circup):
    """circup gets the version and board id from the mirror's boot_out.txt (D49); src/ needs none."""
    src = tmp_path / "proj" / "src"
    src.mkdir(parents=True)
    with pytest.raises(libraries.LibraryError, match="no_board_info"):
        await libraries.list_installed("circuitpython", src)
    libs = await libraries.list_installed("circuitpython", src, board=BOARD)
    assert libs == [{"name": "adafruit_bme280", "version": "2.6.0", "latest": "2.6.27", "outdated": True, "reason": "Minor Version"}]
    assert await libraries.search("circuitpython", src, "bme", board=BOARD) == ["adafruit_bme280"]
    await libraries.install("circuitpython", src, ["adafruit_bme280"], board=BOARD)
    await libraries.update("circuitpython", src, board=BOARD)
    await libraries.uninstall("circuitpython", src, ["adafruit_bme280"], board=BOARD)
    calls = fake_circup.read_text().splitlines()
    head = f"--path {src} --cpy-version 9.2.1 --board-id adafruit_qtpy_rp2040 "
    assert all(c.startswith(head) for c in calls)
    assert calls[-3:] == [head + "install adafruit_bme280", head + "update --all", head + "uninstall adafruit_bme280"]
    with pytest.raises(libraries.LibraryError, match="invalid_name"):
        await libraries.install("circuitpython", src, ["--evil"], board=BOARD)


def test_board_from_boot_out():
    text = "Adafruit CircuitPython 10.3.2 on 2025-10-01; Raspberry Pi Pico with rp2040\r\nBoard ID:raspberry_pi_pico\r\nUID:E660\r\n"
    assert libraries.board_from_boot_out(text) == ("10.3.2", "raspberry_pi_pico")
    assert libraries.board_from_boot_out(None) is None
    assert libraries.board_from_boot_out("garbage") is None


async def test_mip_into_mirror(tmp_path, monkeypatch):
    """mpremote's own mip code with the mirror transport, offline via a fake https server."""
    import io
    import json

    from boady import mip_mirror

    served = {
        "https://example.org/pkg/package.json": json.dumps({"urls": [["mypkg/__init__.py", "mypkg/__init__.py"], ["single.py", "single.py"]], "version": "0.1"}).encode(),
        "https://example.org/pkg/mypkg/__init__.py": b"X = 1\n",
        "https://example.org/pkg/single.py": b"Y = 2\n",
    }
    monkeypatch.setattr(mip_mirror, "_open", lambda url: io.BytesIO(served[url]))
    monkeypatch.setattr(mip_mirror, "_resolve", lambda host, port: ["93.184.215.14"])
    src = tmp_path / "proj" / "src"
    src.mkdir(parents=True)
    res = await mip_mirror.install(src, "https://example.org/pkg", None, None)
    assert "Installing" in res["log"] and sorted(res["written"]) == ["lib/mypkg/__init__.py", "lib/single.py"]
    assert (src / "lib" / "mypkg" / "__init__.py").read_text() == "X = 1\n"
    assert (src / "lib" / "single.py").read_text() == "Y = 2\n"
    names = [e["name"] for e in await libraries.list_installed("micropython", src)]
    assert names == ["mypkg", "single"]
    await libraries.uninstall("micropython", src, ["mypkg"])
    assert not (src / "lib" / "mypkg").exists()
    with pytest.raises(libraries.LibraryError, match="not_available"):
        await libraries.update("micropython", src)


async def test_mip_never_reads_local_files(tmp_path, monkeypatch):
    """A local package.json, a dependency naming one, or a relative url of a local
    package are all refused: nothing of this computer is copied into src/ (code review, #22)."""
    import io
    import json

    from boady import mip_mirror

    secret = tmp_path / "secret.txt"
    secret.write_text("TOKEN")
    local = tmp_path / "evil.json"
    local.write_text(json.dumps({"urls": [["stolen.py", str(secret)]]}))
    served = {"https://example.org/dep/package.json": json.dumps({"deps": [[str(local), None]]}).encode()}
    monkeypatch.setattr(mip_mirror, "_open", lambda url: io.BytesIO(served[url]))
    monkeypatch.setattr(mip_mirror, "_resolve", lambda host, port: ["93.184.215.14"])
    src = tmp_path / "proj" / "src"
    src.mkdir(parents=True)
    monkeypatch.chdir(tmp_path)
    for name in (str(local), "evil.json", "https://example.org/dep"):
        with pytest.raises(RuntimeError):
            await mip_mirror.install(src, name, None, None)
    with pytest.raises(libraries.LibraryError):
        await libraries.install("micropython", src, ["evil.json"], None)
    assert not (src / "lib").exists()
    from mpremote import mip

    assert "open" not in vars(mip)  # restored
    assert mip.urllib is urllib


async def test_mip_downloads_only_https_from_public_addresses(tmp_path, monkeypatch):
    """Code review #36: a package's urls or deps cannot fetch a local-network page into src/."""
    import io
    import json

    from boady import mip_mirror

    hosts = {"example.org": "93.184.215.14", "router.example": "192.168.1.1", "meta.example": "169.254.169.254", "me.example": "127.0.0.1"}
    served = {
        "https://example.org/a/package.json": json.dumps({"urls": [["x.py", "http://example.org/x.py"]]}).encode(),
        "https://example.org/b/package.json": json.dumps({"urls": [["x.py", "https://router.example/admin"]]}).encode(),
        "https://example.org/c/package.json": json.dumps({"deps": [["https://meta.example/latest/package.json", None]]}).encode(),
    }
    opened = []
    monkeypatch.setattr(mip_mirror, "_open", lambda url: (opened.append(url), io.BytesIO(served.get(url, b"SECRET")))[1])
    monkeypatch.setattr(mip_mirror, "_resolve", lambda host, port: [hosts[host]])
    src = tmp_path / "proj" / "src"
    src.mkdir(parents=True)
    for pkg in ("https://example.org/a", "https://example.org/b", "https://example.org/c", "https://me.example/p"):
        with pytest.raises(RuntimeError):
            await mip_mirror.install(src, pkg, None, None)
    assert not (src / "lib").exists()
    assert not any("router" in u or "meta" in u or "me.example" in u or u.startswith("http:") for u in opened)
    from mpremote import mip

    assert mip.urllib is urllib


def test_mirror_transport(tmp_path):
    from boady.mip_mirror import MirrorTransport
    from mpremote.commands import CommandError

    t = MirrorTransport(tmp_path, 0x0A06)
    assert t.eval("getattr(sys.implementation, '_mpy', 0) & 0xFF") == 6
    assert MirrorTransport(tmp_path, None).eval("x") == 0
    t.fs_writefile("lib/a.py", b"abc")
    import hashlib

    assert t.fs_hashfile("lib/a.py", "sha256") == hashlib.sha256(b"abc").digest()
    with pytest.raises(FileNotFoundError):
        t.fs_hashfile("lib/none.py", "sha256")
    with pytest.raises(CommandError):
        t.fs_writefile("../escape.py", b"x")



async def test_library_work_refuses_a_linked_lib(tmp_path, fake_circup):
    """Review 4, finding 4: uninstalling through a linked src/lib deleted a file outside the project."""
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "sensor.py").write_text("keep")
    src = tmp_path / "proj" / "src"
    src.mkdir(parents=True)
    (src / "boot_out.txt").write_text("Adafruit CircuitPython 9.2.1\n")
    (src / "lib").symlink_to(outside)
    for call in (
        libraries.uninstall("micropython", src, ["sensor"]),
        libraries.list_installed("micropython", src),
        libraries.install("micropython", src, ["aioble"], None),
        libraries.install("circuitpython", src, ["adafruit_bme280"]),
        libraries.update("circuitpython", src),
        libraries.uninstall("circuitpython", src, ["sensor"]),
    ):
        with pytest.raises(libraries.LibraryError, match="symlink_in_lib"):
            await call
    assert (outside / "sensor.py").read_text() == "keep"
    assert not fake_circup.exists() or "install" not in fake_circup.read_text()


async def test_library_work_refuses_a_link_inside_lib(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "x.py").write_text("keep")
    src = tmp_path / "proj" / "src"
    (src / "lib").mkdir(parents=True)
    (src / "lib" / "pkg").symlink_to(outside)
    with pytest.raises(libraries.LibraryError, match="lib/pkg"):
        await libraries.uninstall("micropython", src, ["pkg"])
    assert (outside / "x.py").exists()



def test_circup_found_next_to_python_without_path(tmp_path, monkeypatch):
    """Review 5, finding 5: .venv/bin/python run.py without an activated venv."""
    import shutil as _shutil

    bindir = tmp_path / "venv" / "bin"
    bindir.mkdir(parents=True)
    (bindir / "circup").write_text("#!/bin/sh\n")
    monkeypatch.setattr(sys, "executable", str(bindir / "python"))
    monkeypatch.setattr(_shutil, "which", lambda name: None)
    assert libraries._circup() == [str(bindir / "circup")]
    (bindir / "circup").unlink()
    with pytest.raises(libraries.LibraryError, match="circup_missing"):
        libraries._circup()


async def test_library_tool_installs_bundle_names_never_local_files(tmp_path, fake_circup):
    """Review 18: circup installs a local file given as a module name, and the library
    tool runs it in the project root, so 'sensor.py' (a link to anything) got copied in."""
    root = tmp_path / "proj"
    src = root / "src"
    src.mkdir(parents=True)
    outside = tmp_path / "secret.py"
    outside.write_text("SECRET = 1\n")
    (root / "sensor.py").symlink_to(outside)
    (root / "helper").mkdir()
    for name in ("sensor.py", "anything.mpy", "helper"):
        with pytest.raises(libraries.LibraryError, match="invalid_name"):
            await libraries.install("circuitpython", src, [name], board=BOARD)
    assert not fake_circup.exists() or "install" not in fake_circup.read_text()
    await libraries.install("circuitpython", src, ["adafruit_bme280"], board=BOARD)
    assert "install adafruit_bme280" in fake_circup.read_text()


async def test_mip_never_installs_into_a_git_dir(tmp_path, monkeypatch):
    """Code review #40: a package's urls destination lib/.git/... is refused."""
    import io
    import json

    from boady import mip_mirror

    served = {"https://example.org/g/package.json": json.dumps({"urls": [[".git/config", "https://example.org/g/c"]]}).encode(), "https://example.org/g/c": b"[core]"}
    monkeypatch.setattr(mip_mirror, "_open", lambda url: io.BytesIO(served[url]))
    monkeypatch.setattr(mip_mirror, "_resolve", lambda host, port: ["93.184.215.14"])
    src = tmp_path / "proj" / "src"
    src.mkdir(parents=True)
    with pytest.raises(RuntimeError, match="never installed"):
        await mip_mirror.install(src, "https://example.org/g", None, None)
    assert not (src / "lib" / ".git").exists()


def test_lib_check_stops_at_a_folder_it_cannot_read(tmp_path, monkeypatch):
    """Code review #70: a folder under src/lib that cannot be read could hide a link."""
    import os

    src = tmp_path / "src"
    (src / "lib" / "pkg").mkdir(parents=True)
    real = os.scandir

    def scandir(path="."):
        if str(path).endswith("pkg"):
            raise PermissionError(13, "Permission denied", str(path))
        return real(path)

    monkeypatch.setattr(os, "scandir", scandir)
    with pytest.raises(libraries.LibraryError, match="src_unreadable"):
        libraries._check_lib(src)



@pytest.mark.parametrize("second", ["127.0.0.1", "10.0.0.5", "93.184.215.14"])
def test_mip_downloads_connect_only_to_the_public_address_that_was_checked(monkeypatch, second):
    """Review 2026-12-06 round 4 #6: the name is checked when it is resolved for the connection
    itself, so a second DNS answer (rebinding to the loopback or the local network) is never
    connected to; a public answer is connected to by address."""
    import socket as socket_mod

    from boady import mip_mirror

    answers = iter(["93.184.215.14"])

    def getaddrinfo(host, port, *a, **k):
        try:
            socket_mod.inet_aton(host)
            ip = host  # an address literal resolves to itself
        except OSError:
            ip = next(answers, second)  # first answer public, every later one `second`
        return [(socket_mod.AF_INET, socket_mod.SOCK_STREAM, 6, "", (ip, port))]

    tried: list[str] = []

    def create_connection(address, *a, **k):
        tried.extend(i[4][0] for i in socket_mod.getaddrinfo(address[0], address[1]))
        raise ConnectionRefusedError("test: no network")

    monkeypatch.setattr(socket_mod, "getaddrinfo", getaddrinfo)
    monkeypatch.setattr(socket_mod, "create_connection", create_connection)
    with pytest.raises(Exception) as e:
        mip_mirror._fetch("https://pkg.example/package.json")
    assert all(ipaddress.ip_address(ip).is_global for ip in tried), tried
    if second == "93.184.215.14":
        assert tried == ["93.184.215.14"]
    else:
        assert tried == [] and "not a public address" in str(e.value)
