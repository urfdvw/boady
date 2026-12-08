# boady

Your microcontroller coding buddy.

boady lets you do agent coding for **CircuitPython** and **MicroPython** boards with Claude Code, from a computer or an Android phone. Claude Code runs in a small backend on your own device and signs in with your Claude subscription (no API key). The web frontend shows the conversation and talks to your board over USB (Web Serial, and the CIRCUITPY drive for CircuitPython), or runs a virtual board in the browser.

> Status: phases 1–5 implemented — chat, files, git, settings, CircuitPython and MicroPython boards over USB in desktop Chrome and in the Android app, virtual boards in the browser. The phone setup (Linux terminal + app) still has to be tried on the Pixel. See `Specs/additional_specs.md`.

## Install

Requirements: Python 3.10+, git and the [Claude Code](https://docs.claude.com/en/docs/claude-code) CLI (`claude`; install it yourself, boady can sign it in). `gh` (GitHub CLI) is needed only to sign in to GitHub, clone private repositories and publish.

```bash
curl -fsSL https://raw.githubusercontent.com/urfdvw/boady/main/install.sh | bash
```

The installer puts boady in `~/boady` with its own Python environment (Debian/Ubuntu: it installs python3-venv, git, gh and qrencode with apt; macOS: it only checks), then prints the start command and the pairing code. Run it again to upgrade. Start the backend by hand and keep that terminal open:

```bash
~/boady/.venv/bin/python ~/boady/run.py
```

It prints a pairing code and a link like `http://127.0.0.1:8765/#token=…`. On a computer, open the link in Chrome; the page remembers the code. To see the code again: `~/boady/.venv/bin/python ~/boady/run.py --show-token`. The backend only listens on 127.0.0.1.

### On the phone (Pixel): Linux terminal + the boady app

1. Turn on the Linux terminal (Settings → System → Developer options → Linux development environment) and open the **Terminal** app.
2. In the terminal: install Claude Code, run the installer above, then start the backend with the printed command. When the terminal asks to forward port **8765**, allow it.
3. Keep the Terminal app open (do not swipe it away from recent apps: that shuts Linux down) and set its battery use to **Unrestricted**.
4. Install the app: download [`dist/android/boady.apk`](https://github.com/urfdvw/boady/raw/main/dist/android/boady.apk) on the phone and open it (allow installing apps from your browser). Open boady and paste the pairing code once.
5. Plug the board in with a USB-C OTG adapter. The app talks to the board over USB serial (and the CIRCUITPY drive if the phone mounts it) and keeps the connection while it is in the background.

If the backend is not running, the app says so and has a button to open the Terminal.

## Using boady

### Start: log in, then connect a board

1. **Log in to Claude** (first start only). If Claude Code is not logged in, boady shows a login page: **Sign in** opens the Claude authorization link; paste the code it gives you back into boady. You can also paste a long-lived token from `claude setup-token`. Settings → **Sign in again** reopens this page.
2. **Connect a board.** Every start begins here; there is no project without a board.
   - **Real board** (desktop Chrome): pick its serial port. A board you picked before is connected automatically when it is plugged in. boady identifies the board in the background (UID, runtime, firmware).
   - **Virtual board**: an emulated Raspberry Pi Pico in this browser. The list lets you create one (a name, and built-in CircuitPython, built-in MicroPython, or your own RP2040 UF2 file with its runtime) and delete one. Each virtual board has its own machine ID and its own files, kept in the browser; it never changes firmware (delete it and create a new one). Virtual boards have no real pins, no CIRCUITPY drive and run slower than a real Pico.
   - **CircuitPython filesystem.** CircuitPython normally lets only the computer write its files (the CIRCUITPY drive). boady checks and then:
     - the serial filesystem is enabled (`storage.remount("/", readonly=False)` in `boot.py`): nothing to do;
     - otherwise, on a real board, choose the CIRCUITPY drive (boady checks it belongs to this board); **Without the drive** makes boady switch the drive off for a moment on every save, when the firmware supports it;
     - neither is possible (older firmware): a help page shows the `boot.py` lines; edit it, hard-reset the board and press **Reconnect**.
3. **Project.** A board bound to one project opens it. Otherwise the projects page lists your projects (those of the board's runtime can be opened; opening one binds it to this board), **New project** (the type is the board's runtime; optionally a private GitHub repository) and **Clone a repository** (only boady projects with the board's runtime). Right after creating or cloning, boady asks once how to make project and board equal: **Board → local**, **Local → board**, or **Not now**.

If the board goes away while you work, a connect screen covers the app; the project, the conversation and Claude's current turn carry on. Connecting the same board again continues; another board closes the project.

Each project is a git repository under `~/.boady/projects/`:

```
<project>/
├── src/        # goes to the board (code.py / main.py, lib/, CIRCUIT.md)
├── boady.json  # project type: "circuitpython" or "micropython"
├── CLAUDE.md   # references and general way of working
├── DESIGN.md   # goals and architecture
└── README.md
```

### Tabs

Chat, Files, Version, Serial, Plot, Library, Device, Emulator (virtual boards only), Settings. Click a tab to open it; on a computer Ctrl/Cmd-click opens the two most recently used tabs side by side; on a touch screen press two tabs with two fingers. Landscape puts the tab bar on top and splits left/right; portrait puts it on the left and splits top/bottom.

- **Files**: the project files, edited directly — there is no save button for your computer's copy: typing is written within half a second, and edits by Claude or other programs show up live. boady keeps a copy of what is on the board; files under `src/` that differ from the board are *unsaved* and marked like git: **A** (green) only in the project, **D** (red, in italics) only on the board, **M** (yellow) different. **Save** writes the checked files (or the open one) to the board — a file only on the board is deleted there. **Don't save** takes the board's version back into the project — a file only in the project is deleted. The diff button compares a file with the board; **Refresh** reads the board again (for files the board's program wrote). While the open file is being deleted the editor is read-only.
- **Chat**: Claude works in the project. The switch at the top sets what it may do on its own: **Write-protect** (default) asks you before Claude saves to the board; **Fully automatic** never asks. Anything outside the project is refused at both levels. Stop a turn with the stop button. What you type and have not sent stays in the box while you look at other tabs (per project, until the page is reloaded).
- **Version**: the project's git changes with diffs and the history. **Commit** (or **Commit and push** when there is a remote) — leave the message empty and Claude writes it. A commit first waits for the open file's last edits to be written; if they could not be written (or a kept draft waits for your choice in the Files tab), nothing is committed until you settle them. **Pull** with a remote, **Publish to GitHub** without one. If your uncommitted changes conflict with the pulled ones, the pull says so and names the files: they then hold conflict markers (your changes are also in `git stash`); ask Claude to resolve them. boady never commits or pushes on its own.
- **Serial**: REPL (and data) console; type directly in the terminal. Below it the REPL keys for phones: Ctrl-C stop, Ctrl-D soft reset, Ctrl-E paste mode, Ctrl-A raw REPL, Ctrl-B normal REPL, and Clear. Read-only while Claude is using the port or a save runs.
- **Plot**: prints like `(1.2, 3.4)` on the REPL become live curves (Mu editor convention).
- **Library**: CircuitPython uses circup (bundle names); MicroPython uses mip (micropython-lib names, `github:org/repo` or a URL). Libraries are installed into `src/lib` and reach the board when you save.
- **Device**: the board (real or virtual), UID, runtime, firmware, filesystem access, channel, when the board was last read and how many files are unsaved; **Read board**, **Save all** (like a commit, it first waits for the open file's last edits; if they could not be written, nothing is saved), **Add data port** (CircuitPython: after enabling it in `boot.py`, pick the second interface), **Disconnect**.
- **Emulator** (virtual boards): the Pico with a virtual LED and button on every GPIO. LEDs behave like real LEDs (lit only while the pin is driven to their lighting level; the on-board LED is GP25 → resistor → LED → GND as on a real Pico); holding a button (or switching it on) drives the pin low or high, releasing it leaves the pin to its pull resistor. Tap a pin name to choose push button or switch, the level it drives, and whether its LED is wired to GND or to 3V3; the settings belong to the virtual board. Pinch (touch) or Ctrl+wheel (computer) to zoom, drag to move.
- **Settings**: language (English / 中文), Claude account (sign in again), GitHub sign-in (a one-time code for github.com/login/device), pairing code reset, keep-alive hints for the phone, project list.

Your conversation is tied to the project: closing the browser or restarting the backend resumes the same Claude session.

## Development

See `CLAUDE.md` for build and test commands and `Specs/specs.md` for the architecture.
