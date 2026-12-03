// @vitest-environment happy-dom
/**
 * The app's screens (D51): login first, then the connect screen, then a project;
 * a board lost mid-work covers the tabs (which stay mounted) with the connect screen.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Backend } from "./backend";
import type { DeviceManager } from "./hw/device";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function fakeBackend(state: any) {
  const listeners = new Set<() => void>();
  let version = 0;
  const b: any = {
    status: "connected",
    state,
    items: [],
    partial: "",
    running: false,
    pending: new Map(),
    selectRequired: null,
    turnEndedUnseen: false,
    calls: [] as [string, any][],
    subscribe: (fn: () => void) => (listeners.add(fn), () => listeners.delete(fn)),
    getVersion: () => version,
    bump: () => {
      version++;
      for (const l of listeners) l();
    },
    action: async (name: string, p: any) => {
      b.calls.push([name, p]);
      if (name === "file.read") return { path: p.path, text: "x", binary: false };
      if (name === "lib.list") return { libraries: [] };
      return {};
    },
    setChatVisible: () => {},
    takeUnsent: () => null,
    onFilesChanged: () => () => {},
    dismissSelect: () => {},
  };
  return b as Backend & { bump(): void; calls: [string, any][] };
}

type FakeDm = DeviceManager & { tick(): void; init: any; setFs: any; disconnect: any };

function fakeDm(over: Record<string, unknown> = {}): FakeDm {
  const listeners = new Set<() => void>();
  let version = 0;
  const dm: any = {
    caps: { serial: true, msc: false },
    attached: false,
    emulated: undefined,
    fsMode: null,
    conns: {},
    history: { repl: { subscribe: () => () => {}, chunks: [] }, data: { subscribe: () => () => {}, chunks: [] } },
    plot: { points: [], clear() {} },
    init: vi.fn(async () => {}),
    subscribe: (fn: () => void) => (listeners.add(fn), () => listeners.delete(fn)),
    getVersion: () => version,
    tick: () => {
      version++;
      for (const l of listeners) l();
    },
    requestBoard: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    ...over,
  };
  return dm as FakeDm;
}

const baseState = (over: any = {}) => ({
  version: "t",
  prefs: { language: "en" },
  projects: [],
  project: null,
  device: { attached: false, usb: {}, ports: [], uid: null, runtime: null, mpy_version: null, version: null, channel: null, virtual: null, fs: null, identifying: false, error: null, last_sync: null },
  serial: { lock: { repl: null, data: null } },
  agent: { running: false },
  auth: { claude: { logged_in: true }, github: null },
  tree: [],
  git: { status: [], log: [], remotes: [] },
  board: { status: [], mirror_time: null, complete: false, stale: true },
  ...over,
});

const project = { id: "p1", name: "blinky", type: "micropython", board_uid: "U1", permission_level: "write_protect", initial_sync_pending: false, last_opened: null, created_at: 0, dir: "/p" };
const board = { attached: true, uid: "U1", runtime: "micropython", version: "1.29.0", identifying: false, error: null, virtual: null, fs: null };

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanup.splice(0)) c();
});

function render(backend: Backend, dm: DeviceManager) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<App backend={backend} hw={dm} />));
  cleanup.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

describe("App screens (D51)", () => {
  it("asks for the Claude login before anything else; boards start only after it", () => {
    const b = fakeBackend(baseState({ auth: { claude: { logged_in: false }, github: null } }));
    const dm = fakeDm();
    const host = render(b, dm);
    expect(host.textContent).toContain("Sign in to Claude");
    expect(host.textContent).not.toContain("Connect a board");
    expect(dm.init).not.toHaveBeenCalled();
  });

  it("the login page can check again for a login made outside boady (code review #7)", async () => {
    const b = fakeBackend(baseState({ auth: { claude: { logged_in: false }, github: null } }));
    const host = render(b, fakeDm());
    await act(async () => ([...host.querySelectorAll("button")].find((x) => x.textContent === "Check again") as HTMLElement).click());
    expect(b.calls.map((c) => c[0])).toContain("login.status");
  });

  it("shows the connect screen when logged in without a board, and starts the hardware", () => {
    const dm = fakeDm();
    const host = render(fakeBackend(baseState()), dm);
    expect(host.textContent).toContain("Connect a board");
    expect(host.textContent).toContain("Real board");
    expect(host.textContent).toContain("Virtual board");
    expect(dm.init).toHaveBeenCalled();
  });

  it("waits for identification of a real board", () => {
    const b = fakeBackend(baseState({ device: { ...baseState().device, attached: true, identifying: true } }));
    const host = render(b, fakeDm({ attached: true }));
    expect(host.textContent).toContain("Identifying the board");
  });

  it("goes to the projects page once the board is ready and no project is open", () => {
    const b = fakeBackend(baseState({ device: { ...baseState().device, ...board } }));
    const host = render(b, fakeDm({ attached: true }));
    expect(host.textContent).toContain("Your projects");
    expect(host.textContent).toContain("Type: MicroPython (from the connected board)");
  });

  it("covers the tabs with the connect screen when the board goes away; they stay mounted", () => {
    const b = fakeBackend(baseState({ project, device: { ...baseState().device, ...board } }));
    const dm = fakeDm({ attached: true } );
    const host = render(b, dm);
    expect(host.querySelector(".connect-overlay")).toBeNull();
    const shell = host.querySelector(".shell");
    expect(shell).not.toBeNull();
    (dm as any).attached = false;
    b.state = baseState({ project });
    act(() => {
      dm.tick();
      b.bump();
    });
    expect(host.querySelector(".connect-overlay")?.textContent).toContain("The board was disconnected");
    expect(host.querySelector(".shell")).toBe(shell); // not unmounted
  });

  it("a page opened while the backend has a project open asks to connect (not 'disconnected')", () => {
    const host = render(fakeBackend(baseState({ project })), fakeDm());
    const overlay = host.querySelector(".connect-overlay")?.textContent ?? "";
    expect(overlay).toContain("Connect a board");
    expect(overlay).toContain('Project "blinky" is open');
  });

  it("asks the first-sync question once a new project is open", async () => {
    const b = fakeBackend(baseState({ project: { ...project, initial_sync_pending: true }, device: { ...baseState().device, ...board }, board: { status: [{ path: "main.py", status: "modified" }], mirror_time: 1, complete: true, stale: false } }));
    const host = render(b, fakeDm({ attached: true }));
    expect(host.textContent).toContain("First sync");
    await act(async () => ([...host.querySelectorAll("button")].find((x) => x.textContent?.startsWith("Board → local")) as HTMLElement).click());
    expect(b.calls).toContainEqual(["project.initial_sync", { direction: "to_local" }]);
  });
});

describe("CircuitPython filesystem check (D51)", () => {
  const cpBoard = (over: any = {}) => fakeBackend(baseState({ device: { ...baseState().device, ...board, runtime: "circuitpython", ...over } }));
  const flush = () => act(async () => new Promise((r) => setTimeout(r, 0)));

  it("writable over serial: done", async () => {
    const dm = fakeDm({ attached: true, checkFs: vi.fn(async () => ({ readonly: false, canSwitch: true })), setFs: vi.fn() } );
    render(cpBoard(), dm);
    await flush();
    expect(dm.setFs).toHaveBeenCalledWith("serial");
  });

  it("a real board in drive mode: asks for the drive; skipping falls back to the runtime switch", async () => {
    const dm = fakeDm({ attached: true, caps: { serial: true, msc: true }, checkFs: vi.fn(async () => ({ readonly: true, canSwitch: true })), driveMatches: vi.fn(async () => false), setFs: vi.fn() } );
    const host = render(cpBoard(), dm);
    await flush();
    expect(host.textContent).toContain("Choose CIRCUITPY drive");
    act(() => ([...host.querySelectorAll("button")].find((x) => x.textContent === "Without the drive") as HTMLElement).click());
    expect(dm.setFs).toHaveBeenCalledWith("switch");
  });

  it("the chosen drive is this board's: the drive is used", async () => {
    const dm = fakeDm({ attached: true, caps: { serial: true, msc: true }, checkFs: vi.fn(async () => ({ readonly: true, canSwitch: false })), driveMatches: vi.fn(async () => true), setFs: vi.fn() } );
    render(cpBoard(), dm);
    await flush();
    expect(dm.setFs).toHaveBeenCalledWith("msc");
  });

  it("a virtual board without the switch: none (the help page follows)", async () => {
    const dm = fakeDm({ attached: true, emulated: { runtime: "circuitpython", firmware: "x" }, checkFs: vi.fn(async () => ({ readonly: true, canSwitch: false })), setFs: vi.fn() } );
    render(cpBoard({ virtual: "vb-1" }), dm);
    await flush();
    expect(dm.setFs).toHaveBeenCalledWith("none");
  });

  it("shows the help page with Reconnect", () => {
    const dm = fakeDm({ attached: true, fsMode: "none" } );
    const host = render(cpBoard(), dm);
    expect(host.textContent).toContain("boot.py");
    act(() => ([...host.querySelectorAll("button")].find((x) => x.textContent === "Reconnect") as HTMLElement).click());
    expect(dm.disconnect).toHaveBeenCalled();
  });
});
