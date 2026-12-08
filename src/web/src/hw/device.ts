/**
 * Browser hardware adapter: Web Serial (REPL + optional data port) and the
 * CIRCUITPY drive through File System Access. Implements the frontend side of
 * the hw RPC (spec「MCP 工具与前后端分工」): serial.write, fs.read_all and
 * fs.apply. Project type and transport differences live only here. Also the
 * connect flow's board-side steps (D51): virtual boards and the CircuitPython
 * filesystem check.
 */
import type { FrontendMode, Hardware, HardwareCaps, HwSink } from "../adapters/types";
import { isAndroidApp } from "../android/bridge";
import { fromBase64, fromUtf8, sleep, toBase64, utf8 } from "./bytes";
import { byName, hashOnBoard, listFiles, readFile, removeFiles, writeVerified } from "./boardFs";
import { cpAutoreloadOff, cpAutoreloadRestore, cpFinishWrite, cpPrepareWrite, cpRecover, type CpWriteState } from "./cpAccess";
import * as msc from "./msc";
import { PlotBuffer } from "./plot";
import { RawRepl } from "./rawRepl";
import type { EmulatorPins } from "./emulator/link";
import { PortConn, type SerialLink } from "./serial";
import { bootOutUid, excluded } from "./syncRules";
import { SerialHistory } from "./serialHistory";

export type PortName = "repl" | "data";

/** What the backend is told about a virtual board (D52): it is never identified. */
export interface VirtualInfo {
  id: string;
  name: string;
  uid: string;
  runtime: string;
  version: string | null;
  mpy: number | null;
}

/**
 * CircuitPython filesystem access found by the connect flow (D51): writable over
 * serial, the CIRCUITPY drive, the runtime switch (D20, fallback), or none (the
 * help page).
 */
export type FsMode = "serial" | "msc" | "switch" | "none";

const SYNC_START = "\r\n[boady: syncing files…]\r\n";
const SYNC_END = "[boady: sync finished]\r\n";

/** Score how much a probe response looks like a REPL. */
export function replScore(text: string): number {
  let s = 0;
  if (text.includes(">>>")) s += 3;
  if (/KeyboardInterrupt|Traceback|REPL|soft reboot/.test(text)) s += 2;
  if (/CircuitPython|MicroPython/.test(text)) s += 2;
  return s;
}

/**
 * Which ports to open. ``chosen`` holds the ports the user picked in this page
 * session (board first, then its data port); only those are used, so picking
 * board B never opens an already granted board A. Without a choice (fresh
 * page load) the first granted port and one more port with the same VID/PID.
 */
export function choosePorts<P extends { getInfo(): SerialPortInfo }>(available: P[], chosen: P[]): P[] {
  if (chosen.length) return available.includes(chosen[0]) ? chosen.filter((p) => available.includes(p)).slice(0, 2) : [];
  if (!available.length) return [];
  const key = (p: P) => `${p.getInfo().usbVendorId}:${p.getInfo().usbProductId}`;
  return available.filter((p) => key(p) === key(available[0])).slice(0, 2);
}

export class DeviceManager implements Hardware {
  caps: HardwareCaps;
  mode: FrontendMode = isAndroidApp() ? "apk" : "browser";
  conns: Partial<Record<PortName, SerialLink>> = {};
  /** Raw output per port, for the xterm.js console. */
  history: Record<PortName, SerialHistory> = { repl: new SerialHistory(), data: new SerialHistory() };
  plot = new PlotBuffer(500);
  drive: FileSystemDirectoryHandle | null = null;
  driveOk = false; // permission granted for the stored handle
  busy: string | null = null;
  error: string | null = null;
  /** the connected virtual board, or null */
  virtual: VirtualInfo | null = null;
  /** CircuitPython: how files reach the board (null: not checked yet) */
  fsMode: FsMode | null = null;
  private chosen: SerialPort[] = [];
  private started = false;

  private sink: HwSink | null = null;
  private tap: RawRepl | null = null;
  private mutex: Promise<unknown> = Promise.resolve();
  private decoders: Record<PortName, TextDecoder> = { repl: new TextDecoder(), data: new TextDecoder() };
  private outbox: Record<PortName, Uint8Array[]> = { repl: [], data: [] };
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private connecting = false;
  private version = 0;
  private listeners = new Set<() => void>();

  constructor() {
    this.caps = { serial: "serial" in navigator, msc: msc.mscSupported() };
  }

  // ---- store plumbing for React ----
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getVersion = () => this.version;
  private bump() {
    this.version++;
    for (const l of this.listeners) l();
  }

  // ---- lifecycle ----
  bind(sink: HwSink): void {
    this.sink = sink;
  }

  /** Start once the app may connect boards (after the login, D51): auto-connects a granted board. */
  async init(): Promise<void> {
    if (this.started) return;
    this.started = true;
    // best effort only (IndexedDB may not finish while the page goes away); the emulator also
    // saves after every flash write
    window.addEventListener("pagehide", () => {
      void (this.conns.repl as { checkpoint?: () => Promise<void> } | undefined)?.checkpoint?.();
    });
    this.drive = await msc.loadDriveHandle();
    if (this.drive) this.driveOk = await msc.hasPermission(this.drive).catch(() => false);
    if (!this.caps.serial) return;
    navigator.serial.addEventListener("connect", () => this.autoConnect());
    navigator.serial.addEventListener("disconnect", (e: Event) => {
      const port = (e as any).target as SerialPort;
      if (Object.values(this.conns).some((c) => c?.port === port)) this.disconnect();
    });
    await this.autoConnect();
  }

  /** Called after the backend accepted the hello: (re)announce the board. */
  onConnected(): void {
    if (this.conns.repl) {
      this.announce();
      if (this.fsMode && this.fsMode !== "none") this.sink?.send({ type: "device.update", fs: this.fsMode });
    }
  }

  get attached(): boolean {
    return !!this.conns.repl;
  }

  /** The emulated Pico of a virtual board, if that is what is connected. */
  get emulated(): SerialLink["emulated"] {
    return this.conns.repl?.emulated;
  }

  /** The connected emulator's GPIOs (Emulator tab, D42), or null for a real board. */
  get emulatorPins(): EmulatorPins | null {
    const r = this.conns.repl as (SerialLink & Partial<EmulatorPins>) | undefined;
    return r?.emulated && typeof r.subscribe === "function" && typeof r.setPin === "function" ? (r as EmulatorPins) : null;
  }

  /**
   * Use a virtual board (D52). It goes through the same path as a real port (save,
   * console, plot) but is not identified: ``info`` is announced as it is. An uploaded
   * firmware's version is unknown until its first start: it is read from the board
   * here (``sys.implementation``) and returned, for the caller to keep.
   */
  /** Boards connected so far (real or virtual): a virtual board's start begun before another
   *  board connected is stale and does not take over (review 2026-12-06 round 4 #2). */
  connections = 0;

  async connectEmulator(link: SerialLink, info: VirtualInfo): Promise<VirtualInfo> {
    this.connections++;
    await this.disconnect();
    this.chosen = [];
    this.conns = { repl: link };
    link.onData = (b) => this.onData("repl", b);
    link.onLost = () => this.disconnect();
    link.onSaveError = (err) => {
      if (this.conns.repl !== link || this.error === err) return;
      if (err || this.error?.startsWith("flash_not_saved")) {
        this.error = err;
        this.bump();
      }
    };
    this.error = null;
    if (!info.version) {
      // another board may connect while the firmware is asked: this start then leaves the
      // connection alone, whatever its answer (review 2026-12-07 round 2 #3)
      try {
        const found = await this.probeImplementation();
        if (found.runtime !== info.runtime) throw new Error(`uf2_runtime_mismatch: ${found.runtime}`);
        info = { ...info, version: found.version, mpy: found.mpy };
      } catch (e) {
        if (this.conns.repl !== link) return info;
        await this.disconnect();
        throw e;
      }
      if (this.conns.repl !== link) return info;
    }
    this.virtual = info;
    this.announce();
    this.bump();
    return info;
  }

  /** Runtime, version and .mpy version of the firmware, over the raw REPL. */
  private async probeImplementation(): Promise<{ runtime: string; version: string; mpy: number | null }> {
    const out = await this.exclusive(() =>
      this.rawSession(AbortSignal.timeout(30000), (r) =>
        r.exec("import sys\nv=sys.implementation\nprint(v.name, '.'.join(str(x) for x in v.version[:3]), getattr(v, '_mpy', 0) & 0xff)"),
      ),
    );
    const [runtime, version, mpy] = out.trim().split(/\s+/);
    if (!runtime || !version) throw new Error(`identify_failed: ${out.trim()}`);
    return { runtime, version, mpy: Number(mpy) || null };
  }

  private announce() {
    const repl = this.conns.repl!;
    const info = repl.info;
    const v = this.virtual;
    this.sink?.send({
      type: "device.attached",
      usb: { vid: info.vid ?? null, pid: info.pid ?? null, msc: null },
      ports: (Object.keys(this.conns) as PortName[]).filter((p) => this.conns[p]),
      ...(repl.emulated && v ? { virtual: { id: v.id, uid: v.uid, runtime: v.runtime, version: v.version, mpy: v.mpy } } : {}),
    });
  }

  /** Identification failed: try again with the same board. */
  retryIdentify(): void {
    if (this.conns.repl) this.announce();
  }

  // ---- connect flow: CircuitPython filesystem (D51) ----
  /** ``storage.getmount('/').readonly`` and whether the runtime switch (D20) exists. */
  async checkFs(): Promise<{ readonly: boolean; canSwitch: boolean }> {
    const out = await this.exclusive(() =>
      this.rawSession(AbortSignal.timeout(30000), (r) =>
        r.exec("import storage\nprint(storage.getmount('/').readonly, hasattr(storage, 'unsafe_disable_usb_drive'))"),
      ),
    );
    const [ro, sw] = out.trim().split(/\s+/);
    if (ro !== "True" && ro !== "False") throw new Error(`fs_check_failed: ${out.trim()}`);
    return { readonly: ro === "True", canSwitch: sw === "True" };
  }

  /** Record the filesystem access; the backend is told (except "none"). */
  setFs(mode: FsMode | null): void {
    this.fsMode = mode;
    if (mode && mode !== "none") this.sink?.send({ type: "device.update", fs: mode });
    this.bump();
  }

  /** The chosen CIRCUITPY drive is this board's (its boot_out.txt names the identified UID). */
  async driveMatches(): Promise<boolean> {
    const uid = this.sink?.state()?.device.uid;
    if (!this.drive || !uid) return false;
    this.driveOk = await msc.hasPermission(this.drive).catch(() => false);
    if (!this.driveOk) return false;
    const found = bootOutUid((await msc.readText(this.drive, "boot_out.txt").catch(() => null)) ?? "");
    return !!found && found === uid;
  }

  /** User gesture: pick the board's port. */
  async requestBoard(): Promise<void> {
    this.error = null;
    let port: SerialPort;
    try {
      port = await navigator.serial.requestPort();
    } catch {
      return; // chooser cancelled
    }
    this.chosen = [port];
    await this.disconnect();
    await this.autoConnect();
  }

  /** User gesture: grant the second CDC interface (CircuitPython data port). */
  async requestDataPort(): Promise<void> {
    const repl = this.conns.repl;
    if (!repl?.port) return;
    const replPort = repl.port;
    const info = repl.info;
    let port: SerialPort;
    try {
      port = await navigator.serial.requestPort(info?.vid ? { filters: [{ usbVendorId: info.vid, usbProductId: info.pid }] } : undefined);
    } catch {
      return;
    }
    if (port === replPort) return;
    this.chosen = [replPort, port];
    await this.disconnect();
    await this.autoConnect();
  }

  async autoConnect(): Promise<void> {
    if (this.attached || this.connecting || !this.caps.serial) return;
    this.connecting = true;
    try {
      const group = choosePorts(await navigator.serial.getPorts(), this.chosen);
      if (!group.length) return;
      const conns: PortConn[] = [];
      for (const p of group) {
        const c = new PortConn(p);
        try {
          await c.open();
          conns.push(c);
        } catch (e: any) {
          this.error = `serial_open_failed: ${e?.message || e}`;
        }
      }
      if (!conns.length) return;
      const [repl, data] = conns.length > 1 ? await this.probeRoles(conns) : [conns[0], undefined];
      if (conns.some((c) => c.closed) || this.attached) {
        // lost while opening or probing, or another board (a virtual one) connected meanwhile:
        // never announced, nothing to detach, and the other board stays (review 2026-12-05;
        // review 2026-12-07 round 3 #2)
        for (const c of conns) await c.close().catch(() => {});
        return;
      }
      this.conns = { repl, ...(data ? { data } : {}) };
      this.connections++;
      this.error = null;
      this.announce();
      // after the announcement: data kept since open (a banner) goes to the backend now
      for (const name of ["repl", "data"] as PortName[]) {
        const c = this.conns[name];
        if (!c) continue;
        c.onData = (b) => this.onData(name, b);
        c.onLost = () => this.disconnect();
      }
    } finally {
      this.connecting = false;
      this.bump();
    }
  }

  /** Two ports from one board: the one answering Ctrl-C / Enter like a REPL is the console.
   *  What the ports sent (from their opening on) is handed back to them, for the console. */
  private async probeRoles(conns: PortConn[]): Promise<[PortConn, PortConn]> {
    const seen = conns.map(() => "");
    const got: Uint8Array[][] = conns.map(() => []);
    conns.forEach(
      (c, i) =>
        (c.onData = (b) => {
          got[i].push(b);
          seen[i] += fromUtf8(b);
        }),
    );
    for (const c of conns) await c.write(utf8("\r\x03")).catch(() => {});
    await sleep(300);
    for (const c of conns) await c.write(utf8("\r")).catch(() => {});
    await sleep(1200);
    conns.forEach((c, i) => c.handBack(got[i]));
    const scores = seen.map(replScore);
    const replIdx = scores[1] > scores[0] ? 1 : 0;
    return [conns[replIdx], conns[1 - replIdx]];
  }

  /** Hardware.release: the window was replaced by another one. */
  release(): void {
    void this.disconnect();
  }

  /** The board is gone the moment its ports are dropped: the backend is told then, before
   *  they close (slowly, for a virtual board saving its flash). A board that connects while
   *  they close is never detached by it, nor given the closing board's error (review
   *  2026-12-07 round 3 #2). */
  async disconnect(): Promise<void> {
    const conns = Object.values(this.conns).filter(Boolean) as PortConn[];
    if (!conns.length) return;
    this.conns = {};
    this.tap = null;
    this.virtual = null;
    this.fsMode = null;
    this.sink?.send({ type: "device.detached" });
    const gen = this.connections;
    let failed: string | null = null;
    for (const c of conns) {
      try {
        await c.close();
      } catch (e: any) {
        failed = String(e?.message || e);
      }
    }
    // a virtual board's last flash image was not stored: shown on the connect page; stored
    // after all, an earlier failure no longer holds
    if (this.connections === gen) {
      if (failed) this.error = failed;
      else if (this.error?.startsWith("flash_not_saved")) this.error = null;
    }
    this.bump();
  }

  // ---- serial streams ----
  private onData(port: PortName, b: Uint8Array) {
    if (port === "repl" && this.tap) {
      this.tap.feed(b);
      return;
    }
    this.toBackend(port, b);
    this.history[port].push(b);
    if (port === "repl") {
      // only the plotter re-renders React on serial data; the console follows `history` directly
      if (this.plot.feed(this.decoders.repl.decode(b, { stream: true }))) this.bump();
    }
  }

  private toBackend(port: PortName, b: Uint8Array) {
    this.outbox[port].push(b);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 30);
  }

  private flush() {
    this.flushTimer = null;
    for (const port of ["repl", "data"] as PortName[]) {
      const parts = this.outbox[port];
      if (!parts.length) continue;
      this.outbox[port] = [];
      const total = parts.reduce((n, p) => n + p.length, 0);
      const all = new Uint8Array(total);
      let o = 0;
      for (const p of parts) {
        all.set(p, o);
        o += p.length;
      }
      this.sink?.send({ type: "serial.data", port, b64: toBase64(all) });
    }
  }

  private marker(text: string) {
    const b = utf8(text);
    this.toBackend("repl", b);
    this.history.repl.push(b);
  }

  /** Serialise everything that writes to the REPL port. With ``signal``: work cancelled
   *  while it waited for its turn never runs (review 2026-12-05 #2, P2). */
  private exclusive<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const go = () => {
      if (signal?.aborted) throw new Error("cancelled");
      return fn();
    };
    const run = this.mutex.then(go, go);
    this.mutex = run.catch(() => {});
    return run;
  }

  /** MicroPython mounts a read-only ROMFS at /rom on some ports; it is not part of the board's files. */
  private skip(): string[] {
    const st = this.sink?.state();
    return (st?.project?.type ?? st?.device.runtime) === "micropython" ? ["/rom"] : [];
  }

  private port(name: PortName): SerialLink {
    const c = this.conns[name];
    if (!c) throw new Error(name === "data" ? "No data serial port is open." : "Device not connected.");
    return c;
  }

  /** User console input. Refused while the agent holds the port or a sync runs. */
  async consoleWrite(port: PortName, text: string): Promise<void> {
    const lock = this.sink?.state()?.serial.lock[port];
    if (lock === "agent" || (port === "repl" && this.busy)) throw new Error("read_only");
    const c = this.port(port);
    await this.exclusive(() => c.write(utf8(text)));
  }

  clearTerminal(port: PortName) {
    this.history[port].clear();
  }

  /**
   * A whole sync step: holds the REPL write lock and the busy flag (console
   * read-only, agent serial writes refused) from start to end, with the
   * "syncing" markers around it. A sync cancelled while it waited for the lock
   * never starts: not a byte goes to the board (review 2026-12-05 #4, P2).
   */
  private syncLocked<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.exclusive(async () => {
      this.busy = "sync";
      this.marker(SYNC_START);
      this.bump(); // console goes read-only
      try {
        return await fn();
      } finally {
        this.busy = null;
        this.marker(SYNC_END);
        this.bump();
      }
    }, signal);
  }

  /** One raw REPL session; the caller must hold the lock (syncLocked). */
  private async rawSession<T>(signal: AbortSignal, fn: (r: RawRepl) => Promise<T>): Promise<T> {
    const r = new RawRepl(this.port("repl"), signal);
    this.tap = r;
    try {
      await r.enter();
      return await fn(r);
    } finally {
      try {
        await r.exit();
      } catch {
        /* port gone */
      }
      await sleep(50);
      this.tap = null;
    }
  }

  private withRaw<T>(signal: AbortSignal, fn: (r: RawRepl) => Promise<T>): Promise<T> {
    this.port("repl");
    return this.syncLocked(() => this.rawSession(signal, fn), signal);
  }

  // ---- CIRCUITPY drive ----
  async chooseDrive(): Promise<void> {
    this.drive = await msc.pickDrive();
    this.driveOk = await msc.hasPermission(this.drive, true);
    this.bump();
  }

  async reauthorizeDrive(): Promise<void> {
    if (this.drive) this.driveOk = await msc.hasPermission(this.drive, true);
    this.bump();
  }

  async forgetDrive(): Promise<void> {
    this.drive = null;
    this.driveOk = false;
    await msc.saveDriveHandle(null);
    this.bump();
  }

  /** MSC only when the connect flow chose the drive (D60), it is still granted and its
   * boot_out.txt names this board. A remembered drive is not used once the board's
   * filesystem is writable over serial (the drive is then read-only; code review #5). */
  async pickChannel(): Promise<"msc" | "serial"> {
    return (await this.checkedChannel()).channel;
  }

  /** The channel, and for MSC the drive handle that was checked: the whole read or save uses
   *  it, even if another drive is chosen meanwhile (review 2026-12-06 round 3 #1). */
  private async checkedChannel(): Promise<{ channel: "serial" } | { channel: "msc"; drive: FileSystemDirectoryHandle }> {
    const st = this.sink?.state();
    let out: { channel: "serial" } | { channel: "msc"; drive: FileSystemDirectoryHandle } = { channel: "serial" };
    const drive = this.drive;
    if (this.fsMode === "msc" && !this.emulated && st?.project?.type === "circuitpython" && drive && st.device.uid) {
      this.driveOk = await msc.hasPermission(drive).catch(() => false);
      if (this.driveOk) {
        const uid = bootOutUid((await msc.readText(drive, "boot_out.txt")) ?? "");
        if (uid && uid === st.device.uid) out = { channel: "msc", drive };
      }
    }
    if (st?.device.channel !== out.channel) this.sink?.send({ type: "device.update", channel: out.channel });
    return out;
  }

  // ---- hw RPC ----
  async handle(op: string, params: any, signal: AbortSignal): Promise<any> {
    switch (op) {
      case "serial.write": {
        const c = this.port(params.port === "data" ? "data" : "repl");
        if (params.port !== "data" && this.busy) throw new Error("A file sync is running on the REPL port; try again when it finishes.");
        await this.exclusive(() => c.write(utf8(String(params.data ?? ""))), signal);
        return {};
      }
      case "fs.read_all":
        return this.readAll(signal, params.known);
      case "fs.apply":
        return this.apply(params.files || {}, params.delete || [], signal);
      default:
        throw new Error(`unknown hardware op ${op}`);
    }
  }

  /**
   * All board files. ``known`` (path -> sha256): over serial, a file whose board hash
   * equals its known hash is listed in ``same`` instead of being transferred (hashing
   * on the board is much cheaper than printing the bytes). The drive is read directly.
   */
  private async readAll(signal: AbortSignal, known?: Record<string, string>) {
    const files = byName<string>();
    const same: string[] = [];
    const ch = await this.checkedChannel();
    if (ch.channel === "msc") {
      for (const [p, f] of await msc.walk(ch.drive)) {
        if (signal.aborted) throw new Error("cancelled");
        files[p] = toBase64(await msc.readBytes(f));
      }
      return { files, channel: "msc" };
    }
    await this.withRaw(signal, async (r) => {
      const paths = (await listFiles(r, this.skip())).map((e) => e.path).filter((p) => !excluded(p));
      const check = known ? paths.filter((p) => typeof known[p] === "string") : [];
      const hashes = check.length ? await hashOnBoard(r, check) : null; // null: no hashlib, read everything
      for (const p of paths) {
        // only a file the mirror knows can be "same" (a new file has no known hash: undefined === undefined)
        if (hashes && known && typeof known[p] === "string" && hashes[p] === known[p]) same.push(p);
        else files[p] = toBase64(await readFile(r, p));
      }
    });
    return { files, same, channel: "serial" };
  }

  private async apply(files: Record<string, string>, del: string[], signal: AbortSignal) {
    const type = this.sink?.state()?.project?.type;
    const written = Object.keys(files).sort();
    const deleted = del.filter((p) => !excluded(p)).sort();
    const ch = await this.checkedChannel();
    if (ch.channel === "msc") {
      const drive = ch.drive;
      // one locked section from "autoreload off" to "autoreload restored":
      // nobody can type Ctrl-D into a half-written sync
      await this.syncLocked(async () => {
        const prev = await this.rawSession(signal, cpAutoreloadOff);
        try {
          // deletions first: a file that becomes a directory (or back) blocks its new path (review 9)
          for (const p of deleted) {
            if (signal.aborted) throw new Error("cancelled");
            await msc.removeFile(drive, p);
          }
          for (const p of written) {
            if (signal.aborted) throw new Error("cancelled");
            await msc.writeFile(drive, p, fromBase64(files[p]));
          }
        } finally {
          await this.rawSession(AbortSignal.timeout(20000), (r) => cpAutoreloadRestore(r, prev)).catch(() => {});
        }
      }, signal);
      return { written, deleted, channel: "msc", restarted: false };
    }
    // the board the files are written to: it is the one saved and restarted, even if another
    // board connects meanwhile (review 2026-12-07 round 3 #1)
    const link = this.port("repl");
    let restart = false;
    await this.withRaw(signal, async (r) => {
      const st: CpWriteState = { disabledUsb: false };
      try {
        if (type === "circuitpython") await cpPrepareWrite(r, st);
        await removeFiles(r, deleted); // first: it may block a new path (file <-> directory, review 9)
        for (const p of written) await writeVerified(r, p, fromBase64(files[p]));
      } catch (e: any) {
        try {
          await cpRecover(r, st);
        } catch (e2: any) {
          this.error = `drive_not_restored: ${e2?.message || e2}`;
          throw new Error(`${e?.message || e}; also could not give the CIRCUITPY drive back (${e2?.message || e2}) — press reset on the board.`);
        }
        throw e;
      }
      await cpFinishWrite(r, st);
      restart = type === "circuitpython";
    });
    await (link as { checkpoint?: () => Promise<void> }).checkpoint?.(); // emulator: persist its flash
    // soft reload runs code.py; not once the sync was cancelled or its board is gone
    const restarted =
      restart &&
      (await this.exclusive(async () => {
        if (signal.aborted || this.conns.repl !== link) return false;
        await link.write(utf8("\x04"));
        return true;
      }));
    return { written, deleted, channel: "serial", restarted };
  }
}
