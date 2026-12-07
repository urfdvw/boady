/**
 * Virtual boards (D52): emulated Raspberry Pi Picos made outside any project, each
 * with its own machine ID (flash unique ID), firmware and filesystem, kept in
 * this browser's IndexedDB. A virtual board is never identified: its runtime,
 * version and .mpy version are known since it was made.
 */
import { EmulatorLink, type PicoHost } from "./link";
import { loadParts, removeParts, savedDrives, type KeyValue, browserStorage } from "./parts";
import { FLASH_SIZE, randomUid, type PinState } from "./pico";

export type Runtime = "circuitpython" | "micropython";

/** Built-in firmware (public/emulator/SOURCE.md); version and .mpy version are fixed with the file. */
export const FIRMWARE: Record<Runtime, { file: string; label: string; version: string; mpy: number }> = {
  micropython: { file: "micropython-rpi_pico-1.29.0.uf2", label: "MicroPython 1.29.0", version: "1.29.0", mpy: 6 },
  circuitpython: { file: "circuitpython-raspberry_pi_pico-10.3.2.uf2", label: "CircuitPython 10.3.2", version: "10.3.2", mpy: 6 },
};

/** The part of a Worker that WorkerHost uses (a real Worker, or a fake in tests). */
export interface WorkerLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((e: MessageEvent) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
  onmessageerror: ((e: MessageEvent) => void) | null;
}

/**
 * Talks to pico.worker.ts. Every wait can fail: a Worker error, an error
 * reported by the Worker, or a timeout rejects it, and a crash while running
 * calls onLost (like an unplugged board).
 */
export class WorkerHost implements PicoHost {
  onData: (b: Uint8Array) => void = () => {};
  onLost: () => void = () => {};
  onFlashChanged: () => void = () => {};
  onPins: (p: PinState) => void = () => {};
  /** The last levels the worker sent, also before anyone listened (review 2026-12-06 round 3 #9). */
  lastPins: PinState | null = null;
  private readyP: Promise<void>;
  private readyRes!: () => void;
  private readyRej!: (e: Error) => void;
  private nextId = 1;
  private waits = new Map<number, { res: (f: Uint8Array) => void; rej: (e: Error) => void }>();
  private dead: Error | null = null;
  private started = false;

  constructor(
    private w: WorkerLike,
    private timeouts = { readyMs: 60000, flashMs: 20000 },
  ) {
    this.readyP = new Promise((res, rej) => ((this.readyRes = res), (this.readyRej = rej)));
    this.readyP.catch(() => {}); // observed via ready()
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === "data") this.onData(m.bytes);
      else if (m.type === "ready") {
        this.started = true;
        this.readyRes();
      } else if (m.type === "flash") {
        this.waits.get(m.id)?.res(m.flash);
        this.waits.delete(m.id);
      } else if (m.type === "flashChanged") this.onFlashChanged();
      else if (m.type === "pins") {
        this.lastPins = m.pins;
        this.onPins(m.pins);
      }
      else if (m.type === "error") this.fail(new Error(`emulator_failed: ${m.message}`));
    };
    w.onerror = (e) => this.fail(new Error(`emulator_failed: ${e.message || "worker error"}`));
    w.onmessageerror = () => this.fail(new Error("emulator_failed: unreadable message from the worker"));
  }

  private fail(err: Error) {
    if (this.dead) return;
    this.dead = err;
    this.readyRej(err);
    for (const w of this.waits.values()) w.rej(err);
    this.waits.clear();
    if (this.started) this.onLost();
  }

  write(b: Uint8Array) {
    if (!this.dead) this.w.postMessage({ type: "write", bytes: b });
  }

  setPin(pin: number, value: boolean | null) {
    if (!this.dead) this.w.postMessage({ type: "setPin", pin, value });
  }

  ready(): Promise<void> {
    return withTimeout(this.readyP, this.timeouts.readyMs, "emulator_failed: the firmware did not start");
  }

  flash(): Promise<Uint8Array> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    const p = new Promise<Uint8Array>((res, rej) => this.waits.set(id, { res, rej }));
    this.w.postMessage({ type: "flash", id });
    return withTimeout(p, this.timeouts.flashMs, "emulator_failed: no flash image from the worker").finally(() => this.waits.delete(id));
  }

  stop() {
    try {
      this.w.postMessage({ type: "stop" });
    } catch {
      /* already gone */
    }
    setTimeout(() => this.w.terminate(), 100);
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<T>((_, rej) => (timer = setTimeout(() => rej(new Error(message)), ms)))]).finally(() =>
    clearTimeout(timer),
  );
}

export const RP2040_FAMILY = 0xe48bff56;

/**
 * A UF2 starts with its block magic; anything else (an error page, a truncated file) is
 * refused, and so is a UF2 for another chip (its family ID, when the block names one).
 */
export function checkFirmware(bytes: Uint8Array, name: string): Uint8Array {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 512 || bytes.length % 512 !== 0 || v.getUint32(0, true) !== 0x0a324655 || v.getUint32(4, true) !== 0x9e5d5157) {
    throw new Error(`not_uf2: ${name} is not a UF2 firmware image`);
  }
  const flags = v.getUint32(8, true);
  if (flags & 0x2000 && v.getUint32(28, true) !== RP2040_FAMILY) {
    throw new Error(`not_rp2040: ${name} is not firmware for the RP2040 (Raspberry Pi Pico)`);
  }
  return bytes;
}

// ---- IndexedDB: the list of virtual boards, their flash and uploaded firmware ----
const DB = "boady-virtual-boards";
const STORES = ["boards", "flash", "firmware"] as const;
type StoreName = (typeof STORES)[number];

function db(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      for (const s of STORES) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s);
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

/** One request in its own transaction. Settles when the transaction does: a request can
 *  succeed and its transaction still be rolled back (quota, a crash), and then nothing was
 *  stored, so a write counts only on `complete` (review 2026-12-05, P2). */
async function idb<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => res(req.result);
    // a failed request aborts the transaction (its error event is not prevented): rejected here, once
    tx.onabort = () => rej(tx.error ?? req.error ?? new Error(`the ${store} transaction was aborted`));
  });
}

export interface VirtualBoard {
  id: string;
  name: string;
  runtime: Runtime;
  /** built-in firmware, or a UF2 the user uploaded (kept in the "firmware" store) */
  firmware: "builtin" | "uf2";
  firmwareLabel: string;
  /** machine ID: the 8-byte flash unique ID, upper-case hex (the board's UID) */
  uid: string;
  /** firmware version and .mpy version; null for an uploaded UF2 until its first start */
  version: string | null;
  mpy: number | null;
  created: number;
}

export const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
export const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

export async function listBoards(): Promise<VirtualBoard[]> {
  const all = await idb<VirtualBoard[]>("boards", "readonly", (s) => s.getAll() as IDBRequest<VirtualBoard[]>);
  return all.sort((a, b) => a.created - b.created);
}

export async function putBoard(b: VirtualBoard): Promise<void> {
  await idb("boards", "readwrite", (s) => s.put(b, b.id));
}

export interface NewBoard {
  name: string;
  runtime: Runtime;
  /** an uploaded UF2; omitted: the built-in firmware of ``runtime`` */
  uf2?: { bytes: Uint8Array; name: string };
}

/** Make a virtual board: a new machine ID; the firmware is flashed at its first start. */
export async function createBoard(n: NewBoard): Promise<VirtualBoard> {
  const name = n.name.trim();
  if (!name) throw new Error("invalid_board_name");
  if (n.uf2) checkFirmware(n.uf2.bytes, n.uf2.name);
  const fw = FIRMWARE[n.runtime];
  const b: VirtualBoard = {
    id: `vb-${toHex(randomUid()).slice(0, 12).toLowerCase()}`,
    name,
    runtime: n.runtime,
    firmware: n.uf2 ? "uf2" : "builtin",
    firmwareLabel: n.uf2 ? n.uf2.name : fw.label,
    uid: toHex(randomUid()),
    version: n.uf2 ? null : fw.version,
    mpy: n.uf2 ? null : fw.mpy,
    created: Date.now(),
  };
  if (n.uf2) await idb("firmware", "readwrite", (s) => s.put(n.uf2!.bytes, b.id));
  await putBoard(b);
  return b;
}

/** Delete a virtual board with its files, uploaded firmware and Emulator-tab settings. */
export async function deleteBoard(id: string, kv: KeyValue | null = browserStorage()): Promise<void> {
  for (const s of STORES) await idb(s, "readwrite", (st) => st.delete(id));
  removeParts(id, kv);
}

/** Exported for tests. ``undefined`` only when the board has no saved image (a new board);
 *  a failed read is thrown: taken for a new board, the start would flash the firmware afresh
 *  and store that over the board's files (code review #55). */
export async function loadFlash(id: string): Promise<Uint8Array | undefined> {
  try {
    return await idb<Uint8Array | undefined>("flash", "readonly", (s) => s.get(id));
  } catch (e: any) {
    throw new Error(`flash_not_read: ${e?.message || e}`);
  }
}

/** Exported for tests. A failure is thrown (code review, #26): the caller tells the user
 *  that the board's files are not kept, instead of losing them silently. */
export async function saveFlash(id: string, flash: Uint8Array): Promise<void> {
  try {
    await idb("flash", "readwrite", (s) => s.put(flash, id));
  } catch (e: any) {
    throw new Error(`flash_not_saved: ${e?.message || e}`);
  }
}

/** What startBoard needs from the browser (replaced in tests). */
export interface EmulatorEnv {
  fetch(url: string): Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;
  worker(): WorkerLike;
  storage: KeyValue | null;
}

const browserEnv = (): EmulatorEnv => ({
  fetch: (url) => fetch(url),
  worker: () => new Worker(new URL("./pico.worker.ts", import.meta.url), { type: "module" }),
  storage: browserStorage(),
});

async function firmwareOf(b: VirtualBoard, env: EmulatorEnv): Promise<Uint8Array> {
  if (b.firmware === "uf2") {
    const fw = await idb<Uint8Array | undefined>("firmware", "readonly", (s) => s.get(b.id));
    if (!fw) throw new Error("emulator_failed: the uploaded firmware of this virtual board is missing");
    return checkFirmware(fw, b.firmwareLabel);
  }
  const file = FIRMWARE[b.runtime].file;
  const res = await env.fetch(`./emulator/firmware/${file}`);
  if (!res.ok) throw new Error(`emulator_failed: firmware download returned HTTP ${res.status}`);
  return checkFirmware(new Uint8Array(await res.arrayBuffer()), file);
}

/** Start a virtual board: its saved flash (firmware and files), or, the first time, its
 * firmware freshly flashed; the image is saved at once, so the board keeps that firmware. */
export async function startBoard(b: VirtualBoard, env: EmulatorEnv = browserEnv()): Promise<EmulatorLink> {
  const saved = await loadFlash(b.id);
  // a stored image of the wrong size is reported, never replaced: the user decides whether
  // to delete the board (code review #55)
  if (saved !== undefined && !(saved instanceof Uint8Array && saved.length === FLASH_SIZE)) throw new Error("flash_damaged");
  const flash = saved ?? null;
  const firmware = flash ? null : await firmwareOf(b, env);
  const worker = env.worker();
  const host = new WorkerHost(worker);
  // Switches left on in the Emulator tab are part of the start parameters: the worker applies
  // them before the first instruction, whether or not the tab is open (reviews 8 and 9).
  const inputs = savedDrives(loadParts(b.id, env.storage));
  worker.postMessage({ type: "start", firmware, flash, uid: fromHex(b.uid), inputs });
  try {
    await host.ready();
    // a new board's first image is saved at once; if that fails the board is not started
    // (code review #17: the worker kept running and a retry started a second one)
    if (!flash) await saveFlash(b.id, await host.flash());
  } catch (e) {
    host.stop();
    throw e;
  }
  return new EmulatorLink(host, { runtime: b.runtime, firmware: b.firmwareLabel, board: b.id }, (f) => saveFlash(b.id, f));
}
