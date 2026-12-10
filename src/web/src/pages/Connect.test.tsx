// @vitest-environment happy-dom
/** The connect page's board choice shows why the last board went away (review 2026-12-05 #3, P2). */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Backend } from "../backend";
import type { DeviceManager } from "../hw/device";
import { I18nContext, translate } from "../i18n";
import { Connect, VirtualBoards } from "./Connect";

/** Virtual boards whose start waits until the test lets it finish. */
const vb = vi.hoisted(() => ({
  finish: null as null | (() => void),
  closed: 0,
}));
vi.mock("../hw/emulator/browser", () => ({
  listBoards: async () => [{ id: "vb-a", name: "A", runtime: "micropython", uid: "AA", version: "1.29.0", mpy: 6, firmware: "micropython", firmwareLabel: "MicroPython", created: 0 }],
  startBoard: () =>
    new Promise((r) => {
      vb.finish = () => r({ close: async () => void vb.closed++ });
    }),
  putBoard: async () => {},
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("a virtual board's last image that was not stored is said in the user's language", () => {
  const dm = {
    attached: false,
    caps: { serial: true, msc: false },
    error: "flash_not_saved: QuotaExceededError",
    subscribe: () => () => {},
    getVersion: () => 0,
  } as unknown as DeviceManager;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <I18nContext.Provider value={{ lang: "zh", t: (k: string, v?: Record<string, string | number>) => translate("zh", k, v) } as any}>
        <Connect backend={{ state: null } as unknown as Backend} hw={dm} />
      </I18nContext.Provider>,
    ),
  );
  expect(host.querySelector(".notice.error")?.textContent).toBe(`${translate("zh", "err.flash_not_saved")} (QuotaExceededError)`);
  act(() => root.unmount());
  host.remove();
});

for (const how of ["the page was left (Back)", "another board was connected meanwhile", "nothing else happened"]) {
  it(`a virtual board that finishes starting after ${how} ${how.startsWith("nothing") ? "connects" : "is stopped, not connected"} (review 2026-12-06 round 4 #2)`, async () => {
    vb.closed = 0;
    vb.finish = null;
    const connected: string[] = [];
    const dm = {
      connections: 0,
      connectEmulator: async (_link: unknown, info: { id: string; version: string; mpy: number }) => (connected.push(info.id), info),
    } as unknown as DeviceManager;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    let shown = true;
    const draw = () =>
      root.render(
        <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
          {shown ? <VirtualBoards dm={dm} onBack={() => {}} /> : <div />}
        </I18nContext.Provider>,
      );
    act(draw);
    await act(async () => new Promise((r) => setTimeout(r, 10)));
    const connect = [...host.querySelectorAll("button")].find((b) => b.textContent === translate("en", "vb.connect"))!;
    await act(async () => connect.click());
    await act(async () => new Promise((r) => setTimeout(r, 10)));
    if (how.startsWith("the page")) {
      shown = false;
      act(draw);
    } else if (how.startsWith("another")) (dm as any).connections++;
    await act(async () => vb.finish!());
    await act(async () => new Promise((r) => setTimeout(r, 10)));
    if (how.startsWith("nothing")) {
      expect(connected).toEqual(["vb-a"]);
      expect(vb.closed).toBe(0);
    } else {
      expect(connected).toEqual([]);
      expect(vb.closed).toBe(1); // its emulator is stopped
    }
    act(() => root.unmount());
    host.remove();
  });
}
