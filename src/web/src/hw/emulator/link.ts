/**
 * Makes an emulated Pico look like a serial port to DeviceManager (SerialLink).
 * The Pico runs either in this thread (tests) or in a Web Worker (browser).
 */
import type { SerialLink } from "../serial";
import { PicoMachine, type PinState } from "./pico";

/** Where the emulated Pico runs. */
export interface PicoHost {
  onData: (b: Uint8Array) => void;
  /** The emulator died while running (e.g. the Worker crashed). */
  onLost?: () => void;
  /** The firmware wrote flash (debounced): the image should be saved. */
  onFlashChanged?: () => void;
  /** GPIO levels changed. */
  onPins?: (p: PinState) => void;
  /** The last levels reported, if any (sent before the link listened: the first image is saved
   *  in between, and a level that does not change is not sent again). */
  readonly lastPins?: PinState | null;
  write(b: Uint8Array): void;
  /** Drive a GPIO from outside: high, low or released (``null``). */
  setPin(pin: number, value: boolean | null): void;
  /** Resolves once the firmware's USB serial port is up. */
  ready(): Promise<void>;
  /** Copy of the 2 MB flash (firmware + filesystem). */
  flash(): Promise<Uint8Array>;
  stop(): void;
}

export class InProcessHost implements PicoHost {
  onData: (b: Uint8Array) => void = () => {};
  onFlashChanged: () => void = () => {};
  onPins: (p: PinState) => void = () => {};
  constructor(readonly pico: PicoMachine) {
    pico.onData = (b) => this.onData(b);
    pico.onFlashChanged = () => this.onFlashChanged();
    pico.onPins = (p) => this.onPins(p);
  }
  write(b: Uint8Array) {
    this.pico.write(b);
  }
  setPin(pin: number, value: boolean | null) {
    this.pico.setPin(pin, value);
  }
  async ready() {
    if (!this.pico.connected) await new Promise<void>((r) => (this.pico.onConnected = r));
  }
  async flash() {
    return this.pico.flash();
  }
  stop() {
    this.pico.stop();
  }
}

/** The emulated board's GPIOs, for the Emulator tab (D42). */
export interface EmulatorPins {
  readonly pins: PinState;
  subscribe(fn: () => void): () => void;
  setPin(pin: number, value: boolean | null): void;
}

export class EmulatorLink implements SerialLink, EmulatorPins {
  readonly info = {};
  readonly port = null;
  onData: (b: Uint8Array) => void = () => {};
  onLost: () => void = () => {};
  onSaveError: (error: string | null) => void = () => {};
  pins: PinState = { levels: 0, outputs: 0 };
  private closed = false;
  private pinListeners = new Set<() => void>();

  constructor(
    private host: PicoHost,
    readonly emulated: { runtime: string; firmware: string; board?: string },
    /** Called with the flash image on checkpoint() and close(), for persistence. */
    private save: (flash: Uint8Array) => Promise<void> = async () => {},
  ) {
    host.onData = (b) => this.onData(b);
    if (host.lastPins) this.pins = host.lastPins;
    host.onPins = (p) => {
      this.pins = p;
      for (const l of this.pinListeners) l();
    };
    // save whatever the firmware writes while running (REPL, programs), not only after syncs
    host.onFlashChanged = () => void this.checkpoint();
    host.onLost = () => {
      if (this.closed) return;
      this.closed = true;
      this.onLost();
    };
  }

  subscribe(fn: () => void): () => void {
    this.pinListeners.add(fn);
    return () => this.pinListeners.delete(fn);
  }

  setPin(pin: number, value: boolean | null): void {
    if (!this.closed) this.host.setPin(pin, value);
  }

  async write(b: Uint8Array): Promise<void> {
    if (this.closed) throw new Error("emulator stopped");
    this.host.write(b);
  }

  /** Persist the current flash (e.g. after a sync). */
  async checkpoint(): Promise<void> {
    if (this.closed) return;
    let flash: Uint8Array;
    try {
      flash = await this.host.flash();
    } catch (e: any) {
      if (this.closed) return; // the emulator went away: onLost (or close) reports it
      // no image in time from a running emulator: nothing was saved, and the user is told
      // (review 2026-12-06 round 4 #5)
      const msg = String(e?.message || e);
      this.onSaveError(msg.startsWith("flash_not_saved") ? msg : `flash_not_saved: ${msg}`);
      return;
    }
    try {
      await this.save(flash);
      this.onSaveError(null);
    } catch (e: any) {
      // a failed checkpoint must not fail the sync that triggered it, but the user is told
      this.onSaveError(String(e?.message || e));
    }
  }

  /** Saves the flash and always stops the emulator. When the last image could not be read
   *  or stored, the changes since the last stored one are lost: that is thrown, for the user
   *  (review 2026-12-05 #3, P2). An emulator that already died was reported by onLost. */
  async close(): Promise<void> {
    const wasOpen = !this.closed;
    this.closed = true;
    try {
      if (wasOpen) await this.save(await this.host.flash());
    } catch (e: any) {
      const msg = String(e?.message || e);
      throw new Error(msg.startsWith("flash_not_saved") ? msg : `flash_not_saved: ${msg}`);
    } finally {
      this.host.stop();
    }
  }
}
