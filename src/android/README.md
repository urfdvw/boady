# boady Android app

A thin native shell around the page the backend serves (`http://127.0.0.1:8765/`; on the Pixel the backend runs in the Linux terminal, which forwards the port). See `Specs/additional_specs.md` D63–D66.

- `MainActivity` — the WebView; offline page (`assets/offline.html`) with "Open Terminal"; links outside the backend open in the browser; Back goes home; chat notifications while in the background.
- `Bridge` — the `boadyNative` WebMessage channel (only for the backend's origin): `{id, op, args}` → `{id, ok, result | error}`, native events `{event, …}`.
- `SerialHub` — USB serial with usb-serial-for-android, for the page's `navigator.serial` shim (`src/web/src/android/serialShim.ts`).
- `Saf` — the CIRCUITPY drive through the Storage Access Framework, for the page's `showDirectoryPicker` shim (`src/web/src/android/safShim.ts`).
- `BoardService` — foreground service (`connectedDevice`) while a serial port is open.

Build: see "Build and test" in the repository's `CLAUDE.md`.
