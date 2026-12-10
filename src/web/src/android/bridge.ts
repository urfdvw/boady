/**
 * The APK's native side (src/android), reached through the WebMessage channel the app
 * injects as `boadyNative` (only for the backend's origin). Requests are
 * `{id, op, args}` → `{id, ok, result | error}`; native events are `{event, ...}`.
 * In desktop Chrome there is no such object and everything here stays unused.
 */

/** What androidx.webkit injects (a WebMessage listener's JS object). */
export interface NativeChannel {
  postMessage(message: string): void;
  onmessage: ((e: { data: unknown }) => void) | null;
}

/** An error from the native side; `name` carries a DOMException-style name ("NotFoundError: …"). */
export function nativeError(message: string): Error {
  const m = /^([A-Z][A-Za-z]+Error): ?(.*)$/s.exec(message);
  const e = new Error(m ? m[2] : message);
  if (m) e.name = m[1];
  return e;
}

export class NativeBridge {
  private next = 1;
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private listeners = new Map<string, Set<(ev: any) => void>>();

  constructor(private ch: NativeChannel) {
    ch.onmessage = (e) => this.receive(String(e.data));
    ch.postMessage(JSON.stringify({ op: "hello" })); // registers this page for native events
  }

  call<T = any>(op: string, args: object = {}): Promise<T> {
    const id = String(this.next++);
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ch.postMessage(JSON.stringify({ id, op, args }));
    });
  }

  on(event: string, fn: (ev: any) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  private receive(raw: string): void {
    let m: any;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof m.event === "string") {
      for (const fn of [...(this.listeners.get(m.event) ?? [])]) fn(m);
      return;
    }
    const p = this.pending.get(String(m.id));
    if (!p) return;
    this.pending.delete(String(m.id));
    if (m.ok) p.resolve(m.result);
    else p.reject(nativeError(String(m.error ?? "native error")));
  }
}

let bridge: NativeBridge | null | undefined;

/** The native bridge in the APK, or null in a browser. */
export function androidBridge(): NativeBridge | null {
  if (bridge === undefined) {
    const ch = typeof window !== "undefined" ? ((window as any).boadyNative as NativeChannel | undefined) : undefined;
    bridge = ch ? new NativeBridge(ch) : null;
  }
  return bridge;
}

export const isAndroidApp = (): boolean => androidBridge() !== null;

/** Tests only. */
export function setAndroidBridgeForTest(b: NativeBridge | null | undefined): void {
  bridge = b;
}
