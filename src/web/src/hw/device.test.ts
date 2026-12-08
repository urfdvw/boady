import { describe, expect, it } from "vitest";
import { fromUtf8, parsePyBytes, pyBytes, toBase64, utf8 } from "./bytes";
import { choosePorts, DeviceManager, replScore } from "./device";
import { removeFile } from "./msc";
import { RawRepl } from "./rawRepl";
import { FakeDir, FakeFile } from "./fakeDrive";

/** A scripted CircuitPython-like board, for faults the emulator cannot produce on demand. */
function fakeCircuitPython(dm: DeviceManager, opts: { hashlib: boolean }) {
  const fs: Record<string, Uint8Array> = { "/code.py": utf8("old\n"), "/boot_out.txt": utf8("UID:ABCD\n"), "/gone.py": utf8("x") };
  const state = { raw: false, pending: "", usbDisabled: false, writing: null as null | { path: string; data: number[] }, sent: "" };
  const emit = (s: string) => queueMicrotask(() => (dm as any).onData("repl", utf8(s)));
  const run = (code: string): [string, string] => {
    const P = (m: RegExpMatchArray | null) => (m ? fromUtf8(parsePyBytes(m[1])) : "");
    if (code.includes("print(supervisor.runtime.autoreload)")) return ["True\r\n", ""];
    if (code.includes("getmount('/').readonly, hasattr")) return [`${state.usbDisabled ? "False" : "True"} True\r\n`, ""];
    if (code.includes("hasattr(storage")) return [`True ${state.usbDisabled ? "False" : "True"}\r\n`, ""];
    if (code.includes("unsafe_disable_usb_drive()")) return ((state.usbDisabled = true), ["", ""]);
    if (code.includes("print(storage.getmount('/').readonly)")) return [state.usbDisabled ? "False\r\n" : "True\r\n", ""];
    if (code.includes("enable_usb_drive()")) return ((state.usbDisabled = false), ["", ""]);
    if (code.includes("def _bw")) return [Object.entries(fs).map(([p, d]) => `F ${d.length} ${pyBytes(utf8(p))}\r\n`).join(""), ""];
    if (code.startsWith("import hashlib")) return opts.hashlib ? ["", ""] : ["", "ImportError: no module named 'hashlib'\r\n"];
    const rd = code.match(/with open\((b'[^']*')\.decode\(\),'rb'\)/);
    if (rd) return [`${pyBytes(fs[P(rd)])}\r\n`, ""];
    const w = code.match(/^f=open\((b'[^']*')\.decode\(\),'wb'\)/);
    if (w) {
      if (!state.usbDisabled) return ["", "OSError: [Errno 30] Read-only filesystem\r\n"];
      state.writing = { path: P(w), data: [] };
    }
    const chunk = code.match(/^w\((b'.*')\)$/s);
    if (chunk && state.writing) state.writing.data.push(...parsePyBytes(chunk[1]));
    if (code.startsWith("f.close()") && state.writing) {
      fs[state.writing.path] = Uint8Array.from(state.writing.data);
      state.writing = null;
    }
    if (code.includes("os.remove")) {
      const first = code.split("for d in")[0];
      for (const m of first.matchAll(/(b'[^']*')\.decode\(\)/g)) delete fs[fromUtf8(parsePyBytes(m[1]))];
    }
    return ["", ""];
  };
  const conn = {
    port: {} as SerialPort,
    async write(data: Uint8Array) {
      const s = fromUtf8(data);
      state.sent += s;
      for (const ch of s) {
        if (!state.raw) {
          if (ch === "\x01") {
            state.raw = true;
            emit("raw REPL; CTRL-B to exit\r\n>");
          } else if (ch === "\x04") emit("soft reboot\r\ncode.py output:\r\nhello\r\n");
          continue;
        }
        if (ch === "\x01") {
          state.pending = ""; // pyexec: Ctrl-A in raw mode resets the raw REPL
          emit("raw REPL; CTRL-B to exit\r\n>");
        } else if (ch === "\x03") {
          state.pending = ""; // pyexec: Ctrl-C clears the line
        } else if (ch === "\x02") {
          state.raw = false;
          emit("\r\nAdafruit CircuitPython 9.2.1\r\n>>> ");
        } else if (ch === "\x04") {
          const [o, e] = run(state.pending);
          state.pending = "";
          emit("OK" + o + "\x04" + e + "\x04>");
        } else if (!(ch === "\r" && state.pending === "")) state.pending += ch;
      }
    },
    close: async () => {},
    info: { vid: 0x239a, pid: 0x80f4 },
  };
  (dm as any).conns = { repl: conn };
  return { fs, state };
}

function setup(type: "circuitpython" | "micropython" = "circuitpython") {
  const dm = new DeviceManager();
  const sent: any[] = [];
  const st: any = { project: { type }, device: { uid: "ABCD", channel: null }, serial: { lock: { repl: null, data: null } } };
  dm.bind({ send: (m) => sent.push(m), state: () => st });
  return { dm, sent };
}

describe("DeviceManager with a scripted board (fault injection; real runs: emulator/onEmulator.test.ts)", () => {
  it("refuses console input while the agent holds the port", async () => {
    const { dm } = setup();
    fakeCircuitPython(dm, { hashlib: true });
    (dm as any).sink.state = () => ({ project: { type: "circuitpython" }, device: {}, serial: { lock: { repl: "agent" } } });
    await expect(dm.consoleWrite("repl", "x")).rejects.toThrow("read_only");
  });

  it("reports a missing data port", async () => {
    const { dm } = setup();
    fakeCircuitPython(dm, { hashlib: true });
    await expect(dm.handle("serial.write", { port: "data", data: "x" }, new AbortController().signal)).rejects.toThrow("No data serial port");
  });
});

describe("review fixes", () => {
  it("gives the drive back when a serial sync is cancelled (finding 7)", async () => {
    const { dm } = setup();
    const { state } = fakeCircuitPython(dm, { hashlib: false });
    const ac = new AbortController();
    const timer = setInterval(() => state.usbDisabled && state.writing && ac.abort(), 1);
    const big = toBase64(new Uint8Array(4000));
    await expect(dm.handle("fs.apply", { files: { "big.bin": big }, delete: [] }, ac.signal)).rejects.toThrow("cancelled");
    clearInterval(timer);
    expect(state.usbDisabled).toBe(false);
    expect(state.sent).toContain("storage.enable_usb_drive()");
  });

  it("opens only the port the user picked (finding 3)", () => {
    const port = (vid: number) => ({ getInfo: () => ({ usbVendorId: vid, usbProductId: 1 }) });
    const a = port(1);
    const b = port(2);
    const b2 = port(2);
    expect(choosePorts([a, b], [b])).toEqual([b]);
    expect(choosePorts([a, b, b2], [b, b2])).toEqual([b, b2]);
    expect(choosePorts([a], [b])).toEqual([]); // picked board gone: do not fall back to another board
    expect(choosePorts([b, a, b2], [])).toEqual([b, b2]); // no choice yet (page load)
  });
});

function withDrive(dm: DeviceManager, fs: "msc" | "serial" = "msc") {
  dm.setFs(fs);
  const root = new FakeDir();
  root.children.set("boot_out.txt", new FakeFile("boot_out.txt", utf8("UID:ABCD\n")));
  for (const n of ["a.py", "b.py", "c.py"]) root.children.set(n, new FakeFile(n, utf8(n)));
  dm.drive = root as unknown as FileSystemDirectoryHandle;
  return root;
}

describe("MSC channel", () => {
  it("stops deleting when cancelled (review 2, finding 5)", async () => {
    const { dm } = setup();
    fakeCircuitPython(dm, { hashlib: true });
    const root = withDrive(dm);
    const ac = new AbortController();
    root.onRemove = () => ac.abort(); // cancel right after the first deletion
    await expect(dm.handle("fs.apply", { files: {}, delete: ["a.py", "b.py", "c.py"] }, ac.signal)).rejects.toThrow("cancelled");
    expect([...root.children.keys()].sort()).toEqual(["b.py", "boot_out.txt", "c.py"]);
  });
});

describe("file <-> directory on the drive (review 9, finding 5)", () => {
  it("replaces a file by a directory of the same name and back", async () => {
    const { dm } = setup();
    fakeCircuitPython(dm, { hashlib: true });
    const root = withDrive(dm);
    const b64 = (t: string) => btoa(t);
    await dm.handle("fs.apply", { files: { data: b64("a file") }, delete: [] }, new AbortController().signal);
    await dm.handle("fs.apply", { files: { "data/log.txt": b64("1") }, delete: ["data"] }, new AbortController().signal);
    expect(root.children.get("data")?.kind).toBe("directory");
    await dm.handle("fs.apply", { files: { data: b64("a file again") }, delete: ["data/log.txt"] }, new AbortController().signal);
    expect(root.children.get("data")?.kind).toBe("file");
  });
});

describe("MSC deletion errors (code review #10)", () => {
  it("a missing file is fine; a refused deletion fails the save", async () => {
    const root = new FakeDir();
    root.children.set("a.py", new FakeFile("a.py", utf8("a")));
    await removeFile(root as unknown as FileSystemDirectoryHandle, "gone.py");
    await removeFile(root as unknown as FileSystemDirectoryHandle, "a.py/x.py");
    root.removeEntry = async () => {
      throw new DOMException("read-only", "NotAllowedError");
    };
    await expect(removeFile(root as unknown as FileSystemDirectoryHandle, "a.py")).rejects.toThrow("read-only");
  });
});

describe("MSC lock", () => {
  it("keeps the console read-only for the whole MSC sync (review 2, finding 6)", async () => {
    const { dm } = setup();
    const { state } = fakeCircuitPython(dm, { hashlib: true });
    const root = withDrive(dm);
    let duringWrite: unknown = "not tried";
    root.onRemove = () => {
      duringWrite = dm.consoleWrite("repl", "\x04").then(
        () => "sent",
        (e) => e.message,
      );
    };
    await dm.handle("fs.apply", { files: {}, delete: ["a.py"] }, new AbortController().signal);
    expect(await duringWrite).toBe("read_only");
    expect(dm.busy).toBeNull();
    expect(state.sent).toContain("supervisor.runtime.autoreload=False");
    expect(state.sent).toContain("supervisor.runtime.autoreload=True");
  });
});

describe("channel follows the connect flow's filesystem access (code review #5)", () => {
  it("a remembered drive is not used once the board is writable over serial", async () => {
    const { dm, sent } = setup();
    fakeCircuitPython(dm, { hashlib: true });
    withDrive(dm, "serial");
    expect(await dm.pickChannel()).toBe("serial");
    dm.setFs("msc");
    expect(await dm.pickChannel()).toBe("msc");
    expect(sent.filter((m) => m.type === "device.update" && "channel" in m).map((m) => m.channel).at(-1)).toBe("msc");
  });
});

describe("connect flow steps (D51, D52)", () => {
  it("checks the CircuitPython filesystem: read-only drive, runtime switch available", async () => {
    const { dm } = setup();
    fakeCircuitPython(dm, { hashlib: true });
    expect(await dm.checkFs()).toEqual({ readonly: true, canSwitch: true });
  });

  it("records the filesystem access and tells the backend (not 'none')", () => {
    const { dm, sent } = setup();
    dm.setFs("switch");
    dm.setFs("none");
    expect(sent.filter((m) => m.type === "device.update")).toEqual([{ type: "device.update", fs: "switch" }]);
    expect(dm.fsMode).toBe("none");
  });

  it("announces a virtual board with its known data; disconnecting forgets it", async () => {
    const { dm, sent } = setup();
    let closed = false;
    const link: any = { info: {}, port: null, emulated: { runtime: "micropython", firmware: "x", board: "vb-1" }, onData: () => {}, onLost: () => {}, write: async () => {}, close: async () => void (closed = true) };
    const info = { id: "vb-1", name: "pico", uid: "0102030405060708", runtime: "micropython", version: "1.29.0", mpy: 6 };
    expect(await dm.connectEmulator(link, info)).toEqual(info);
    const att = sent.find((m) => m.type === "device.attached");
    expect(att.virtual).toEqual({ id: "vb-1", uid: "0102030405060708", runtime: "micropython", version: "1.29.0", mpy: 6 });
    expect(dm.virtual?.name).toBe("pico");
    dm.setFs("serial");
    await dm.disconnect();
    expect(closed).toBe(true);
    expect(dm.virtual).toBeNull();
    expect(dm.fsMode).toBeNull();
    expect(sent.at(-1)).toEqual({ type: "device.detached" });
  });

  it("a real board is announced without virtual data", async () => {
    const { dm, sent } = setup();
    fakeCircuitPython(dm, { hashlib: true });
    dm.retryIdentify();
    const att = sent.find((m) => m.type === "device.attached");
    expect(att).toBeTruthy();
    expect(att.virtual).toBeUndefined();
  });
});

describe("role probe", () => {
  it("scores REPL-like output", () => {
    expect(replScore("\r\nKeyboardInterrupt\r\n>>> ")).toBeGreaterThan(replScore("12,34\r\n"));
    expect(replScore("")).toBe(0);
  });
});

describe("a sync cancelled while it waits for the port (review 2026-12-05 #4, P2)", () => {
  /** Holds the port lock (like a console write or another sync) until released. */
  function holdLock(dm: DeviceManager) {
    let release!: () => void;
    void (dm as any).exclusive(() => new Promise<void>((r) => (release = r)));
    return () => release();
  }

  for (const [name, op, params] of [
    ["reading the board", "fs.read_all", {}],
    ["saving over serial", "fs.apply", { files: { "a.py": toBase64(utf8("x")) }, delete: [] }],
  ] as const) {
    it(`${name}: nothing is sent to the board, the program keeps running`, async () => {
      const { dm } = setup();
      const { state } = fakeCircuitPython(dm, { hashlib: true });
      const release = holdLock(dm);
      const ac = new AbortController();
      const run = dm.handle(op, params, ac.signal);
      await new Promise((r) => setTimeout(r, 0));
      ac.abort(); // Stop, while it waits
      release();
      await expect(run).rejects.toThrow("cancelled");
      expect(state.sent).toBe("");
      expect(dm.busy).toBeNull();
    });
  }

  it("saving to the drive: nothing is sent to the board either", async () => {
    const { dm } = setup();
    const { state } = fakeCircuitPython(dm, { hashlib: true });
    withDrive(dm);
    const release = holdLock(dm);
    const ac = new AbortController();
    const run = dm.handle("fs.apply", { files: {}, delete: ["a.py"] }, ac.signal);
    await new Promise((r) => setTimeout(r, 0));
    ac.abort();
    release();
    await expect(run).rejects.toThrow("cancelled");
    expect(state.sent).toBe("");
  });

  it("a raw REPL session cancelled before it began sends no Ctrl-C", async () => {
    const sent: string[] = [];
    const ac = new AbortController();
    ac.abort();
    const r = new RawRepl({ write: async (b: Uint8Array) => void sent.push(fromUtf8(b)) }, ac.signal);
    await expect(r.enter()).rejects.toThrow("cancelled");
    expect(sent).toEqual([]);
  });

  it("a command cancelled after its last bytes went out is not run: no Ctrl-D (review 2026-12-06 round 3 #4)", async () => {
    for (const size of [10, 600]) {
      const sent: string[] = [];
      const ac = new AbortController();
      const code = "open('made.txt','w').close()".padEnd(size, " ");
      const r = new RawRepl(
        {
          write: async (b: Uint8Array) => {
            sent.push(fromUtf8(b));
            if (sent.join("").endsWith(code)) ac.abort(); // Stop arrives while the last chunk settles
          },
        },
        ac.signal,
      );
      r.feed(utf8(">"));
      await expect(r.exec(code)).rejects.toThrow("cancelled");
      expect(sent.join("")).toBe(code);
      expect(sent.join("")).not.toContain("\x04");
    }
  });
});

describe("the drive checked for the board is the one used to the end (review 2026-12-06 round 3 #1)", () => {
  /** Another board's drive, chosen while a sync runs (right after this board's UID was read). */
  function swapAfterCheck(dm: DeviceManager, root: FakeDir) {
    const other = new FakeDir();
    other.children.set("boot_out.txt", new FakeFile("boot_out.txt", utf8("UID:OTHER\n")));
    other.children.set("a.py", new FakeFile("a.py", utf8("other a")));
    const get = root.getFileHandle.bind(root);
    root.getFileHandle = async (name: string, opts?: { create?: boolean }) => {
      const f = await get(name, opts);
      if (name === "boot_out.txt") dm.drive = other as unknown as FileSystemDirectoryHandle;
      return f;
    };
    return other;
  }

  it("a save goes on deleting and writing on the checked drive", async () => {
    const { dm } = setup();
    fakeCircuitPython(dm, { hashlib: true });
    const root = withDrive(dm);
    const other = swapAfterCheck(dm, root);
    const r = await dm.handle("fs.apply", { files: { "new.py": btoa("new") }, delete: ["a.py"] }, new AbortController().signal);
    expect(r.channel).toBe("msc");
    expect([...other.children.keys()].sort()).toEqual(["a.py", "boot_out.txt"]);
    expect([...root.children.keys()].sort()).toEqual(["b.py", "boot_out.txt", "c.py", "new.py"]);
  });

  it("a read reads the checked drive", async () => {
    const { dm } = setup();
    fakeCircuitPython(dm, { hashlib: true });
    const root = withDrive(dm);
    swapAfterCheck(dm, root);
    const r = await dm.handle("fs.read_all", {}, new AbortController().signal);
    expect(Object.keys(r.files).sort()).toEqual(["a.py", "b.py", "boot_out.txt", "c.py"]);
    expect(atob(r.files["a.py"])).toBe("a.py");
  });
});

describe("a virtual board asked for its firmware while another board connects (review 2026-12-07 round 2 #3)", () => {
  const link = (name: string, closed: string[]) => ({ info: {}, port: null, emulated: { runtime: "micropython", firmware: name }, onData: () => {}, onLost: () => {}, write: async () => {}, close: async () => void closed.push(name) });
  for (const outcome of ["fails", "answers"] as const) {
    it(`an answer that ${outcome} late leaves the board connected since alone`, async () => {
      const { dm, sent } = setup();
      const closed: string[] = [];
      let answer!: (ok: boolean) => void;
      // the uploaded firmware's first start: its version is asked over the raw REPL
      (dm as any).probeImplementation = () =>
        new Promise((resolve, reject) => (answer = (ok) => (ok ? resolve({ runtime: "micropython", version: "1.28.0", mpy: 6 }) : reject(new Error("port closed")))));
      const a = link("A", closed);
      const old = dm.connectEmulator(a as any, { id: "A", name: "A", uid: "AAAA", runtime: "micropython", version: null, mpy: null }).catch((e) => e);
      await new Promise((r) => setTimeout(r, 0));
      const b = link("B", closed);
      await dm.connectEmulator(b as any, { id: "B", name: "B", uid: "BBBB", runtime: "micropython", version: "1.29.0", mpy: 6 });
      expect(closed).toEqual(["A"]); // B's connection closed A's
      answer(outcome === "answers");
      const got = await old;
      expect(got).not.toBeInstanceOf(Error); // nothing to report: that start is over
      expect(dm.conns.repl).toBe(b);
      expect(closed).toEqual(["A"]);
      expect(dm.virtual?.uid).toBe("BBBB");
      const attached = sent.filter((m) => m.type === "device.attached" || m.type === "device.detached");
      expect(attached.at(-1)).toMatchObject({ type: "device.attached", virtual: { uid: "BBBB" } });
      expect(attached.filter((m) => m.virtual?.uid === "AAAA")).toEqual([]);
      await dm.disconnect();
    });
  }
});

describe("every board connected is counted (review 2026-12-06 round 4 #2)", () => {
  it("a virtual board and a real one each count, so a start begun before them knows it is stale", async () => {
    const { dm } = setup();
    const before = dm.connections;
    const link = { info: {}, port: null, onData: () => {}, onLost: () => {}, onSaveError: () => {}, write: async () => {}, close: async () => {} };
    await dm.connectEmulator(link as any, { id: "vb", name: "v", uid: "AB", runtime: "micropython", version: "1.29.0", mpy: 6 });
    expect(dm.connections).toBe(before + 1);
    await dm.disconnect();
    const port = {
      getInfo: () => ({ usbVendorId: 0x2e8a, usbProductId: 5 }),
      open: async () => {},
      setSignals: async () => {},
      close: async () => {},
      readable: new ReadableStream<Uint8Array>({ start() {} }),
      writable: new WritableStream<Uint8Array>(),
    };
    (globalThis as any).navigator ??= {};
    const nav = globalThis.navigator as any;
    const serial = nav.serial;
    nav.serial = { getPorts: async () => [port] };
    dm.caps = { ...dm.caps, serial: true };
    try {
      await dm.autoConnect();
    } finally {
      nav.serial = serial;
    }
    expect(dm.attached).toBe(true);
    expect(dm.connections).toBe(before + 2);
    await dm.disconnect();
  });
});

describe("a file named __proto__ (review 2026-12-06 round 4 #3)", () => {
  it("is read from the drive like any other file", async () => {
    const { dm } = setup();
    fakeCircuitPython(dm, { hashlib: true });
    const root = withDrive(dm);
    root.children.set("__proto__", new FakeFile("__proto__", utf8("odd name")));
    const r = await dm.handle("fs.read_all", {}, new AbortController().signal);
    expect(Object.keys(r.files)).toContain("__proto__");
    expect(atob(r.files["__proto__"])).toBe("odd name");
    expect(JSON.parse(JSON.stringify(r)).files["__proto__"]).toBe(r.files["__proto__"]); // as sent to the backend
  });
});

/** A virtual board's link; ``close`` waits for ``gate`` when given and may fail. */
function virtualLink(name: string, log: string[], close?: Promise<void>) {
  return {
    info: {},
    port: null,
    emulated: { runtime: "micropython", firmware: name },
    onData: () => {},
    onLost: () => {},
    write: async (b: Uint8Array) => void log.push(`${name} ${JSON.stringify(fromUtf8(b))}`),
    close: async () => {
      log.push(`${name} closing`);
      await close;
    },
  };
}
const vinfo = (id: string) => ({ id, name: id, uid: `${id}${id}`, runtime: "micropython", version: "1.29.0", mpy: 6 });
const deviceMessages = (sent: any[]) => sent.filter((m) => m.type === "device.attached" || m.type === "device.detached").map((m) => m.virtual?.id ?? m.type);

describe("a save that waits for the flash checkpoint restarts only its own board (review 2026-12-07 round 3 #1)", () => {
  it("another board connects as the last step ends: the board written is the one saved", async () => {
    const { dm } = setup();
    fakeCircuitPython(dm, { hashlib: false });
    const a = dm.conns.repl as any;
    const saved: string[] = [];
    a.checkpoint = async () => void saved.push("A");
    const write = a.write;
    const log: string[] = [];
    const b = { ...virtualLink("B", log), checkpoint: async () => void saved.push("B") };
    let switched: Promise<unknown> | null = null;
    a.write = async (data: Uint8Array) => {
      await write(data);
      // leaving the raw REPL: the files are written
      if (fromUtf8(data).includes("\x02") && !switched) switched = dm.connectEmulator(b as any, vinfo("B"));
    };
    const res = await dm.handle("fs.apply", { files: { "code.py": toBase64(utf8("new\n")) }, delete: [] }, new AbortController().signal);
    await switched;
    expect(saved).toEqual(["A"]);
    expect(res.restarted).toBe(false);
    expect(log.filter((l) => l.startsWith('B "'))).toEqual([]);
  });

  for (const meanwhile of ["another board connects", "the save is cancelled", "nothing"] as const) {
    it(`${meanwhile}`, async () => {
      const { dm } = setup();
      const { state } = fakeCircuitPython(dm, { hashlib: false });
      const a = dm.conns.repl as any;
      let saved!: () => void;
      let saving!: () => void;
      const entered = new Promise<void>((r) => (saving = r));
      a.checkpoint = () => (saving(), new Promise<void>((r) => (saved = r)));
      const ctl = new AbortController();
      const done = dm.handle("fs.apply", { files: { "code.py": toBase64(utf8("new\n")) }, delete: [] }, ctl.signal);
      await entered;
      const sentBefore = state.sent.length;
      const log: string[] = [];
      if (meanwhile === "another board connects") await dm.connectEmulator(virtualLink("B", log) as any, vinfo("B"));
      if (meanwhile === "the save is cancelled") ctl.abort();
      saved();
      const res = await done;
      const restarted = meanwhile === "nothing";
      expect(res.restarted).toBe(restarted);
      expect(state.sent.slice(sentBefore).includes("\x04")).toBe(restarted);
      expect(log.filter((l) => l.startsWith("B \""))).toEqual([]); // nothing typed into board B
    });
  }
});

describe("a board that connects while the last one closes (review 2026-12-07 round 3 #2)", () => {
  it("is not detached by it, nor given its error", async () => {
    const { dm, sent } = setup();
    const log: string[] = [];
    let fail!: (e: Error) => void;
    const slow = new Promise<void>((_, reject) => (fail = reject));
    await dm.connectEmulator(virtualLink("A", log, slow) as any, vinfo("A"));
    const closing = dm.disconnect();
    await dm.connectEmulator(virtualLink("B", log) as any, vinfo("B"));
    fail(new Error("flash_not_saved: A's last image"));
    await closing;
    expect(deviceMessages(sent)).toEqual(["A", "device.detached", "B"]);
    expect(dm.virtual?.id).toBe("B");
    expect(dm.error).toBeNull();
  });

  it("a close that fails with no other board since is shown", async () => {
    const { dm, sent } = setup();
    await dm.connectEmulator(virtualLink("A", [], Promise.reject(new Error("flash_not_saved: x"))) as any, vinfo("A"));
    await dm.disconnect();
    expect(dm.error).toBe("flash_not_saved: x");
    expect(deviceMessages(sent)).toEqual(["A", "device.detached"]);
  });
});

describe("a serial port that opens slowly while a virtual board connects (review 2026-12-07 round 3 #2)", () => {
  for (const order of ["the port opens first", "the virtual board starts first"] as const) {
    it(`${order}: the virtual board stays and the port is closed`, async () => {
      const { dm, sent } = setup();
      let opened!: () => void;
      let portClosed = false;
      const port = {
        getInfo: () => ({ usbVendorId: 0x2e8a, usbProductId: 5 }),
        open: () => new Promise<void>((r) => (opened = r)),
        setSignals: async () => {},
        close: async () => void (portClosed = true),
        readable: new ReadableStream<Uint8Array>({ start() {} }),
        writable: new WritableStream<Uint8Array>(),
      };
      (globalThis as any).navigator ??= {};
      const nav = globalThis.navigator as any;
      const serial = nav.serial;
      nav.serial = { getPorts: async () => [port] };
      dm.caps = { ...dm.caps, serial: true };
      const log: string[] = [];
      const b = virtualLink("B", log);
      try {
        let virtual: Promise<unknown> | null = null;
        if (order === "the virtual board starts first") virtual = dm.connectEmulator(b as any, vinfo("B"));
        const auto = dm.autoConnect();
        await new Promise((r) => setTimeout(r, 0));
        if (order === "the port opens first") virtual = dm.connectEmulator(b as any, vinfo("B"));
        await virtual;
        opened();
        await auto;
      } finally {
        nav.serial = serial;
      }
      expect(dm.conns.repl).toBe(b);
      expect(portClosed).toBe(true);
      expect(log).not.toContain("B closing");
      expect(deviceMessages(sent)).toEqual(["B"]);
      await dm.disconnect();
    });
  }
});
