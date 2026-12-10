/**
 * The CIRCUITPY drive in the APK: `showDirectoryPicker` and the directory / file handles that
 * src/hw/msc.ts uses, backed by the Storage Access Framework in the native shell (spec
 * 「设备连接 / MSC」). Handles hold only strings (tree URI, path, name), so the picked drive
 * can be stored in IndexedDB like a browser handle and rebuilt with `rehydrateSaf`.
 */
import { fromBase64, toBase64 } from "../hw/bytes";
import { androidBridge, type NativeBridge } from "./bridge";

function bridge(): NativeBridge {
  const b = androidBridge();
  if (!b) throw new Error("not in the boady app");
  return b;
}

const join = (path: string, name: string) => (path ? `${path}/${name}` : name);

function named(name: string, message: string): Error {
  return Object.assign(new Error(message), { name });
}

export class SafFileHandle {
  readonly kind = "file";
  readonly saf = true;
  constructor(
    readonly uri: string,
    readonly path: string,
    readonly name: string,
  ) {}

  async getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> }> {
    const bytes = fromBase64(await bridge().call<string>("saf.read", { uri: this.uri, path: this.path }));
    return {
      arrayBuffer: async () => bytes.slice().buffer,
      text: async () => new TextDecoder().decode(bytes),
    };
  }

  async createWritable(): Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void> }> {
    const parts: Uint8Array[] = [];
    return {
      write: async (data) => {
        parts.push(new Uint8Array(data));
      },
      close: async () => {
        const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let at = 0;
        for (const p of parts) {
          all.set(p, at);
          at += p.length;
        }
        await bridge().call("saf.write", { uri: this.uri, path: this.path, b64: toBase64(all) });
      },
    };
  }
}

export class SafDirectoryHandle {
  readonly kind = "directory";
  readonly saf = true;
  constructor(
    readonly uri: string,
    readonly path: string,
    readonly name: string,
  ) {}

  async queryPermission(): Promise<PermissionState> {
    return (await bridge().call<boolean>("saf.has", { uri: this.uri })) ? "granted" : "denied";
  }

  /** SAF cannot ask again for a lost grant: the user picks the drive again. */
  async requestPermission(): Promise<PermissionState> {
    return this.queryPermission();
  }

  async *entries(): AsyncGenerator<[string, SafDirectoryHandle | SafFileHandle]> {
    const list = await bridge().call<{ name: string; kind: string }[]>("saf.list", { uri: this.uri, path: this.path });
    for (const e of list) {
      const p = join(this.path, e.name);
      yield [e.name, e.kind === "directory" ? new SafDirectoryHandle(this.uri, p, e.name) : new SafFileHandle(this.uri, p, e.name)];
    }
  }

  async *keys(): AsyncGenerator<string> {
    for await (const [name] of this.entries()) yield name;
  }

  private async kindOf(name: string): Promise<string | null> {
    return bridge().call<string | null>("saf.kind", { uri: this.uri, path: join(this.path, name) });
  }

  async getFileHandle(name: string, opts?: { create?: boolean }): Promise<SafFileHandle> {
    const k = await this.kindOf(name);
    if (k === "directory") throw named("TypeMismatchError", `${name} is a folder`);
    if (k === null && !opts?.create) throw named("NotFoundError", `${name} not found`);
    return new SafFileHandle(this.uri, join(this.path, name), name); // created by its first write
  }

  async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<SafDirectoryHandle> {
    const k = await this.kindOf(name);
    if (k === "file") throw named("TypeMismatchError", `${name} is a file`);
    if (k === null) {
      if (!opts?.create) throw named("NotFoundError", `${name} not found`);
      await bridge().call("saf.mkdir", { uri: this.uri, path: join(this.path, name) });
    }
    return new SafDirectoryHandle(this.uri, join(this.path, name), name);
  }

  async removeEntry(name: string): Promise<void> {
    await bridge().call("saf.remove", { uri: this.uri, path: join(this.path, name) });
  }
}

/** window.showDirectoryPicker in the APK: the system folder picker (choose the CIRCUITPY drive). */
export async function showSafDirectoryPicker(): Promise<SafDirectoryHandle> {
  const r = await bridge().call<{ uri: string; name: string }>("saf.pick");
  return new SafDirectoryHandle(r.uri, "", r.name);
}

/** A handle read back from IndexedDB (a plain object) as a working SAF handle; others unchanged. */
export function rehydrateSaf<T>(stored: T): T | SafDirectoryHandle {
  const s = stored as any;
  if (s && s.saf === true && s.kind === "directory" && typeof s.uri === "string") return new SafDirectoryHandle(s.uri, s.path ?? "", s.name ?? "");
  return stored;
}
