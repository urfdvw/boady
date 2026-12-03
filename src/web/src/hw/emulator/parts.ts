/**
 * The Emulator tab's virtual parts (D42): the Pico's header, an LED and a
 * button on every exposed GPIO, their per-pin options, and pinch-zoom math.
 * Pure logic, no DOM.
 */

/** A header pin: its number (1–40), label, and GPIO number if it is one. */
export interface HeaderPin {
  n: number;
  label: string;
  gpio: number | null;
}

const pin = (n: number, label: string): HeaderPin => {
  const m = /^GP(\d+)$/.exec(label);
  return { n, label, gpio: m ? Number(m[1]) : null };
};

/** Left edge, top (USB end) to bottom: pins 1–20. */
export const LEFT_PINS: HeaderPin[] = [
  "GP0", "GP1", "GND", "GP2", "GP3", "GP4", "GP5", "GND", "GP6", "GP7",
  "GP8", "GP9", "GND", "GP10", "GP11", "GP12", "GP13", "GND", "GP14", "GP15",
].map((l, i) => pin(i + 1, l));

/** Right edge, top to bottom: pins 40 down to 21. */
export const RIGHT_PINS: HeaderPin[] = [
  "VBUS", "VSYS", "GND", "3V3_EN", "3V3(OUT)", "ADC_VREF", "GP28", "GND", "GP27", "GP26",
  "RUN", "GP22", "GND", "GP21", "GP20", "GP19", "GP18", "GND", "GP17", "GP16",
].map((l, i) => pin(40 - i, l));

/** The on-board LED of the Pico. */
export const ONBOARD_LED = 25;

/** Every GPIO with a header pin, sorted. */
export const HEADER_GPIOS: number[] = [...LEFT_PINS, ...RIGHT_PINS]
  .map((p) => p.gpio)
  .filter((g): g is number => g !== null)
  .sort((a, b) => a - b);

export interface PinParts {
  /** momentary: pressed while held; toggle: a switch, on until pressed again. */
  button: "momentary" | "toggle";
  /** Level the button applies when pressed / on; released / off applies nothing. */
  drive: "high" | "low";
  /** The LED is lit when the level is high (activeHigh) or low (activeLow). */
  led: "activeHigh" | "activeLow";
}

/** A button to GND with the pin's pull-up is the common wiring. */
export const DEFAULT_PARTS: PinParts = { button: "momentary", drive: "low", led: "activeHigh" };

/**
 * A real LED (review 11, Master: "strictly like the hardware"): current flows only when
 * something drives the pin, the chip's output or a pressed button. ``activeHigh`` is
 * pin -> resistor -> LED -> GND, lit when driven high; ``activeLow`` is 3V3 -> resistor ->
 * LED -> pin, lit when driven low. A pull resistor (~50 kOhm) alone does not light it.
 */
export const isLit = (p: PinParts, level: boolean, driven: boolean): boolean => driven && (p.led === "activeHigh" ? level : !level);

/**
 * The Pico's own LED (datasheet 2.1: "GPIO25 OP Connected to user LED"; TP5, between
 * resistor and LED, "will only swing from 0 V to the LED forward voltage"): GPIO25 ->
 * resistor -> LED -> GND. Lit only while GP25 is an output driven high.
 */
export const onboardLit = (s: { levels: number; outputs: number }): boolean =>
  bit(s.outputs, ONBOARD_LED) && bit(s.levels, ONBOARD_LED);

/** What the button applies to the pin: a level, or ``null`` (not driven: the pull decides). */
export const driveOf = (p: PinParts, active: boolean): boolean | null => (active ? p.drive === "high" : null);

export const bit = (mask: number, i: number): boolean => ((mask >>> i) & 1) === 1;

/** Options of all pins of a virtual board; anything unreadable falls back to the defaults. */
export function readParts(raw: unknown): Record<number, PinParts> {
  const out: Record<number, PinParts> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const g = Number(k);
    if (!HEADER_GPIOS.includes(g) || !v || typeof v !== "object") continue;
    const o = v as Partial<PinParts>;
    out[g] = {
      button: o.button === "toggle" ? "toggle" : "momentary",
      drive: o.drive === "high" ? "high" : "low",
      led: o.led === "activeLow" ? "activeLow" : "activeHigh",
    };
  }
  return out;
}

export const partsOf = (all: Record<number, PinParts>, gpio: number): PinParts => all[gpio] ?? DEFAULT_PARTS;

// ---- saved per virtual board (a viewer convenience: localStorage, D52) ----

/** Pin options and the switches that are on. */
export interface SavedParts {
  parts: Record<number, PinParts>;
  on: number[];
}

/** The part of Storage used here (``window.localStorage``, or a fake in tests). */
export interface KeyValue {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem?(k: string): void;
}

const partsKey = (boardId: string) => `boady.emulatorParts.${boardId}`;

export function browserStorage(): KeyValue | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadParts(boardId: string | undefined, kv: KeyValue | null = browserStorage()): SavedParts {
  if (!boardId || !kv) return { parts: {}, on: [] };
  try {
    const raw = JSON.parse(kv.getItem(partsKey(boardId)) || "null");
    const parts = readParts(raw?.parts);
    const on = Array.isArray(raw?.on) ? raw.on.filter((g: unknown) => typeof g === "number" && parts[g]?.button === "toggle") : [];
    return { parts, on };
  } catch {
    return { parts: {}, on: [] };
  }
}

export function storeParts(boardId: string | undefined, s: SavedParts, kv: KeyValue | null = browserStorage()): void {
  if (!boardId || !kv) return;
  try {
    kv.setItem(partsKey(boardId), JSON.stringify(s));
  } catch {
    /* storage unavailable: options last until reload */
  }
}

export function removeParts(boardId: string, kv: KeyValue | null = browserStorage()): void {
  try {
    kv?.removeItem?.(partsKey(boardId));
  } catch {
    /* ignore */
  }
}

/** What the switches saved as on apply, as [gpio, level] (review 8: the emulator applies them at start). */
export function savedDrives(s: SavedParts): [number, boolean][] {
  return s.on.map((g) => [g, driveOf(partsOf(s.parts, g), true) as boolean]);
}

// ---- zoom ----

export interface View {
  scale: number;
  x: number;
  y: number;
}

export const MIN_SCALE = 0.5;
export const MAX_SCALE = 4;
const clamp = (s: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

export interface Point {
  x: number;
  y: number;
}

/**
 * Two-finger pinch: the content point under the fingers' first midpoint stays
 * under their current midpoint, scaled by the change of finger distance.
 */
export function pinch(start: View, a0: Point, b0: Point, a: Point, b: Point): View {
  const d0 = Math.hypot(b0.x - a0.x, b0.y - a0.y) || 1;
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  const scale = clamp(start.scale * (d / d0));
  const m0 = { x: (a0.x + b0.x) / 2, y: (a0.y + b0.y) / 2 };
  const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  // content point under m0: (m0 - start.xy) / start.scale
  const cx = (m0.x - start.x) / start.scale;
  const cy = (m0.y - start.y) / start.scale;
  return { scale, x: m.x - cx * scale, y: m.y - cy * scale };
}

/** Zoom by ``factor`` around a point (buttons: the center; Ctrl+wheel: the pointer). */
export function zoomAt(v: View, factor: number, at: Point): View {
  const scale = clamp(v.scale * factor);
  const cx = (at.x - v.x) / v.scale;
  const cy = (at.y - v.y) / v.scale;
  return { scale, x: at.x - cx * scale, y: at.y - cy * scale };
}

/**
 * Push buttons held right now. Every press is matched by a release, also when the
 * tab goes away or the window loses focus while a button is held (review 8): a
 * pin must never stay driven by a button nobody holds.
 */
export class HeldButtons {
  private held = new Set<number>();
  constructor(private setPin: (gpio: number, value: boolean | null) => void) {}
  has(g: number): boolean {
    return this.held.has(g);
  }
  press(g: number, level: boolean): void {
    this.held.add(g);
    this.setPin(g, level);
  }
  /** True if it was held. */
  release(g: number): boolean {
    if (!this.held.delete(g)) return false;
    this.setPin(g, null);
    return true;
  }
  releaseAll(): boolean {
    const any = this.held.size > 0;
    for (const g of [...this.held]) this.release(g);
    return any;
  }
}
