# Runtime: MicroPython

- At boot the board runs `boot.py`, then `main.py`.
- There is no auto-reload (`restarted` is always `false`). After a save, soft-reset to run the new code: get to `>>> ` (see *Stopping the program* in the tool notes), then `write_repl("\x04")` (soft reset runs `boot.py` and `main.py`).
- **Try code in RAM first**: get to `>>> ` (see *Stopping the program* in the tool notes), then use raw REPL (`\x01`, code, `\x04` to run it; output ends with `\x04>`; `\x02` returns to the normal REPL) to test functions without writing files.
- Errors appear as `Traceback (most recent call last):`.
- There is usually no data serial port; `read_data` / `write_data` return an error.
- Libraries: `install_library` with micropython-lib names (e.g. `aioble`), `github:org/repo[/path]` or URLs, optionally `name@version`. They are written to `src/lib/` (compiled `.mpy` matching the board once it has been connected, `.py` before). Never use `mpremote` from Bash; it cannot reach the board.
