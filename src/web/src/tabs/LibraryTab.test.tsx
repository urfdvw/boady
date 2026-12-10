// @vitest-environment happy-dom
/** Library tab: what an install, update or uninstall answered stays on screen after the list
 *  is read again (review 2026-12-06 round 3 #7). */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { Backend } from "../backend";
import { I18nContext, translate } from "../i18n";
import { LibraryTab } from "./LibraryTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function render(type: string, fail: string | null) {
  const calls: string[] = [];
  const backend = {
    state: { project: { id: "p", type }, tree: [] },
    onFilesChanged: () => () => {},
    action: async (name: string) => {
      calls.push(name);
      if (name === "lib.list") return { libraries: [{ name: "adafruit_bme280", version: "1.0", latest: "2.0", outdated: true }] };
      if (name === "lib.search") return { results: ["adafruit_ssd1306"] };
      if (fail) throw new Error(fail);
      return {};
    },
  } as unknown as Backend;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
        <LibraryTab backend={backend} />
      </I18nContext.Provider>,
    ),
  );
  return calls;
}

const button = (label: string, within: ParentNode = host) =>
  [...within.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
const settle = () => act(async () => new Promise((r) => setTimeout(r, 10)));

const ways: [string, string, () => Promise<void>][] = [
  ["install by name (MicroPython)", "micropython", async () => {
    const input = host.querySelector("input") as HTMLInputElement;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(input, "aioble");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(translate("en", "library.install")).click());
  }],
  ["install a search result", "circuitpython", async () => {
    await act(async () => (host.querySelector("form") as HTMLFormElement).requestSubmit());
    await settle();
    await act(async () => button(translate("en", "library.install"), host.querySelectorAll(".lib-list")[1]).click());
  }],
  ["update all", "circuitpython", async () => {
    await act(async () => button(translate("en", "library.updateAll")).click());
  }],
  ["uninstall", "circuitpython", async () => {
    const confirm = window.confirm;
    window.confirm = () => true;
    try {
      await act(async () => button(translate("en", "library.uninstall")).click());
    } finally {
      window.confirm = confirm;
    }
  }],
];

describe("library changes report their outcome (review 2026-12-06 round 3 #7)", () => {
  for (const [name, type, doIt] of ways) {
    for (const fail of ["circup_missing", null]) {
      it(`${name}: ${fail ? "the error" : "done"} stays after the list is read again`, async () => {
        const calls = render(type, fail);
        await settle();
        const before = calls.filter((c) => c === "lib.list").length;
        await doIt();
        await settle();
        expect(calls.filter((c) => c === "lib.list").length).toBe(before + 1); // the list was read again
        const notice = host.querySelector(".notice")?.textContent ?? "";
        expect(notice).toContain(fail ? translate("en", `err.${fail}`) : translate("en", "library.done"));
      });
    }
  }
});

/** A tab whose backend reports file changes (the watcher), with ``libs`` as the installed list. */
function watched(libs: { names: string[] }, fail: string | null = "circup_missing", hold?: Promise<void>, type = "micropython") {
  const calls: string[] = [];
  const state: any = { project: { id: "p", type }, tree: [] };
  const listeners = new Set<(paths: string[], project: string) => void>();
  const backend: any = {
    state,
    onFilesChanged: (fn: (paths: string[], project: string) => void) => (listeners.add(fn), () => listeners.delete(fn)),
    action: async (name: string) => {
      calls.push(name);
      if (name === "lib.list") return { libraries: libs.names.map((n) => ({ name: n, version: "", latest: null, outdated: n.startsWith("old") })) };
      await hold;
      if (fail) throw new Error(fail);
      return {};
    },
  };
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const draw = () =>
    root!.render(
      <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
        <LibraryTab backend={backend as Backend} />
      </I18nContext.Provider>,
    );
  act(draw);
  const changed = (paths: string[], project = "p") => act(async () => listeners.forEach((fn) => fn(paths, project)));
  return { calls, state, draw, changed, lists: () => calls.filter((c) => c === "lib.list").length };
}

describe("the list read again after a file change outside (review 2026-12-06 round 4 #4)", () => {
  it("keeps the outcome of the last change", async () => {
    const w = watched({ names: [] });
    await settle();
    await ways[0][2](); // install by name fails (a dependency was written before it failed)
    await settle();
    expect(host.querySelector(".notice")?.textContent).toContain(translate("en", "err.circup_missing"));
    const lists = w.lists();
    await w.changed(["src/lib/dep.py"]); // the watcher reports the files the failed install wrote
    await settle();
    expect(w.lists()).toBe(lists + 1);
    expect(host.querySelector(".notice")?.textContent).toContain(translate("en", "err.circup_missing"));
  });

  it("another project starts clean", async () => {
    const w = watched({ names: [] });
    await settle();
    await ways[0][2]();
    await settle();
    const lists = w.lists();
    w.state.project = { id: "q", type: "micropython" };
    act(w.draw);
    await settle();
    expect(w.lists()).toBe(lists + 1);
    expect(host.querySelector(".notice")).toBeNull();
  });
});

describe("the list follows the library files, not their number (review 2026-12-07 round 2 #5)", () => {
  it("a library replaced by another is shown; changes elsewhere or in another project are not listed again", async () => {
    const libs = { names: ["old_lib"] };
    const w = watched(libs, null);
    await settle();
    expect(host.querySelector(".lib-list")?.textContent).toContain("old_lib");
    const lists = w.lists();
    await w.changed(["src/code.py"]);
    await w.changed(["src/lib/x.py"], "q");
    await settle();
    expect(w.lists()).toBe(lists); // listing runs circup: only for the library folder
    libs.names = ["new_lib"]; // same number of files
    await w.changed(["src/lib/old_lib.py", "src/lib/new_lib.py"]);
    await settle();
    expect(w.lists()).toBe(lists + 1);
    expect(host.querySelector(".lib-list")?.textContent).toContain("new_lib");
    expect(host.querySelector(".lib-list")?.textContent).not.toContain("old_lib");
    await w.changed(["src/lib"]); // the folder itself (removed, say)
    await settle();
    expect(w.lists()).toBe(lists + 2);
  });
});

describe("the list read again while a change runs (review 2026-12-07 round 3 #4)", () => {
  it("keeps the buttons disabled until the change ends", async () => {
    let finish!: () => void;
    const w = watched({ names: ["old_lib"] }, null, new Promise<void>((r) => (finish = r)), "circuitpython");
    await settle();
    const updateAll = () => button(translate("en", "library.updateAll"));
    const uninstall = () => button(translate("en", "library.uninstall"));
    expect(updateAll().disabled).toBe(false);
    await act(async () => updateAll().click()); // the update is on its way
    expect(updateAll().disabled).toBe(true);
    const lists = w.lists();
    await w.changed(["src/lib/old_lib.py"]); // the update's first files: the list is read again
    await settle();
    expect(w.lists()).toBe(lists + 1);
    expect(updateAll().disabled).toBe(true);
    expect(uninstall().disabled).toBe(true);
    finish();
    await settle();
    expect(updateAll().disabled).toBe(false);
    expect(host.querySelector(".notice")?.textContent).toContain(translate("en", "library.done"));
  });
});
