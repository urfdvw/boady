// @vitest-environment happy-dom
/** Library tab: what an install, update or uninstall answered stays on screen after the list
 *  is read again (review 2026-12-06 round 3 #7). */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { Backend } from "../backend";
import { I18nContext, translate } from "../i18n";
import { LibraryTab } from "./HardwareTabs";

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

describe("the list read again after a file change outside (review 2026-12-06 round 4 #4)", () => {
  for (const next of ["same project", "another project"]) {
    it(`keeps the outcome of the last change for the ${next === "same project" ? "same project" : "same project only: another project starts clean"}`, async () => {
      const calls: string[] = [];
      const state: any = { project: { id: "p", type: "micropython" }, tree: [] };
      const backend: any = {
        get state() {
          return state;
        },
        action: async (name: string) => {
          calls.push(name);
          if (name === "lib.list") return { libraries: [] };
          throw new Error("circup_missing");
        },
      };
      host = document.createElement("div");
      document.body.appendChild(host);
      root = createRoot(host);
      const draw = () =>
        root!.render(
          <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
            <LibraryTab backend={{ ...backend, state: { ...state } } as Backend} />
          </I18nContext.Provider>,
        );
      act(draw);
      await settle();
      await ways[0][2](); // install by name fails (a dependency was written before it failed)
      await settle();
      expect(host.querySelector(".notice")?.textContent).toContain(translate("en", "err.circup_missing"));
      const lists = calls.filter((c) => c === "lib.list").length;
      // the watcher reports the files the failed install wrote: the tree changed
      state.tree = [{ path: "src/lib/dep.py", dir: false }];
      if (next !== "same project") state.project = { id: "q", type: "micropython" };
      act(draw);
      await settle();
      expect(calls.filter((c) => c === "lib.list").length).toBe(lists + 1);
      if (next === "same project") expect(host.querySelector(".notice")?.textContent).toContain(translate("en", "err.circup_missing"));
      else expect(host.querySelector(".notice")).toBeNull();
    });
  }
});
