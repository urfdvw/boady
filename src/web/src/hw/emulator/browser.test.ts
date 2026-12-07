/// <reference types="node" />
import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";
import "fake-indexeddb/auto";
import { checkFirmware, createBoard, deleteBoard, fromHex, listBoards, loadFlash, putBoard, saveFlash, startBoard, toHex, WorkerHost, type WorkerLike } from "./browser";
import { loadParts, storeParts } from "./parts";
import { EmulatorLink } from "./link";

class FakeWorker implements WorkerLike {
  sent: any[] = [];
  terminated = false;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  onmessageerror: ((e: MessageEvent) => void) | null = null;
  postMessage(msg: unknown) {
    this.sent.push(msg);
  }
  terminate() {
    this.terminated = true;
  }
  reply(data: unknown) {
    this.onmessage?.({ data } as MessageEvent);
  }
  crash(message: string) {
    this.onerror?.({ message } as ErrorEvent);
  }
}

describe("browser emulator failures (review 3, finding 5)", () => {
  it("a worker error during start rejects ready() instead of hanging", async () => {
    const w = new FakeWorker();
    const host = new WorkerHost(w);
    w.crash("boom");
    await expect(host.ready()).rejects.toThrow("emulator_failed: boom");
  });

  it("an error reported by the worker rejects ready()", async () => {
    const w = new FakeWorker();
    const host = new WorkerHost(w);
    w.reply({ type: "error", message: "not a UF2 block at offset 0" });
    await expect(host.ready()).rejects.toThrow("not a UF2 block");
  });

  it("ready() times out when the firmware never starts", async () => {
    const host = new WorkerHost(new FakeWorker(), { readyMs: 30, flashMs: 30 });
    await expect(host.ready()).rejects.toThrow("did not start");
  });

  it("a crash while running fails pending flash reads and reports the board lost", async () => {
    const w = new FakeWorker();
    const host = new WorkerHost(w);
    let lost = false;
    const link = new EmulatorLink(host, { runtime: "micropython", firmware: "x" });
    link.onLost = () => (lost = true);
    w.reply({ type: "ready" });
    await host.ready();
    const pending = host.flash();
    w.crash("out of memory");
    await expect(pending).rejects.toThrow("out of memory");
    expect(lost).toBe(true);
    await expect(host.flash()).rejects.toThrow("out of memory");
  });

  it("a flash read times out", async () => {
    const w = new FakeWorker();
    const host = new WorkerHost(w, { readyMs: 1000, flashMs: 30 });
    w.reply({ type: "ready" });
    await expect(host.flash()).rejects.toThrow("no flash image");
  });

  it("closing a broken emulator still stops it", async () => {
    const w = new FakeWorker();
    const host = new WorkerHost(w);
    const link = new EmulatorLink(host, { runtime: "micropython", firmware: "x" });
    w.reply({ type: "ready" });
    w.crash("gone");
    await link.close();
    expect(w.sent.some((m) => m.type === "stop")).toBe(true);
  });

  it("refuses something that is not a UF2 (e.g. an error page), or a UF2 for another chip", () => {
    expect(() => checkFirmware(new TextEncoder().encode("<html>404</html>"), "fw.uf2")).toThrow("not_uf2");
    for (const f of ["micropython-rpi_pico-1.29.0.uf2", "circuitpython-raspberry_pi_pico-10.3.2.uf2"]) {
      const real = new Uint8Array(readFileSync(new URL(`../../../public/emulator/firmware/${f}`, import.meta.url)));
      expect(checkFirmware(real, f)).toBe(real);
      const other = real.slice(0, 512);
      new DataView(other.buffer).setUint32(8, 0x2000, true);
      new DataView(other.buffer).setUint32(28, 0x68ed2b88, true); // RP2350 family
      expect(() => checkFirmware(other, "rp2350.uf2")).toThrow("not_rp2040");
    }
  });

});

describe("virtual boards in IndexedDB (D52)", () => {
  const uf2 = () => new Uint8Array(readFileSync(new URL("../../../public/emulator/firmware/micropython-rpi_pico-1.29.0.uf2", import.meta.url)));

  it("makes boards with their own machine ID; built-in firmware data is known, an uploaded UF2's is not yet", async () => {
    const a = await createBoard({ name: " pico A ", runtime: "circuitpython" });
    const b = await createBoard({ name: "pico B", runtime: "micropython", uf2: { bytes: uf2(), name: "my.uf2" } });
    expect(a.name).toBe("pico A");
    expect(a.uid).toMatch(/^[0-9A-F]{16}$/);
    expect(a.uid).not.toBe(b.uid);
    expect([a.version, a.mpy, a.firmware]).toEqual(["10.3.2", 6, "builtin"]);
    expect([b.version, b.mpy, b.firmware, b.firmwareLabel]).toEqual([null, null, "uf2", "my.uf2"]);
    expect((await listBoards()).map((x) => x.id)).toEqual(expect.arrayContaining([a.id, b.id]));
    await putBoard({ ...b, version: "1.29.0", mpy: 6 });
    expect((await listBoards()).find((x) => x.id === b.id)?.version).toBe("1.29.0");
    await expect(createBoard({ name: "  ", runtime: "micropython" })).rejects.toThrow("invalid_board_name");
    await expect(createBoard({ name: "bad", runtime: "micropython", uf2: { bytes: new Uint8Array(10), name: "x.uf2" } })).rejects.toThrow("not_uf2");
    expect(toHex(fromHex(a.uid))).toBe(a.uid);
  });

  it("keeps each board's files apart; deleting a board removes its files and settings", async () => {
    const kv = new Map<string, string>();
    const storage = { getItem: (k: string) => kv.get(k) ?? null, setItem: (k: string, v: string) => void kv.set(k, v), removeItem: (k: string) => void kv.delete(k) };
    const a = await createBoard({ name: "a", runtime: "micropython" });
    const b = await createBoard({ name: "b", runtime: "micropython" });
    await saveFlash(a.id, new Uint8Array(2 * 1024 * 1024).fill(7));
    await saveFlash(b.id, new Uint8Array(2 * 1024 * 1024).fill(9));
    expect((await loadFlash(a.id))![12345]).toBe(7);
    expect((await loadFlash(b.id))![12345]).toBe(9);
    storeParts(a.id, { parts: { 14: { button: "toggle", drive: "low", led: "activeHigh" } }, on: [14] }, storage);
    await deleteBoard(a.id, storage);
    expect((await listBoards()).some((x) => x.id === a.id)).toBe(false);
    expect(await loadFlash(a.id)).toBeUndefined();
    expect(loadParts(a.id, storage)).toEqual({ parts: {}, on: [] });
    expect((await loadFlash(b.id))![12345]).toBe(9);
  });

  it("closing a running board saves its flash through the link", async () => {
    const w = new FakeWorker();
    const host = new WorkerHost(w);
    const link = new EmulatorLink(host, { runtime: "circuitpython", firmware: "x" }, (f) => saveFlash("vb-close", f));
    w.reply({ type: "ready" });
    await host.ready();
    const closing = link.close();
    const req = w.sent.find((m) => m.type === "flash");
    w.reply({ type: "flash", id: req.id, flash: new Uint8Array(2 * 1024 * 1024).fill(3) });
    await closing;
    expect((await loadFlash("vb-close"))![0]).toBe(3);
    expect(w.sent.some((m) => m.type === "stop")).toBe(true);
  });

  it("a flash image that cannot be stored is reported, and cleared once storing works (code review #26)", async () => {
    const w = new FakeWorker();
    const host = new WorkerHost(w);
    let fail = true;
    const link = new EmulatorLink(host, { runtime: "circuitpython", firmware: "x" }, async (f) => {
      if (fail) throw new Error("flash_not_saved: QuotaExceededError");
      await saveFlash("vb-quota", f);
    });
    const errors: (string | null)[] = [];
    link.onSaveError = (e) => errors.push(e);
    w.reply({ type: "ready" });
    await host.ready();
    for (const ok of [false, true]) {
      fail = !ok;
      const cp = link.checkpoint();
      for (let i = 0; i < 50 && !w.sent.filter((m) => m.type === "flash")[ok ? 1 : 0]; i++) await new Promise((r) => setTimeout(r, 5));
      const req = w.sent.filter((m) => m.type === "flash")[ok ? 1 : 0];
      w.reply({ type: "flash", id: req.id, flash: new Uint8Array(2 * 1024 * 1024).fill(5) });
      await cp;
    }
    expect(errors).toEqual(["flash_not_saved: QuotaExceededError", null]);
    expect((await loadFlash("vb-quota"))![0]).toBe(5);
  });

  it("starts an uploaded UF2 from IndexedDB, with the board's machine ID", async () => {
    const b = await createBoard({ name: "u", runtime: "micropython", uf2: { bytes: uf2(), name: "my.uf2" } });
    const w = new FakeWorker();
    const started = startBoard(b, { fetch: async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }), worker: () => w, storage: null });
    for (let i = 0; i < 50 && !w.sent.some((m) => m.type === "start"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(w.sent[0].firmware.length).toBe(uf2().length);
    expect(toHex(w.sent[0].uid)).toBe(b.uid);
    w.reply({ type: "ready" });
    // a new board: the freshly flashed image is saved at once
    for (let i = 0; i < 50 && !w.sent.some((m) => m.type === "flash"); i++) await new Promise((r) => setTimeout(r, 10));
    const req = w.sent.find((m) => m.type === "flash");
    w.reply({ type: "flash", id: req.id, flash: new Uint8Array(2 * 1024 * 1024).fill(7) });
    expect((await started).emulated).toEqual({ runtime: "micropython", firmware: "my.uf2", board: b.id });
    expect((await loadFlash(b.id))![0]).toBe(7);
  });

  it("a new board whose first image cannot be read is stopped (code review #17)", async () => {
    const b = await createBoard({ name: "dies", runtime: "micropython", uf2: { bytes: uf2(), name: "d.uf2" } });
    const w = new FakeWorker();
    const started = startBoard(b, { fetch: async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }), worker: () => w, storage: null });
    for (let i = 0; i < 50 && !w.sent.some((m) => m.type === "start"); i++) await new Promise((r) => setTimeout(r, 10));
    w.reply({ type: "ready" });
    for (let i = 0; i < 50 && !w.sent.some((m) => m.type === "flash"); i++) await new Promise((r) => setTimeout(r, 10));
    w.crash("worker died");
    await expect(started).rejects.toThrow();
    expect(w.sent.some((m) => m.type === "stop")).toBe(true);
    expect(await loadFlash(b.id)).toBeFalsy();
  });

  it("a failed read of the saved image stops the start and keeps the image (code review #55)", async () => {
    const b = await createBoard({ name: "flaky", runtime: "circuitpython" });
    await saveFlash(b.id, new Uint8Array(2 * 1024 * 1024).fill(9));
    const open = indexedDB.open;
    (indexedDB as any).open = () => {
      const r: any = { error: new Error("UnknownError") };
      setTimeout(() => r.onerror?.());
      return r;
    };
    let workers = 0;
    const env = { fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) }), worker: () => (workers++, new FakeWorker()), storage: null };
    try {
      await expect(startBoard(b, env)).rejects.toThrow("flash_not_read");
    } finally {
      (indexedDB as any).open = open;
    }
    expect(workers).toBe(0);
    expect((await loadFlash(b.id))![12345]).toBe(9);
    // a stored image of the wrong size is reported, not replaced
    await saveFlash(b.id, new Uint8Array(1024).fill(4));
    await expect(startBoard(b, env)).rejects.toThrow("flash_damaged");
    expect(workers).toBe(0);
    expect((await loadFlash(b.id))!.length).toBe(1024);
  });

  it("a board with a saved image is never flashed again (D52, code review #8)", async () => {
    const b = await createBoard({ name: "kept", runtime: "circuitpython" });
    await saveFlash(b.id, new Uint8Array(2 * 1024 * 1024).fill(9));
    let fetched = 0;
    const w = new FakeWorker();
    const started = startBoard(b, {
      fetch: async () => (fetched++, { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }),
      worker: () => w,
      storage: null,
    });
    for (let i = 0; i < 50 && !w.sent.some((m) => m.type === "start"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(w.sent[0].firmware).toBeNull();
    expect(w.sent[0].flash[0]).toBe(9);
    expect(fetched).toBe(0);
    w.reply({ type: "ready" });
    await started;
    expect(w.sent.some((m) => m.type === "flash")).toBe(false);
  });
});

describe("saving while running in the browser (review 4, finding 5)", () => {
  it("a flash write reported by the worker saves the image", async () => {
    const w = new FakeWorker();
    const host = new WorkerHost(w);
    new EmulatorLink(host, { runtime: "micropython", firmware: "x", board: "vb-p9" }, (f) => saveFlash("vb-p9", f));
    w.reply({ type: "ready" });
    await host.ready();
    w.reply({ type: "flashChanged" });
    await new Promise((r) => setTimeout(r, 0));
    const req = w.sent.find((m) => m.type === "flash");
    expect(req, "no flash requested after flashChanged").toBeTruthy();
    w.reply({ type: "flash", id: req.id, flash: new Uint8Array(2 * 1024 * 1024).fill(5) });
    for (let i = 0; i < 50 && !(await loadFlash("vb-p9")); i++) await new Promise((r) => setTimeout(r, 10));
    expect((await loadFlash("vb-p9"))![100]).toBe(5);
  });
});


describe("saved switches (review 8, finding 5)", () => {
  it("are passed to the worker with the start parameters, without the Emulator tab", async () => {
    const kv = new Map<string, string>();
    const storage = { getItem: (k: string) => kv.get(k) ?? null, setItem: (k: string, v: string) => void kv.set(k, v) };
    const board = await createBoard({ name: "sw", runtime: "micropython" });
    storeParts(board.id, { parts: { 14: { button: "toggle", drive: "low", led: "activeHigh" }, 3: { button: "toggle", drive: "high", led: "activeHigh" } }, on: [14, 3] }, storage);
    const w = new FakeWorker();
    const uf2 = readFileSync(new URL("../../../public/emulator/firmware/micropython-rpi_pico-1.29.0.uf2", import.meta.url));
    const started = startBoard(board, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => uf2.buffer.slice(uf2.byteOffset, uf2.byteOffset + uf2.byteLength) }),
      worker: () => w,
      storage,
    });
    for (let i = 0; i < 50 && !w.sent.some((m) => m.type === "start"); i++) await new Promise((r) => setTimeout(r, 10));
    // wiring only: the switches travel with the start parameters (the firmware test in
    // onEmulator.test.ts shows they are applied before the program runs)
    expect(w.sent.map((m) => m.type)).toEqual(["start"]);
    expect(w.sent[0].inputs).toEqual([[14, false], [3, true]]);
    w.reply({ type: "ready" });
    for (let i = 0; i < 50 && !w.sent.some((m) => m.type === "flash"); i++) await new Promise((r) => setTimeout(r, 10));
    w.reply({ type: "flash", id: w.sent.find((m) => m.type === "flash").id, flash: new Uint8Array(2 * 1024 * 1024) });
    const link = await started;
    expect(link.emulated.board).toBe(board.id);
  });
});

describe("IndexedDB writes count only once committed (review 2026-12-05, P2)", () => {
  /** The put request succeeds, then its transaction is aborted (quota, a crash, the browser): nothing is stored. */
  async function withAbortAfterPut<T>(fn: () => Promise<T>): Promise<T> {
    const proto = (globalThis as any).IDBObjectStore.prototype;
    const put = proto.put;
    proto.put = function (this: IDBObjectStore, ...args: unknown[]) {
      const req = put.apply(this, args);
      const tx = this.transaction;
      req.addEventListener("success", () => tx.abort());
      return req;
    };
    try {
      return await fn();
    } finally {
      proto.put = put;
    }
  }

  it("a flash image whose transaction is rolled back is reported as not saved", async () => {
    await saveFlash("vb-abort", new Uint8Array(16).fill(1));
    await expect(withAbortAfterPut(() => saveFlash("vb-abort", new Uint8Array(16).fill(2)))).rejects.toThrow(/flash_not_saved/);
    expect((await loadFlash("vb-abort"))![0]).toBe(1); // the old image, as reported
  });

  it("a board whose record is rolled back is not reported as created", async () => {
    await expect(withAbortAfterPut(() => createBoard({ name: "lost", runtime: "micropython" }))).rejects.toBeTruthy();
    expect((await listBoards()).some((b) => b.name === "lost")).toBe(false);
  });
});

it("a write request that fails is reported, not committed as success (review 2026-12-05, P2)", async () => {
  const proto = (globalThis as any).IDBObjectStore.prototype;
  const put = proto.put;
  proto.put = function () {
    throw Object.assign(new Error("QuotaExceededError"), { name: "QuotaExceededError" });
  };
  try {
    await expect(saveFlash("vb-fail", new Uint8Array(4))).rejects.toThrow(/flash_not_saved: QuotaExceededError/);
  } finally {
    proto.put = put;
  }
  expect(await loadFlash("vb-fail")).toBeUndefined();
});

describe("disconnecting a virtual board whose last image is not stored (review 2026-12-05 #3, P2)", () => {
  /** A running emulator whose flash read can be made to fail. */
  function host(fill: number) {
    const h = {
      stopped: false,
      readFails: null as string | null,
      onData: (_b: Uint8Array) => {},
      write() {},
      setPin() {},
      ready: async () => {},
      flash: async () => {
        if (h.readFails) throw new Error(h.readFails);
        return new Uint8Array(2 * 1024 * 1024).fill(fill);
      },
      stop() {
        h.stopped = true;
      },
    };
    return h;
  }

  async function connected(id: string, fill: number, save: (f: Uint8Array) => Promise<void>) {
    const { DeviceManager } = await import("../device");
    const h = host(fill);
    const link = new EmulatorLink(h, { runtime: "circuitpython", firmware: "x", board: id }, save);
    const dm = new DeviceManager();
    const sent: any[] = [];
    dm.bind({ send: (m) => sent.push(m), state: () => null });
    await dm.connectEmulator(link, { id, name: id, uid: "U", runtime: "circuitpython", version: "9.2.1", mpy: 6 });
    return { dm, sent, h, link };
  }

  it("the failed store is shown, the board still stops and is detached", async () => {
    await saveFlash("vb-close-quota", new Uint8Array(2 * 1024 * 1024).fill(1));
    const { dm, sent, h } = await connected("vb-close-quota", 2, async () => {
      throw new Error("flash_not_saved: QuotaExceededError");
    });
    await dm.disconnect();
    expect(dm.error).toBe("flash_not_saved: QuotaExceededError");
    expect(h.stopped).toBe(true);
    expect(sent.at(-1)).toEqual({ type: "device.detached" });
    expect((await loadFlash("vb-close-quota"))![0]).toBe(1); // the old image: what is lost is said
  });

  it("a flash that cannot be read at the end is shown too", async () => {
    const { dm, h } = await connected("vb-close-read", 2, (f) => saveFlash("vb-close-read", f));
    h.readFails = "emulator_failed: worker gone";
    await dm.disconnect();
    expect(dm.error).toBe("flash_not_saved: emulator_failed: worker gone");
    expect(h.stopped).toBe(true);
  });

  it("stored at the end after all: an earlier failure is no longer shown", async () => {
    let fail = true;
    const { dm, link } = await connected("vb-close-ok", 4, async (f) => {
      if (fail) throw new Error("flash_not_saved: QuotaExceededError");
      await saveFlash("vb-close-ok", f);
    });
    await link.checkpoint();
    expect(dm.error).toBe("flash_not_saved: QuotaExceededError");
    fail = false;
    await dm.disconnect();
    expect(dm.error).toBeNull();
    expect((await loadFlash("vb-close-ok"))![0]).toBe(4);
  });
});

describe("GPIO levels sent before the board's link exists (review 2026-12-06 round 3 #9)", () => {
  it("the link starts with the last levels the worker sent, while the first image was saved", async () => {
    const board = await createBoard({ name: "pins", runtime: "micropython" });
    const w = new FakeWorker();
    const uf2 = readFileSync(new URL("../../../public/emulator/firmware/micropython-rpi_pico-1.29.0.uf2", import.meta.url));
    const started = startBoard(board, {
      fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => uf2.buffer.slice(uf2.byteOffset, uf2.byteOffset + uf2.byteLength) }),
      worker: () => w,
      storage: null,
    });
    for (let i = 0; i < 50 && !w.sent.some((m) => m.type === "start"); i++) await new Promise((r) => setTimeout(r, 10));
    w.reply({ type: "pins", pins: { levels: 1 << 3, outputs: 0 } }); // before ready
    w.reply({ type: "ready" });
    for (let i = 0; i < 50 && !w.sent.some((m) => m.type === "flash"); i++) await new Promise((r) => setTimeout(r, 10));
    // the program drives GP14 high while the first image is being saved; no change follows
    w.reply({ type: "pins", pins: { levels: (1 << 14) | (1 << 3), outputs: 1 << 14 } });
    w.reply({ type: "flash", id: w.sent.find((m) => m.type === "flash").id, flash: new Uint8Array(2 * 1024 * 1024) });
    const link = await started;
    expect(link.pins).toEqual({ levels: (1 << 14) | (1 << 3), outputs: 1 << 14 });
  });
});

describe("a flash image the worker does not send in time (review 2026-12-06 round 4 #5)", () => {
  it("is reported as not saved; a worker that died is reported as lost instead", async () => {
    for (const how of ["no answer", "worker died"]) {
      const w = new FakeWorker();
      const host = new WorkerHost(w, { readyMs: 1000, flashMs: 30 });
      const link = new EmulatorLink(host, { runtime: "micropython", firmware: "x", board: "vb-late" }, async () => {});
      const errors: (string | null)[] = [];
      let lost = 0;
      link.onSaveError = (e) => void errors.push(e);
      link.onLost = () => void lost++;
      w.reply({ type: "ready" });
      await host.ready();
      const done = link.checkpoint();
      if (how === "worker died") w.crash("boom");
      await done;
      if (how === "no answer") {
        expect(errors.length).toBe(1);
        expect(errors[0]).toMatch(/^flash_not_saved: .*no flash image/);
        expect(lost).toBe(0);
      } else {
        expect(errors).toEqual([]);
        expect(lost).toBe(1);
      }
    }
  });
});
