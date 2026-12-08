"""Subprocesses and install threads: one that is cancelled stops (review 2026-12-07 round 2 #4, round 3 #3)."""

import asyncio
import sys

import pytest

from boady import libraries, proc

WRITER = (
    "import sys, time\n"
    "from pathlib import Path\n"
    "d = Path(sys.argv[-1])\n"
    "(d / '.started').touch()\n"
    "time.sleep(0.3)\n"
    "(d / 'after_cancel.py').write_text('changed after cancel')\n"
)


async def _started(d):
    for _ in range(300):
        if (d / ".started").exists():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("the process did not start")


async def test_a_cancelled_run_stops_its_process(tmp_path):
    script = tmp_path / "writer.py"
    script.write_text(WRITER)
    task = asyncio.create_task(proc.run([sys.executable, str(script), str(tmp_path)]))
    await _started(tmp_path)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await asyncio.sleep(0.6)
    assert not (tmp_path / "after_cancel.py").exists()


async def test_a_cancelled_library_install_stops_writing_the_project(tmp_path, monkeypatch):
    src = tmp_path / "src"
    src.mkdir()
    script = tmp_path / "circup_probe.py"
    # circup is given the project's folder after --path; the probe writes there late
    script.write_text(WRITER.replace("Path(sys.argv[-1])", "Path(sys.argv[sys.argv.index('--path') + 1])"))
    monkeypatch.setattr(libraries, "_circup", lambda: [sys.executable, str(script)])
    task = asyncio.create_task(libraries.install("circuitpython", src, ["demo"], board=("10.3.2", "raspberry_pi_pico")))
    await _started(src)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await asyncio.sleep(0.6)
    assert not (src / "after_cancel.py").exists()



@pytest.mark.parametrize("held", ["after.py", "package.json"])
async def test_a_cancelled_micropython_install_stops_its_thread(tmp_path, monkeypatch, held):
    """mpremote's own mip code with the mirror transport: the install is cancelled while a
    download is on its way (a file, or a package whose dependency comes next). What arrives
    after the cancellation is not written, nothing more is downloaded, and the cancellation
    goes on only once the thread stopped (review 2026-12-07 round 3 #3)."""
    import io
    import json
    import threading

    from boady import mip_mirror

    base = "https://example.org/pkg"
    served = {
        f"{base}/package.json": json.dumps({"urls": [["before.py", "before.py"], ["after.py", "after.py"], ["later.py", "later.py"]], "deps": [["https://example.org/dep", None]]}).encode(),
        f"{base}/before.py": b"A = 1\n",
        f"{base}/after.py": b"B = 2\n",
        f"{base}/later.py": b"C = 3\n",
        "https://example.org/dep/package.json": json.dumps({"urls": [["dep.py", "dep.py"]]}).encode(),
        "https://example.org/dep/dep.py": b"D = 4\n",
    }
    if held == "package.json":  # no file of its own: the dependency is the next download
        served[f"{base}/package.json"] = json.dumps({"deps": [["https://example.org/dep", None]]}).encode()
    entered, release = threading.Event(), threading.Event()
    opened: list[str] = []

    def fake_open(url):
        opened.append(url)
        if url == f"{base}/{held}":
            entered.set()
            release.wait(5)
        return io.BytesIO(served[url])

    monkeypatch.setattr(mip_mirror, "_open", fake_open)
    monkeypatch.setattr(mip_mirror, "_resolve", lambda host, port: ["93.184.215.14"])
    src = tmp_path / "src"
    src.mkdir()
    task = asyncio.create_task(libraries.install("micropython", src, [base]))
    for _ in range(300):
        if entered.is_set():
            break
        await asyncio.sleep(0.01)
    assert entered.is_set()
    task.cancel()
    done, _ = await asyncio.wait([task], timeout=0.1)
    assert not done  # waits for the thread, held in its download
    release.set()  # the download arrives after the cancellation
    with pytest.raises(asyncio.CancelledError):
        await task
    assert mip_mirror._lock.acquire(blocking=False)  # the thread has stopped
    mip_mirror._lock.release()
    await asyncio.sleep(0.3)
    assert (src / "lib" / "before.py").exists() == (held == "after.py")
    assert not (src / "lib" / "after.py").exists()
    assert opened[-1] == f"{base}/{held}"  # nothing downloaded after it
    assert not (src / "lib" / "dep.py").exists()
