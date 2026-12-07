"""Subprocesses: one that is cancelled stops (review 2026-12-07 round 2 #4)."""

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
