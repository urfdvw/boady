/**
 * The APK's page-side shims against a fake native side: Web Serial (`navigator.serial`) as
 * PortConn and DeviceManager use it, and the CIRCUITPY drive (SAF) as msc.ts uses it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { fromBase64, fromUtf8, toBase64, utf8 } from "../hw/bytes";
import * as msc from "../hw/msc";
import { PortConn } from "../hw/serial";
import { NativeBridge, nativeError, setAndroidBridgeForTest, type NativeChannel } from "./bridge";
import { rehydrateSaf, SafDirectoryHandle, showSafDirectoryPicker } from "./safShim";
import { AndroidSerial } from "./serialShim";

const tick = () => new Promise((r) => setTimeout(r, 0));

/** A stand-in for src/android: serial ports and one SAF tree kept in memory. */
class FakeNative implements NativeChannel {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  calls: { op: string; args: any }[] = [];
  ports = [
    { port: "/dev/bus/usb/001/002#0", usbVendorId: 0x239a, usbProductId: 0x80f4, name: "QT Py · 1" },
    { port: "/dev/bus/usb/001/002#1", usbVendorId: 0x239a, usbProductId: 0x80f4, name: "QT Py · 2" },
  ];
  open = new Set<string>();
  written: Record<string, string> = {};
  signals: any[] = [];
  files = new Map<string, Uint8Array | "dir">([["boot_out.txt", utf8("UID:ABC\n")], ["lib", "dir"], ["lib/a.py", utf8("A")]]);
  granted = true;

  emit(event: string, fields: object) {
    this.onmessage?.({ data: JSON.stringify({ event, ...fields }) });
  }

  postMessage(raw: string) {
    const m = JSON.parse(raw);
    if (!m.id) return;
    this.calls.push({ op: m.op, args: m.args });
    let result: any = null;
    let error: string | null = null;
    const a = m.args;
    const kids = (dir: string) => [...this.files.entries()].filter(([p]) => p.includes("/") ? p.slice(0, p.lastIndexOf("/")) === dir : dir === "");
    switch (m.op) {
      case "serial.getPorts":
        result = this.ports;
        break;
      case "serial.requestPort":
        result = this.ports.find((p) => !a.filters.length || a.filters.some((f: any) => f.usbVendorId === p.usbVendorId)) ?? null;
        if (!result) error = "NotFoundError: no port";
        break;
      case "serial.open":
        this.open.add(a.port);
        break;
      case "serial.setSignals":
        this.signals.push(a);
        break;
      case "serial.write":
        this.written[a.port] = (this.written[a.port] ?? "") + fromUtf8(fromBase64(a.b64));
        break;
      case "serial.close":
        this.open.delete(a.port);
        break;
      case "saf.pick":
        result = { uri: "content://tree/CIRCUITPY", name: "CIRCUITPY" };
        break;
      case "saf.has":
        result = this.granted;
        break;
      case "saf.kind": {
        const f = this.files.get(a.path);
        result = f === undefined ? null : f === "dir" ? "directory" : "file";
        break;
      }
      case "saf.list":
        result = kids(a.path).map(([p, f]) => ({ name: p.split("/").pop(), kind: f === "dir" ? "directory" : "file" }));
        break;
      case "saf.read": {
        const f = this.files.get(a.path);
        if (f instanceof Uint8Array) result = toBase64(f);
        else error = `NotFoundError: ${a.path}`;
        break;
      }
      case "saf.write": {
        const parts = a.path.split("/");
        for (let i = 1; i < parts.length; i++) this.files.set(parts.slice(0, i).join("/"), "dir");
        this.files.set(a.path, fromBase64(a.b64));
        break;
      }
      case "saf.mkdir":
        this.files.set(a.path, "dir");
        break;
      case "saf.remove": // like src/android SafTree.remove: never a folder with something in it
        if (!this.files.has(a.path)) error = `NotFoundError: ${a.path}`;
        else if ([...this.files.keys()].some((p) => p.startsWith(a.path + "/"))) error = `InvalidModificationError: ${a.path} is a folder that is not empty`;
        else this.files.delete(a.path);
        break;
      default:
        error = `unknown op ${m.op}`;
    }
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(error ? { id: m.id, ok: false, error } : { id: m.id, ok: true, result }) }));
  }
}

afterEach(() => setAndroidBridgeForTest(undefined));

describe("bridge", () => {
  it("names native errors like DOMExceptions", () => {
    const e = nativeError("NotFoundError: lib/x.py");
    expect(e.name).toBe("NotFoundError");
    expect(e.message).toBe("lib/x.py");
    expect(nativeError("boom").name).toBe("Error");
  });

  it("registers the page for events, matches answers to requests, rejects failures", async () => {
    const n = new FakeNative();
    const sent: string[] = [];
    const orig = n.postMessage.bind(n);
    n.postMessage = (raw) => {
      sent.push(raw);
      orig(raw);
    };
    const b = new NativeBridge(n);
    expect(JSON.parse(sent[0])).toEqual({ op: "hello" });
    const [ports, bad] = await Promise.allSettled([b.call("serial.getPorts"), b.call("nope")]);
    expect((ports as PromiseFulfilledResult<any>).value).toHaveLength(2);
    expect((bad as PromiseRejectedResult).reason.message).toBe("unknown op nope");
  });
});

describe("navigator.serial shim", () => {
  it("opens a port, sets the safe signals, reads and writes through PortConn", async () => {
    const n = new FakeNative();
    const serial = new AndroidSerial(new NativeBridge(n));
    const [repl] = await serial.getPorts();
    expect(repl.getInfo()).toEqual({ usbVendorId: 0x239a, usbProductId: 0x80f4 });
    expect((await serial.getPorts())[0]).toBe(repl); // the same object every time

    const conn = new PortConn(repl as unknown as SerialPort);
    let got = "";
    conn.onData = (b) => (got += fromUtf8(b));
    await conn.open();
    expect(n.calls.find((c) => c.op === "serial.open")!.args).toEqual({ port: repl.id, baudRate: 115200 });
    expect(n.signals).toEqual([{ port: repl.id, dataTerminalReady: true, requestToSend: true }]);

    n.emit("serial.data", { port: repl.id, b64: toBase64(utf8(">>> ")) });
    n.emit("serial.data", { port: "/dev/bus/usb/001/002#1", b64: toBase64(utf8("other port")) });
    await tick();
    expect(got).toBe(">>> ");

    await conn.write(utf8("print(1)\r"));
    expect(n.written[repl.id]).toBe("print(1)\r");

    await conn.close();
    expect(n.open.size).toBe(0);
  });

  it("keeps data and a loss that arrive while the port is opening (review: P2, serial shim)", async () => {
    // the native side starts its reader before it answers serial.open
    const n = new FakeNative();
    const orig = n.postMessage.bind(n);
    let early: { event: string; fields: object }[] = [];
    n.postMessage = (raw) => {
      const m = JSON.parse(raw);
      if (m.op === "serial.open") for (const e of early) n.emit(e.event, e.fields);
      orig(raw);
    };
    const serial = new AndroidSerial(new NativeBridge(n));
    const [repl] = await serial.getPorts();

    early = [{ event: "serial.data", fields: { port: repl.id, b64: toBase64(utf8("banner\r\n")) } }];
    const conn = new PortConn(repl as unknown as SerialPort);
    let got = "";
    conn.onData = (b) => (got += fromUtf8(b));
    await conn.open();
    await tick();
    expect(got).toBe("banner\r\n");
    await conn.close();

    early = [{ event: "serial.lost", fields: { port: repl.id, error: "unplugged" } }];
    const conn2 = new PortConn(repl as unknown as SerialPort);
    let lost = false;
    conn2.onLost = () => (lost = true);
    await conn2.open();
    await tick();
    await tick();
    expect(lost).toBe(true);
    expect(conn2.closed).toBe(true);
  });

  it("a lost port ends the read loop like an unplugged Web Serial port", async () => {
    const n = new FakeNative();
    const serial = new AndroidSerial(new NativeBridge(n));
    const [repl] = await serial.getPorts();
    const conn = new PortConn(repl as unknown as SerialPort);
    let lost = false;
    conn.onLost = () => (lost = true);
    await conn.open();
    n.emit("serial.lost", { port: repl.id, error: "io error" });
    await tick();
    await tick();
    expect(lost).toBe(true);
  });

  it("unplugging fires disconnect with the port as the event's target, and connect on plug-in", async () => {
    const n = new FakeNative();
    const serial = new AndroidSerial(new NativeBridge(n));
    const ports = await serial.getPorts();
    const targets: unknown[] = [];
    let connects = 0;
    serial.addEventListener("disconnect", (e) => targets.push(e.target));
    serial.addEventListener("connect", () => connects++);
    n.emit("serial.disconnect", { device: "/dev/bus/usb/001/002" });
    expect(targets).toEqual(ports);
    n.emit("serial.connect", {});
    expect(connects).toBe(1);
    // plugged in again: new port objects (the device name changes)
    n.ports = n.ports.map((p) => ({ ...p, port: p.port.replace("002#", "003#") }));
    const again = await serial.getPorts();
    expect(again[0]).not.toBe(ports[0]);
  });

  it("requestPort passes the filters (the data port of the same board)", async () => {
    const n = new FakeNative();
    const serial = new AndroidSerial(new NativeBridge(n));
    const p = await serial.requestPort({ filters: [{ usbVendorId: 0x239a, usbProductId: 0x80f4 }] });
    expect(p.id).toBe("/dev/bus/usb/001/002#0");
    expect(n.calls.at(-1)!.args.filters).toEqual([{ usbVendorId: 0x239a, usbProductId: 0x80f4 }]);
    await expect(serial.requestPort({ filters: [{ usbVendorId: 1 }] })).rejects.toMatchObject({ name: "NotFoundError" });
  });
});

describe("CIRCUITPY drive through SAF (msc.ts on the shim)", () => {
  function setup() {
    const n = new FakeNative();
    setAndroidBridgeForTest(new NativeBridge(n));
    return n;
  }

  it("picks the drive, checks the grant, walks, reads, writes and deletes", async () => {
    const n = setup();
    const drive = (await showSafDirectoryPicker()) as unknown as FileSystemDirectoryHandle;
    expect(await msc.hasPermission(drive)).toBe(true);
    expect(await msc.readText(drive, "boot_out.txt")).toBe("UID:ABC\n");
    expect(await msc.readText(drive, "missing.txt")).toBeNull();

    const files = await msc.walk(drive);
    expect([...files.keys()].sort()).toEqual(["boot_out.txt", "lib/a.py"]);
    expect(fromUtf8(await msc.readBytes(files.get("lib/a.py")!))).toBe("A");

    await msc.writeFile(drive, "lib/sub/b.py", utf8("B"));
    expect(fromUtf8(n.files.get("lib/sub/b.py") as Uint8Array)).toBe("B");

    await msc.removeFile(drive, "lib/sub/b.py");
    expect(n.files.has("lib/sub/b.py")).toBe(false);
    expect(n.files.has("lib/sub")).toBe(false); // emptied directory pruned
    await msc.removeFile(drive, "lib/never.py"); // already gone: not an error

    // the mirror knew "data" as a file; on the drive it became a folder with a new file: kept
    n.files.set("data", "dir");
    n.files.set("data/new.txt", utf8("keep"));
    await expect(msc.removeFile(drive, "data")).rejects.toMatchObject({ name: "InvalidModificationError" });
    expect(n.files.has("data/new.txt")).toBe(true);

    n.granted = false;
    expect(await msc.hasPermission(drive, true)).toBe(false); // SAF cannot re-ask: pick again
  });

  it("the stored drive (plain data in IndexedDB) comes back as a working handle", async () => {
    setup();
    const drive = await showSafDirectoryPicker();
    const stored = structuredClone(drive); // what IndexedDB keeps: no methods
    expect(typeof (stored as any).entries).toBe("undefined");
    const back = rehydrateSaf(stored) as SafDirectoryHandle;
    expect(back).toBeInstanceOf(SafDirectoryHandle);
    expect(await msc.readText(back as unknown as FileSystemDirectoryHandle, "boot_out.txt")).toBe("UID:ABC\n");
    const browserHandle = { kind: "directory", name: "x" };
    expect(rehydrateSaf(browserHandle)).toBe(browserHandle); // desktop handles pass through
  });
});

describe("connecting through DeviceManager, in the order it really uses (review 2026-12-05, P2)", () => {
  async function connectWith(early: { event: string; fields: object }[]) {
    const n = new FakeNative();
    n.ports = n.ports.slice(0, 1); // one port: no role probe
    const orig = n.postMessage.bind(n);
    n.postMessage = (raw) => {
      const m = JSON.parse(raw);
      if (m.op === "serial.open") for (const e of early) n.emit(e.event, { port: n.ports[0].port, ...e.fields });
      orig(raw);
    };
    const serial = new AndroidSerial(new NativeBridge(n));
    const prev = Object.getOwnPropertyDescriptor(navigator, "serial");
    Object.defineProperty(navigator, "serial", { value: serial, configurable: true });
    try {
      const { DeviceManager } = await import("../hw/device");
      const dm = new DeviceManager();
      const sent: any[] = [];
      dm.bind({ send: (m) => sent.push(m), state: () => null });
      await dm.autoConnect();
      await new Promise((r) => setTimeout(r, 60)); // serial data goes to the backend in 30 ms batches
      return { dm, sent };
    } finally {
      if (prev) Object.defineProperty(navigator, "serial", prev);
      else delete (navigator as any).serial;
    }
  }

  it("the first chunk (a banner arriving while the port opens) reaches the backend", async () => {
    const { dm, sent } = await connectWith([{ event: "serial.data", fields: { b64: toBase64(utf8("Adafruit CircuitPython\r\n")) } }]);
    expect(dm.attached).toBe(true);
    const data = sent.filter((m) => m.type === "serial.data").map((m) => fromUtf8(fromBase64(m.b64))).join("");
    expect(data).toBe("Adafruit CircuitPython\r\n");
  });

  it("a board lost while its port opens is not announced as attached", async () => {
    const { dm, sent } = await connectWith([{ event: "serial.lost", fields: { error: "unplugged" } }]);
    expect(dm.attached).toBe(false);
    expect(sent.some((m) => m.type === "device.attached")).toBe(false);
  });
});

describe("two ports: what arrives while they open and while their roles are probed is kept (review 2026-12-05 #2, P2)", () => {
  it("each port's data reaches the backend in order, under the role found", async () => {
    const n = new FakeNative(); // two ports; the second is the REPL
    const [first, second] = n.ports.map((p) => p.port);
    const orig = n.postMessage.bind(n);
    n.postMessage = (raw) => {
      const m = JSON.parse(raw);
      orig(raw);
      const say = (port: string, text: string) => n.emit("serial.data", { port, b64: toBase64(utf8(text)) });
      if (m.op === "serial.open") say(m.args.port, m.args.port === second ? "Adafruit CircuitPython 9.2.1\r\n" : "data:1\n");
      if (m.op === "serial.write" && m.args.port === second) say(second, "\r\n>>> ");
    };
    const serial = new AndroidSerial(new NativeBridge(n));
    const prev = Object.getOwnPropertyDescriptor(navigator, "serial");
    Object.defineProperty(navigator, "serial", { value: serial, configurable: true });
    try {
      const { DeviceManager } = await import("../hw/device");
      const dm = new DeviceManager();
      const sent: any[] = [];
      dm.bind({ send: (m) => sent.push(m), state: () => null });
      await dm.autoConnect();
      n.emit("serial.data", { port: first, b64: toBase64(utf8("data:2\n")) }); // after the probe
      await new Promise((r) => setTimeout(r, 60)); // serial data goes to the backend in 30 ms batches
      expect((dm.conns.repl as PortConn).port).toBe(await serial.getPorts().then((p) => p[1]));
      const out = (port: string) => sent.filter((m) => m.type === "serial.data" && m.port === port).map((m) => fromUtf8(fromBase64(m.b64))).join("");
      expect(out("repl")).toBe("Adafruit CircuitPython 9.2.1\r\n\r\n>>> \r\n>>> ");
      expect(out("data")).toBe("data:1\ndata:2\n");
      expect(sent.findIndex((m) => m.type === "device.attached")).toBeLessThan(sent.findIndex((m) => m.type === "serial.data"));
    } finally {
      if (prev) Object.defineProperty(navigator, "serial", prev);
      else delete (navigator as any).serial;
    }
  });
});
