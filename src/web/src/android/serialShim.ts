/**
 * `navigator.serial` for the APK (spec「运行形态 / APK 模式」): the same shape as Web Serial,
 * backed by usb-serial-for-android in the native shell. Only what boady uses is provided:
 * getPorts / requestPort, connect / disconnect events, and per port getInfo, open,
 * setSignals, readable, writable, close.
 */
import { fromBase64, toBase64 } from "../hw/bytes";
import type { NativeBridge } from "./bridge";

interface NativePortInfo {
  port: string;
  usbVendorId?: number;
  usbProductId?: number;
  name?: string;
}

export class AndroidSerialPort extends EventTarget {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  private ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  private off: (() => void)[] = [];

  constructor(
    private b: NativeBridge,
    readonly id: string,
    private info: NativePortInfo,
  ) {
    super();
  }

  getInfo(): SerialPortInfo {
    return { usbVendorId: this.info.usbVendorId, usbProductId: this.info.usbProductId };
  }

  async open(opts: { baudRate: number }): Promise<void> {
    if (this.readable) throw Object.assign(new Error("The port is already open."), { name: "InvalidStateError" });
    // The stream and the listeners exist before the native open: its reader starts before
    // it answers, and data or a loss arriving meanwhile is queued in the stream, not dropped.
    const readable = new ReadableStream<Uint8Array>({
      start: (c) => {
        this.ctrl = c;
      },
      cancel: () => {
        this.ctrl = null;
      },
    });
    this.off.push(
      this.b.on("serial.data", (ev) => {
        if (ev.port === this.id) this.ctrl?.enqueue(fromBase64(ev.b64));
      }),
      this.b.on("serial.lost", (ev) => {
        if (ev.port === this.id) this.lost(new Error(ev.error || "The device has been lost."));
      }),
    );
    try {
      await this.b.call("serial.open", { port: this.id, baudRate: opts.baudRate });
    } catch (e) {
      this.detach();
      throw e;
    }
    this.readable = readable;
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => this.b.call("serial.write", { port: this.id, b64: toBase64(chunk) }),
    });
  }

  async setSignals(s: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void> {
    await this.b.call("serial.setSignals", { port: this.id, ...s });
  }

  /** The device went away while open: the reader fails, as with Web Serial. */
  lost(e: Error): void {
    const c = this.ctrl;
    this.ctrl = null;
    try {
      c?.error(e);
    } catch {
      /* already closed */
    }
  }

  async close(): Promise<void> {
    this.detach();
    this.readable = null;
    this.writable = null;
    await this.b.call("serial.close", { port: this.id });
  }

  private detach(): void {
    for (const f of this.off.splice(0)) f();
    this.ctrl = null;
  }
}

export class AndroidSerial extends EventTarget {
  /** One object per native port, so identity comparisons work as with Web Serial. */
  private ports = new Map<string, AndroidSerialPort>();

  constructor(private b: NativeBridge) {
    super();
    b.on("serial.connect", () => this.dispatchEvent(new Event("connect")));
    b.on("serial.disconnect", (ev) => {
      const prefix = `${ev.device}#`;
      for (const [id, port] of [...this.ports]) {
        if (!id.startsWith(prefix)) continue;
        this.ports.delete(id); // the device name changes when it is plugged in again
        port.lost(new Error("The device has been lost."));
        const e = new Event("disconnect");
        Object.defineProperty(e, "target", { value: port }); // Web Serial: the event's target is the port
        this.dispatchEvent(e);
      }
    });
  }

  private port(info: NativePortInfo): AndroidSerialPort {
    let p = this.ports.get(info.port);
    if (!p) this.ports.set(info.port, (p = new AndroidSerialPort(this.b, info.port, info)));
    return p;
  }

  async getPorts(): Promise<AndroidSerialPort[]> {
    const list = await this.b.call<NativePortInfo[]>("serial.getPorts");
    return list.map((i) => this.port(i));
  }

  async requestPort(opts?: { filters?: { usbVendorId?: number; usbProductId?: number }[] }): Promise<AndroidSerialPort> {
    return this.port(await this.b.call<NativePortInfo>("serial.requestPort", { filters: opts?.filters ?? [] }));
  }
}
