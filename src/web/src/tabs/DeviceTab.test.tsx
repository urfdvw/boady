// @vitest-environment happy-dom
/** Device tab: "Save all" sends the board what the editor typed, or nothing (review 2026-12-06
 *  round 3 #6), like the Version tab's commit. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { Backend } from "../backend";
import type { DeviceManager } from "../hw/device";
import { I18nContext, translate } from "../i18n";
import { addWriter } from "../state/drafts";
import { DeviceTab } from "./HardwareTabs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function render(pid: string) {
  const saved: { project?: string; disk: string }[] = [];
  const disk = { text: "old on disk" };
  const backend = {
    state: {
      project: { id: pid, name: "p", type: "micropython" },
      device: { attached: true, uid: "ABCD", runtime: "micropython" },
      board: { status: [{ path: "main.py", status: "M" }], mirror_time: 1 },
    },
    action: async (name: string, p: any) => {
      if (name === "board.save") saved.push({ project: p?.project, disk: disk.text });
      return { written: ["main.py"], deleted: [] };
    },
  } as unknown as Backend;
  const dm = { subscribe: () => () => {}, getVersion: () => 0, attached: true, emulated: false, conns: { repl: {} }, caps: { serial: true, msc: false }, drive: null, driveOk: false, error: null } as unknown as DeviceManager;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
        <DeviceTab backend={backend} hw={dm} />
      </I18nContext.Provider>,
    ),
  );
  return { saved, disk };
}

const saveAll = async () => {
  const confirm = window.confirm;
  window.confirm = () => true;
  try {
    const b = [...host.querySelectorAll("button")].find((x) => x.textContent?.includes(translate("en", "device.saveAll"))) as HTMLButtonElement;
    await act(async () => b.click());
  } finally {
    window.confirm = confirm;
  }
  await act(async () => new Promise((r) => setTimeout(r, 10)));
};

describe("Save all waits for the editor (review 2026-12-06 round 3 #6)", () => {
  it("an edit the editor could not write: nothing is saved, the error says why", async () => {
    const { saved } = render("dev-fail");
    const off = addWriter("dev-fail", async () => {
      throw new Error("PermissionError: disk full");
    });
    try {
      await saveAll();
    } finally {
      off();
    }
    expect(saved).toEqual([]);
    expect(host.querySelector(".notice.error")?.textContent).toContain(translate("en", "err.edits_not_written"));
  });

  it("an edit on its way: the board gets it once written, for the project it was asked for", async () => {
    const { saved, disk } = render("dev-wait");
    let write!: () => void;
    const off = addWriter("dev-wait", () => new Promise<void>((r) => (write = () => ((disk.text = "typed"), r()))));
    try {
      const clicked = saveAll();
      await act(async () => new Promise((r) => setTimeout(r, 10)));
      expect(saved).toEqual([]);
      write();
      await clicked;
      await act(async () => new Promise((r) => setTimeout(r, 10)));
    } finally {
      off();
    }
    expect(saved).toEqual([{ project: "dev-wait", disk: "typed" }]);
  });
});
