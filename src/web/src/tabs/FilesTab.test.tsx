// @vitest-environment happy-dom
/**
 * Files tab and local disk (D55, D56; code review #14): a change on disk reloads the
 * open file, the echo of the tab's own write is ignored, and typing not yet written
 * is kept (the editor's write lands last).
 */
import { EditorView } from "codemirror";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { Backend } from "../backend";
import { I18nContext, translate } from "../i18n";
import { getOpen, isDirty, setOpen, settleWrites } from "../state/drafts";
import { FilesTab } from "./FilesTab";
import { VersionTab } from "./VersionTab";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fake(projectId: string, disk: { text: string }) {
  let listener: ((paths: string[], project?: string) => void) | null = null;
  const writes: string[] = [];
  const projects: string[] = [];
  let release: (() => void) | null = null;
  const b = {
    state: {
      project: { id: projectId },
      tree: [
        { path: "src", dir: true },
        { path: "src/code.py", dir: false },
        { path: "src/other.py", dir: false },
      ],
      board: { status: [], mirror_time: 1, complete: true, stale: false },
    },
    holdWrites: false,
    failWrites: null as string | null,
    binary: false,
    readGate: null as Promise<void> | null,
    saves: [] as string[][],
    writes,
    projects,
    changed: (paths: string[]) => listener?.(paths, projectId),
    release: () => release?.(),
    onFilesChanged: (fn: any) => ((listener = fn), () => (listener = null)),
    action: async (name: string, p: any) => {
      if (name === "file.read") {
        if (b.readGate) await b.readGate;
        if (b.binary) return { path: p.path, binary: true, size: 3 };
        return { path: p.path, text: p.path === "src/other.py" ? "other" : disk.text };
      }
      if (name === "board.save") return void b.saves.push(p.paths);
      if (name === "file.write") {
        writes.push(p.text);
        if (b.failWrites) throw new Error(b.failWrites);
        projects.push(p.project);
        if (b.holdWrites) await new Promise<void>((r) => (release = r));
        disk.text = p.text;
        return {};
      }
      return {};
    },
  };
  return b;
}

const roots: (() => void)[] = [];
afterEach(() => roots.splice(0).forEach((f) => f()));

/** ``strict``: inside React's StrictMode, as the app's entry renders it (development). */
function render(b: unknown, landscape = true, strict = false) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const tab = (
    <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
      <FilesTab backend={b as Backend} landscape={landscape} />
    </I18nContext.Provider>
  );
  act(() => root.render(strict ? <StrictMode>{tab}</StrictMode> : tab));
  roots.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

const editorText = (host: HTMLElement) => (host.querySelector(".cm-content") as HTMLElement | null)?.textContent ?? null;

it("reloads the open file when it changes on disk", async () => {
  const disk = { text: "v1" };
  const b = fake("files-a", disk);
  const host = render(b);
  await act(async () => ([...host.querySelectorAll(".tree-name")].find((x) => x.textContent?.includes("code.py")) as HTMLElement).click());
  expect(editorText(host)).toBe("v1");
  disk.text = "changed by Claude";
  await act(async () => b.changed(["src/code.py"]));
  expect(editorText(host)).toBe("changed by Claude");
  disk.text = "not reported";
  await act(async () => b.changed(["src/other.py"]));
  expect(editorText(host)).toBe("changed by Claude");
});

it("ignores the echo of its own write and keeps typing that is not written yet", async () => {
  const disk = { text: "v1" };
  const b = fake("files-b", disk);
  // a draft from before (the tab was closed while typing): written again on mount
  setOpen("files-b", { path: "src/code.py", file: { text: "v1" }, text: "typed", saved: "v1" });
  b.holdWrites = true;
  const host = render(b);
  await act(async () => sleep(600));
  expect(b.writes).toEqual(["typed"]);
  // someone else writes while our write is still on its way: ours lands last
  disk.text = "other writer";
  await act(async () => b.changed(["src/code.py"]));
  expect(editorText(host)).toBe("typed");
  await act(async () => b.release());
  // the echo of our own write changes nothing
  await act(async () => b.changed(["src/code.py"]));
  expect(editorText(host)).toBe("typed");
  expect(disk.text).toBe("typed");
});

it("a write flushed after a project switch names the project it was typed in (code review #25)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-c", disk);
  setOpen("files-c", { path: "src/code.py", file: { text: "v1" }, text: "typed in C", saved: "v1" });
  render(b);
  await act(async () => sleep(10)); // the disk is still the version the draft was typed on (#59)
  b.state.project = { id: "files-d" }; // another project opened before the write went out
  roots.splice(0).forEach((f) => f()); // the tab closes: its pending write is flushed
  await act(async () => sleep(10));
  expect(b.writes).toEqual(["typed in C"]);
  expect(b.projects).toEqual(["files-c"]);
});

const click = (host: HTMLElement, name: string) =>
  act(async () => ([...host.querySelectorAll(".tree-name")].find((x) => x.textContent?.includes(name)) as HTMLElement).click());

it("a write that failed keeps the file open and its text; nothing goes to the board (code review #60)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-e", disk);
  (b.state.board as any).status = [{ path: "code.py", status: "modified" }];
  setOpen("files-e", { path: "src/code.py", file: { text: "v1" }, text: "typed", saved: "v1" });
  b.failWrites = "disk full";
  const host = render(b);
  await act(async () => sleep(600));
  await click(host, "other.py");
  expect(editorText(host)).toBe("typed");
  expect(host.textContent).toContain("disk full");
  await act(async () => ([...host.querySelectorAll("button")].find((x) => x.textContent?.includes("Save")) as HTMLElement).click());
  expect(b.saves).toEqual([]);
  b.failWrites = null;
  await click(host, "other.py");
  expect(disk.text).toBe("typed");
  expect(editorText(host)).toBe("other");
});

it("reopening the tab shows the disk version, not the one from before it closed (code review #59)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-f", disk);
  const host = render(b);
  await click(host, "code.py");
  expect(editorText(host)).toBe("v1");
  roots.splice(0).forEach((f) => f()); // to the Chat tab
  disk.text = "changed by Claude"; // no files.changed reaches a closed tab
  const again = render(b);
  await act(async () => sleep(10));
  expect(editorText(again)).toBe("changed by Claude");
  expect(b.writes).toEqual([]);
});

it("a draft is written only over the version it was typed on (code review #59)", async () => {
  const disk = { text: "changed by Claude" };
  const b = fake("files-g", disk);
  setOpen("files-g", { path: "src/code.py", file: { text: "v1" }, text: "typed on v1", saved: "v1" });
  const host = render(b);
  await act(async () => sleep(600));
  expect(b.writes).toEqual([]);
  expect(disk.text).toBe("changed by Claude");
  expect(editorText(host)).toBe("typed on v1");
  expect(host.textContent).toContain("changed on disk while the Files tab was closed");
  await click(host, "code.py"); // opening it again shows the disk version
  expect(editorText(host)).toBe("changed by Claude");
  expect(b.writes).toEqual([]);
});

it("typing just before closing is written, and is no draft when the tab comes back (code review #59)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-h", disk);
  setOpen("files-h", { path: "src/code.py", file: { text: "v1" }, text: "typed", saved: "v1" });
  render(b);
  await act(async () => sleep(10)); // the draft's base is checked, its write is due in 400 ms
  roots.splice(0).forEach((f) => f()); // closed before that: the pending write is flushed
  await act(async () => sleep(10));
  expect(disk.text).toBe("typed");
  disk.text = "changed by Claude";
  const again = render(b);
  await act(async () => sleep(600));
  expect(editorText(again)).toBe("changed by Claude");
  expect(b.writes).toEqual(["typed"]);
});

it("a draft over a changed file stays unwritten across tab switches until the user chooses (code review #64)", async () => {
  const disk = { text: "changed by Claude" };
  const b = fake("files-i", disk);
  setOpen("files-i", { path: "src/code.py", file: { text: "v1" }, text: "typed on v1", saved: "v1" });
  render(b);
  await act(async () => sleep(600));
  roots.splice(0).forEach((f) => f()); // to Chat and back, without typing
  await act(async () => sleep(10));
  const again = render(b);
  await act(async () => sleep(600));
  expect(b.writes).toEqual([]);
  expect(disk.text).toBe("changed by Claude");
  expect(editorText(again)).toBe("typed on v1");
  expect(again.textContent).toContain("changed on disk while the Files tab was closed");
  // another change on disk does not replace the draft either
  disk.text = "changed again";
  await act(async () => b.changed(["src/code.py"]));
  expect(editorText(again)).toBe("typed on v1");
});

it("the editor opens only once the disk is read (code review #65)", async () => {
  const disk = { text: "external edits" };
  const b = fake("files-j", disk);
  setOpen("files-j", { path: "src/code.py", file: { text: "old" }, text: "old", saved: "old" });
  let open: () => void = () => {};
  b.readGate = new Promise<void>((r) => (open = r));
  const host = render(b);
  await act(async () => sleep(10));
  expect(editorText(host)).toBeNull(); // nothing to type into yet
  expect(host.textContent).toContain("Loading");
  await act(async () => open());
  await act(async () => sleep(10));
  expect(editorText(host)).toBe("external edits");
  expect(b.writes).toEqual([]);
});

it("a file that became binary on disk opens as binary (code review #65)", async () => {
  const disk = { text: "x" };
  const b = fake("files-k", disk);
  setOpen("files-k", { path: "src/code.py", file: { text: "old" }, text: "old", saved: "old" });
  b.binary = true;
  const host = render(b);
  await act(async () => sleep(10));
  expect(editorText(host)).toBeNull();
  expect(host.textContent).toContain("Binary file");
});

it("going back to the tree waits for the write too (code review #60)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-l", disk);
  setOpen("files-l", { path: "src/code.py", file: { text: "v1" }, text: "typed", saved: "v1" });
  b.failWrites = "disk full";
  const host = render(b, false); // portrait: the editor replaces the tree, with a back button
  await act(async () => sleep(600));
  await act(async () => (host.querySelector(`button[title="${translate("en", "common.back")}"]`) as HTMLElement).click());
  expect(editorText(host)).toBe("typed");
  expect(host.textContent).toContain("disk full");
  b.failWrites = null;
  await act(async () => (host.querySelector(`button[title="${translate("en", "common.back")}"]`) as HTMLElement).click());
  expect(disk.text).toBe("typed");
  expect(editorText(host)).toBeNull();
});

it("typing in a draft kept over a changed file chooses the draft (code review #64)", async () => {
  const disk = { text: "changed by Claude" };
  const b = fake("files-m", disk);
  setOpen("files-m", { path: "src/code.py", file: { text: "v1" }, text: "typed on v1", saved: "v1" });
  const host = render(b);
  await act(async () => sleep(600));
  expect(b.writes).toEqual([]);
  const ed = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
  await act(async () => ed.dispatch({ changes: { from: ed.state.doc.length, insert: "!" } }));
  await act(async () => sleep(600));
  expect(disk.text).toBe("typed on v1!");
  // and from then on, a change on disk is handled as usual again
  disk.text = "changed again";
  await act(async () => b.changed(["src/code.py"]));
  expect(editorText(host)).toBe("changed again");
});

it("a failed read on reopening keeps the editor closed and says why (code review #65)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-n", disk);
  setOpen("files-n", { path: "src/code.py", file: { text: "old" }, text: "old", saved: "old" });
  const action = b.action;
  b.action = async (name: string, p: any) => {
    if (name === "file.read") throw new Error("project_changed: another project is open");
    return action(name, p);
  };
  const host = render(b);
  await act(async () => sleep(10));
  expect(editorText(host)).toBeNull();
  expect(host.textContent).not.toContain("Loading");
  expect(host.textContent).toContain(translate("en", "files.retryRead"));
  expect(host.querySelector(".notice.error")).not.toBeNull();
  b.action = action;
  await click(host, "code.py"); // opening it again reads it
  expect(editorText(host)).toBe("v1");
});

it("a board file behind a local folder of that name can be chosen on its own (code review #58)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-o", disk);
  (b.state as any).tree = [
    { path: "src", dir: true },
    { path: "src/lib", dir: true },
    { path: "src/lib/helper.py", dir: false },
  ];
  (b.state.board as any).status = [
    { path: "lib", status: "board_only" },
    { path: "lib/helper.py", status: "local_only" },
  ];
  const host = render(b);
  const boxes = [...host.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[];
  const box = boxes.find((x) => x.getAttribute("aria-label") === translate("en", "files.select", { path: "src/lib" }))!;
  expect(box).toBeTruthy();
  await act(async () => box.click());
  await act(async () => ([...host.querySelectorAll("button")].find((x) => x.textContent?.includes("Save")) as HTMLElement).click());
  expect(b.saves).toEqual([["lib"]]);
});

it("a comparison that failed is shown, not taken for no differences (code review #70)", async () => {
  const b = fake("files-p", { text: "v1" });
  (b.state.board as any).error = "src_unreadable: cannot read 'lib' in the project's src/: Permission denied";
  const host = render(b);
  expect(host.querySelector(".notice.error")?.textContent).toContain(translate("en", "err.src_unreadable"));
});

it("opening another file while a draft is restored waits for it, then keeps the draft (code review #71)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-q", disk);
  setOpen("files-q", { path: "src/code.py", file: { text: "v1" }, text: "draft", saved: "v1" });
  let open: () => void = () => {};
  b.readGate = new Promise<void>((r) => (open = r));
  const host = render(b);
  await act(async () => sleep(10));
  const clicked = click(host, "other.py"); // during Loading
  await act(async () => sleep(10));
  b.readGate = null;
  await act(async () => open());
  await clicked;
  await act(async () => sleep(10));
  expect(disk.text).toBe("draft"); // the draft was written before leaving the file
  expect(editorText(host)).toBe("other");
});

it("a draft in conflict, or one whose restore failed, keeps its file open (code review #71)", async () => {
  const disk = { text: "changed by Claude" };
  const b = fake("files-r", disk);
  setOpen("files-r", { path: "src/code.py", file: { text: "v1" }, text: "draft", saved: "v1" });
  const host = render(b);
  await act(async () => sleep(10));
  await click(host, "other.py");
  expect(editorText(host)).toBe("draft");
  expect(host.textContent).toContain("Choose what to keep for src/code.py first");
  expect(getOpen("files-r")).toMatchObject({ path: "src/code.py", text: "draft", saved: "v1" });
  // a failed restore: the same, and opening the file again retries it
  const c = fake("files-s", { text: "v1" });
  setOpen("files-s", { path: "src/code.py", file: { text: "v1" }, text: "draft", saved: "v1" });
  const action = c.action;
  c.action = async (name: string, p: any) => {
    if (name === "file.read") throw new Error("project_changed: x");
    return action(name, p);
  };
  const h2 = render(c);
  await act(async () => sleep(10));
  await click(h2, "other.py");
  expect(h2.textContent).toContain("could not be checked against the disk yet");
  expect(getOpen("files-s")).toMatchObject({ path: "src/code.py", text: "draft" });
  c.action = action;
  await click(h2, "code.py");
  await act(async () => sleep(600));
  expect(editorText(h2)).toBe("draft");
  expect(c.writes).toEqual(["draft"]);
});

it("going back keeps a draft in conflict open too (code review #71)", async () => {
  const b = fake("files-t", { text: "changed by Claude" });
  setOpen("files-t", { path: "src/code.py", file: { text: "v1" }, text: "draft", saved: "v1" });
  const host = render(b, false);
  await act(async () => sleep(10));
  await act(async () => (host.querySelector(`button[title="${translate("en", "common.back")}"]`) as HTMLElement).click());
  expect(editorText(host)).toBe("draft");
  expect(host.textContent).toContain("Choose what to keep for src/code.py first");
});

function recordDisk(b: ReturnType<typeof fake>, disk: { text: string }) {
  const seen: [string, string][] = [];
  const action = b.action;
  b.action = async (name: string, p: any) => {
    if (name.startsWith("board.")) seen.push([name, disk.text]);
    return action(name, p);
  };
  return seen;
}

it("Save during the restore waits for it: the board gets the draft, not the old disk (code review #72)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-u", disk);
  (b.state.board as any).status = [{ path: "code.py", status: "modified" }];
  setOpen("files-u", { path: "src/code.py", file: { text: "v1" }, text: "draft", saved: "v1" });
  const seen = recordDisk(b, disk);
  let open: () => void = () => {};
  b.readGate = new Promise<void>((r) => (open = r));
  const host = render(b);
  await act(async () => sleep(10));
  const all = host.querySelector(`label[title="${translate("en", "files.selectAll")}"] input`) as HTMLInputElement;
  await act(async () => all.click());
  await act(async () => {
    ([...host.querySelectorAll(".files-bar button")].find((x) => x.textContent?.includes(translate("en", "files.save"))) as HTMLElement).click();
    (host.querySelector(`button[title="${translate("en", "files.refresh")}"]`) as HTMLElement).click();
    await sleep(10);
  });
  expect(seen).toEqual([]); // nothing reaches the board while the draft is restored
  b.readGate = null;
  await act(async () => {
    open();
    await sleep(50);
  });
  expect(seen.map(([n, d]) => [n, d])).toEqual(expect.arrayContaining([["board.save", "draft"], ["board.refresh", "draft"]]));
});

it("a draft in conflict is neither saved nor discarded until the user chooses (code review #72)", async () => {
  const disk = { text: "changed by Claude" };
  const b = fake("files-v", disk);
  (b.state.board as any).status = [{ path: "code.py", status: "modified" }];
  setOpen("files-v", { path: "src/code.py", file: { text: "v1" }, text: "draft", saved: "v1" });
  const seen = recordDisk(b, disk);
  const host = render(b);
  await act(async () => sleep(10));
  const fileButtons = [...host.querySelectorAll(".editor-head button")].filter((x) => /Save|save/.test(x.textContent ?? "")) as HTMLButtonElement[];
  expect(fileButtons.length).toBeGreaterThan(0);
  expect(fileButtons.every((x) => x.disabled)).toBe(true);
  const all = host.querySelector(`label[title="${translate("en", "files.selectAll")}"] input`) as HTMLInputElement;
  await act(async () => all.click());
  await act(async () => ([...host.querySelectorAll(".files-bar button")].find((x) => x.textContent?.includes(translate("en", "files.save"))) as HTMLElement).click());
  await act(async () => ([...host.querySelectorAll(".files-bar button")].find((x) => x.textContent?.includes(translate("en", "files.dontSave"))) as HTMLElement).click());
  await act(async () => sleep(10));
  expect(seen).toEqual([]);
  expect(host.textContent).toContain("Choose what to keep for src/code.py first");
});

it("edits of a file that is no longer text are kept to copy until discarded (code review #73)", async () => {
  const b = fake("files-w", { text: "x" });
  setOpen("files-w", { path: "src/code.py", file: { text: "v1" }, text: "my draft", saved: "v1" });
  b.binary = true;
  (b.state.board as any).status = [{ path: "code.py", status: "modified" }];
  const host = render(b);
  await act(async () => sleep(10));
  expect(host.textContent).toContain("Binary file");
  expect(host.querySelector(".kept-draft pre")?.textContent).toBe("my draft");
  // the file on disk can still be saved: the kept edits are not the file any more
  await act(async () => ([...host.querySelectorAll(".editor-head button")].find((x) => x.textContent?.includes(translate("en", "files.save"))) as HTMLElement).click());
  expect(b.saves).toEqual([["code.py"]]);
  expect(getOpen("files-w")).toMatchObject({ kept: "my draft" });
  expect(isDirty(getOpen("files-w"))).toBe(true);
  await click(host, "other.py"); // leaving would drop them
  expect(host.textContent).toContain("Copy or discard the kept edits of src/code.py first");
  // still there after a switch to another tab and back
  roots.splice(0).forEach((f) => f());
  const again = render(b);
  await act(async () => sleep(10));
  expect(again.querySelector(".kept-draft pre")?.textContent).toBe("my draft");
  const confirm = window.confirm;
  window.confirm = () => true;
  try {
    await act(async () => (again.querySelector(".kept-draft button") as HTMLElement).click());
  } finally {
    window.confirm = confirm;
  }
  expect(again.querySelector(".kept-draft")).toBeNull();
  expect(getOpen("files-w")?.kept).toBeUndefined();
  b.binary = false;
  await click(again, "other.py");
  expect(editorText(again)).toBe("other");
});


it("every request names the tab's project, also one that waited while another project was opened (code review #74)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-x", disk);
  (b.state.board as any).status = [{ path: "code.py", status: "modified" }];
  setOpen("files-x", { path: "src/code.py", file: { text: "v1" }, text: "draft", saved: "v1" });
  // the real client names the project open when a request is sent, unless it names one
  const sent: [string, string][] = [];
  const action = b.action;
  b.action = async (name: string, p: any) => {
    sent.push([name, p.project ?? b.state.project.id]);
    return action(name, p);
  };
  let open: () => void = () => {};
  b.readGate = new Promise<void>((r) => (open = r));
  const host = render(b);
  await act(async () => sleep(10));
  const all = host.querySelector(`label[title="${translate("en", "files.selectAll")}"] input`) as HTMLInputElement;
  await act(async () => all.click());
  const bar = (key: string) => [...host.querySelectorAll(".files-bar button")].find((x) => x.textContent?.includes(translate("en", key))) as HTMLElement;
  const titled = (key: string) => host.querySelector(`button[title="${translate("en", key)}"]`) as HTMLElement;
  await act(async () => {
    bar("files.save").click(); // both wait for the draft being restored
    titled("files.refresh").click();
    await sleep(10);
  });
  b.state.project = { id: "files-y" }; // another project is opened meanwhile
  b.readGate = null;
  await act(async () => {
    open();
    await sleep(50);
  });
  const { confirm, prompt } = window;
  window.confirm = () => true;
  try {
    await act(async () => bar("files.dontSave").click());
    await act(async () => titled("files.diff").click());
    await act(async () => b.changed(["src/code.py"]));
    window.prompt = () => "src/new.py";
    await act(async () => titled("files.newFile").click());
    await click(host, "code.py");
    window.prompt = () => "src/renamed.py";
    await act(async () => titled("files.rename").click());
    await click(host, "other.py");
    await act(async () => titled("files.delete").click());
    await act(async () => sleep(10));
  } finally {
    Object.assign(window, { confirm, prompt });
  }
  const names = new Set(sent.map(([n]) => n));
  for (const n of ["file.read", "file.write", "board.save", "board.refresh", "board.discard", "board.diff", "file.create", "file.rename", "file.delete"]) expect(names).toContain(n);
  expect(sent.filter(([, project]) => project !== "files-x")).toEqual([]);
});

it("retrying a failed restore names the tab's project too (code review #74)", async () => {
  const b = fake("files-z", { text: "v1" });
  setOpen("files-z", { path: "src/code.py", file: { text: "v1" }, text: "draft", saved: "v1" });
  const sent: [string, string][] = [];
  const action = b.action;
  let fail = true;
  b.action = async (name: string, p: any) => {
    sent.push([name, p.project ?? b.state.project.id]);
    if (name === "file.read" && fail) throw new Error("project_changed: x");
    return action(name, p);
  };
  const host = render(b);
  await act(async () => sleep(10));
  b.state.project = { id: "files-y" };
  fail = false;
  await click(host, "code.py"); // retries the restore
  expect(sent.filter(([n]) => n === "file.read")).toEqual([
    ["file.read", "files-z"],
    ["file.read", "files-z"],
  ]);
});

const typeEnd = (host: HTMLElement, s: string) => {
  const ed = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
  return act(async () => ed.dispatch({ changes: { from: ed.state.doc.length, insert: s } }));
};

it("a file that turns binary while open is no longer written; typing not yet written is kept (code review #75)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-aa", disk);
  // edits kept from before stay, the new typing is added to them
  setOpen("files-aa", { path: "src/code.py", file: { text: "v1" }, text: "v1", saved: "v1", kept: "kept before" });
  const host = render(b);
  await act(async () => sleep(10));
  expect(editorText(host)).toBe("v1");
  await typeEnd(host, "!");
  b.binary = true; // replaced by a binary file before the typing was written
  await act(async () => b.changed(["src/code.py"]));
  await act(async () => sleep(600));
  expect(b.writes).toEqual([]);
  expect(editorText(host)).toBeNull();
  expect(host.textContent).toContain("Binary file");
  expect(host.querySelector(".kept-draft pre")?.textContent).toBe("kept before\n\nv1!");
  expect(getOpen("files-aa")?.kept).toBe("kept before\n\nv1!");
});

it("a binary file that becomes text while open opens as text; a board-only ghost is not read (code review #75)", async () => {
  const disk = { text: "x" };
  const b = fake("files-ab", disk);
  b.binary = true;
  (b.state as any).tree = [
    { path: "src", dir: true },
    { path: "src/code.py", dir: false },
    { path: "src/other.py", dir: false },
  ];
  (b.state.board as any).status = [{ path: "gone.py", status: "board_only" }];
  const reads: string[] = [];
  const action = b.action;
  b.action = async (name: string, p: any) => {
    if (name === "file.read") reads.push(p.path);
    return action(name, p);
  };
  const host = render(b);
  await click(host, "code.py");
  expect(host.textContent).toContain("Binary file");
  b.binary = false;
  disk.text = "text again";
  await act(async () => b.changed(["src/code.py"]));
  expect(editorText(host)).toBe("text again");
  await typeEnd(host, "!");
  await act(async () => sleep(600));
  expect(disk.text).toBe("text again!");
  await click(host, "gone.py");
  reads.length = 0;
  await act(async () => b.changed(["src/gone.py"]));
  expect(reads).toEqual([]);
});

const button = (host: HTMLElement, key: string) => [...host.querySelectorAll("button")].find((x) => x.textContent === translate("en", key)) as HTMLElement | undefined;

it("a draft in conflict offers both choices in the editor, also in portrait (code review #76)", async () => {
  for (const landscape of [false, true]) {
    const disk = { text: "changed by Claude" };
    const b = fake(`files-ac-${landscape}`, disk);
    setOpen(`files-ac-${landscape}`, { path: "src/code.py", file: { text: "v1" }, text: "draft", saved: "v1" });
    const host = render(b, landscape);
    await act(async () => sleep(10));
    expect(editorText(host)).toBe("draft");
    await act(async () => button(host, "files.useDisk")!.click());
    expect(editorText(host)).toBe("changed by Claude");
    expect(button(host, "files.useDisk")).toBeUndefined();
    expect(b.writes).toEqual([]);
  }
  const disk = { text: "changed by Claude" };
  const b = fake("files-ad", disk);
  setOpen("files-ad", { path: "src/code.py", file: { text: "v1" }, text: "draft", saved: "v1" });
  const host = render(b, false);
  await act(async () => sleep(10));
  await act(async () => button(host, "files.keepMine")!.click());
  expect(button(host, "files.keepMine")).toBeUndefined();
  await act(async () => sleep(600));
  expect(disk.text).toBe("draft");
  expect(editorText(host)).toBe("draft");
  // chosen: going back is no longer refused
  await act(async () => (host.querySelector(`button[title="${translate("en", "common.back")}"]`) as HTMLElement).click());
  expect(editorText(host)).toBeNull();
});

it("a failed restore can be retried in the editor, also in portrait (code review #79)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-ae", disk);
  setOpen("files-ae", { path: "src/code.py", file: { text: "v1" }, text: "draft", saved: "v1" });
  const action = b.action;
  let fail = true;
  b.action = async (name: string, p: any) => {
    if (name === "file.read" && fail) throw new Error("project_changed: x");
    return action(name, p);
  };
  const host = render(b, false);
  await act(async () => sleep(10));
  // the tree is not shown and going back is refused: the button is the way to retry
  await act(async () => (host.querySelector(`button[title="${translate("en", "common.back")}"]`) as HTMLElement).click());
  expect(host.textContent).toContain("could not be checked against the disk yet");
  await act(async () => button(host, "files.retryRead")!.click()); // fails again: still offered
  expect(button(host, "files.retryRead")).toBeDefined();
  fail = false;
  let open: () => void = () => {};
  b.readGate = new Promise<void>((r) => (open = r));
  await act(async () => {
    button(host, "files.retryRead")!.click();
    await sleep(10);
  });
  expect(button(host, "files.retryRead")).toBeUndefined(); // being read
  expect(host.textContent).toContain("Loading");
  b.readGate = null;
  await act(async () => {
    open();
    await sleep(600);
  });
  expect(editorText(host)).toBe("draft");
  expect(disk.text).toBe("draft");
});

it("kept edits are shown and can be discarded when the file is text again (code review #77)", async () => {
  const b = fake("files-af", { text: "text again" });
  setOpen("files-af", { path: "src/code.py", file: { binary: true }, text: "", saved: "", kept: "my draft" });
  const host = render(b);
  await click(host, "code.py"); // opened again: it is text now
  expect(editorText(host)).toBe("text again");
  expect(host.querySelector(".kept-draft pre")?.textContent).toBe("my draft");
  await click(host, "other.py");
  expect(host.textContent).toContain("Copy or discard the kept edits of src/code.py first");
  const confirm = window.confirm;
  window.confirm = () => true;
  try {
    await act(async () => (host.querySelector(".kept-draft button") as HTMLElement).click());
  } finally {
    window.confirm = confirm;
  }
  expect(host.querySelector(".kept-draft")).toBeNull();
  expect(getOpen("files-af")?.kept).toBeUndefined();
  await click(host, "other.py");
  expect(editorText(host)).toBe("other");
});

it("reopening the tab reads a binary file again too: it may be text by now (code review #80)", async () => {
  const b = fake("files-ag", { text: "text again" });
  setOpen("files-ag", { path: "src/code.py", file: { binary: true, size: 3 }, text: "", saved: "", kept: "my draft" });
  const host = render(b, false); // portrait: nothing to open it from again
  await act(async () => sleep(10));
  expect(editorText(host)).toBe("text again");
  expect(host.querySelector(".kept-draft pre")?.textContent).toBe("my draft");
  // a board-only ghost is not on the local disk: it is not read
  const c = fake("files-ah", { text: "x" });
  (c.state.board as any).status = [{ path: "gone.py", status: "board_only" }];
  setOpen("files-ah", { path: "src/gone.py", file: { binary: true }, text: "", saved: "" });
  const reads: string[] = [];
  const action = c.action;
  c.action = async (name: string, p: any) => {
    if (name === "file.read") reads.push(p.path);
    return action(name, p);
  };
  const h2 = render(c);
  await act(async () => sleep(10));
  expect(reads).toEqual([]);
  expect(h2.textContent).not.toContain("Loading");
});

it("renaming or deleting the open file is refused while its draft or kept edits are not settled (code review #81)", async () => {
  const sets: [string, Partial<Parameters<typeof setOpen>[1]> & object][] = [
    ["conflict", { path: "src/code.py", file: { text: "v1" }, text: "draft", saved: "v1" }],
    ["kept", { path: "src/code.py", file: { text: "v1" }, text: "changed by Claude", saved: "changed by Claude", kept: "my draft" }],
  ];
  for (const [what, stored] of sets) {
    for (const key of ["files.rename", "files.delete"]) {
      const id = `files-ai-${what}-${key}`;
      const b = fake(id, { text: "changed by Claude" });
      setOpen(id, stored as any);
      const sent: string[] = [];
      const action = b.action;
      b.action = async (name: string, p: any) => {
        sent.push(name);
        return action(name, p);
      };
      const host = render(b);
      await act(async () => sleep(10));
      const { confirm, prompt } = window;
      Object.assign(window, { confirm: () => true, prompt: () => "src/renamed.py" });
      try {
        await act(async () => (host.querySelector(`button[title="${translate("en", key)}"]`) as HTMLElement).click());
        await act(async () => sleep(10));
      } finally {
        Object.assign(window, { confirm, prompt });
      }
      expect(sent.filter((n) => n === "file.rename" || n === "file.delete")).toEqual([]);
      expect(host.textContent).toContain(what === "kept" ? "Copy or discard the kept edits of src/code.py first" : "Choose what to keep for src/code.py first");
    }
  }
  // once settled, they work as before
  const b = fake("files-aj", { text: "v1" });
  const sent: string[] = [];
  const action = b.action;
  b.action = async (name: string, p: any) => {
    sent.push(name);
    return action(name, p);
  };
  const host = render(b);
  await click(host, "code.py");
  const confirm = window.confirm;
  window.confirm = () => true;
  try {
    await act(async () => (host.querySelector(`button[title="${translate("en", "files.delete")}"]`) as HTMLElement).click());
  } finally {
    window.confirm = confirm;
  }
  expect(sent).toContain("file.delete");
});

/** Like `render`, plus a way to show the tab a new backend state (the tree changed). */
function renderLive(b: { state: any }) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const draw = () =>
    root.render(
      <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
        <FilesTab backend={{ ...(b as object), state: { ...b.state } } as unknown as Backend} landscape />
      </I18nContext.Provider>,
    );
  act(draw);
  roots.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return { host, rerender: () => act(async () => draw()) };
}

const removeFromTree = (b: { state: any }, path: string) => {
  b.state.tree = b.state.tree.filter((e: { path: string }) => e.path !== path);
};

it("a file deleted or renamed outside keeps the edits that were not written (review 2026-12-05, P1)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-gone-a", disk);
  const { host, rerender } = renderLive(b);
  await click(host, "code.py");
  b.failWrites = "disk full";
  await typeEnd(host, " my edit");
  await act(async () => sleep(600)); // the write failed: the text is only in the editor
  removeFromTree(b, "src/code.py"); // then the file was deleted (or renamed) outside the app
  await rerender();
  expect(host.querySelector(".kept-draft pre")?.textContent).toBe("v1 my edit");
  expect(host.textContent).toContain(translate("en", "files.gone", { path: "src/code.py" }));
  expect(getOpen("files-gone-a")?.kept).toBe("v1 my edit");
  await click(host, "other.py"); // leaving would drop them
  expect(host.textContent).toContain("Copy or discard the kept edits of src/code.py first");
  const confirm = window.confirm;
  window.confirm = () => true;
  try {
    await act(async () => (host.querySelector(".kept-draft button") as HTMLElement).click());
  } finally {
    window.confirm = confirm;
  }
  expect(host.querySelector(".kept-draft")).toBeNull(); // discarded: the file closes
  expect(editorText(host)).toBeNull();
  expect(getOpen("files-gone-a")).toBeNull();
});

it("typing not written yet survives a delete outside too; a clean file just closes (review 2026-12-05, P1)", async () => {
  const b = fake("files-gone-b", { text: "v1" });
  const { host, rerender } = renderLive(b);
  await click(host, "code.py");
  await typeEnd(host, "!"); // within the 400 ms before the write
  removeFromTree(b, "src/code.py");
  await rerender();
  expect(host.querySelector(".kept-draft pre")?.textContent).toBe("v1!");
  await act(async () => sleep(600));
  expect(b.writes).toEqual([]); // nothing is written back to a deleted file

  const c = fake("files-gone-c", { text: "v1" });
  const other = renderLive(c);
  await click(other.host, "code.py");
  removeFromTree(c, "src/code.py");
  await other.rerender();
  expect(other.host.querySelector(".kept-draft")).toBeNull();
  expect(editorText(other.host)).toBeNull();
  expect(getOpen("files-gone-c")).toBeNull();
});

it("a draft from before the tab closed is kept when its file is gone by now (review 2026-12-05, P1)", async () => {
  const b = fake("files-gone-d", { text: "v1" });
  setOpen("files-gone-d", { path: "src/code.py", file: { text: "v1" }, text: "typed before", saved: "v1" });
  removeFromTree(b, "src/code.py");
  const { host } = renderLive(b);
  await act(async () => sleep(10));
  expect(host.querySelector(".kept-draft pre")?.textContent).toBe("typed before");
  expect(getOpen("files-gone-d")?.kept).toBe("typed before");
});

/** The file is deleted on the local disk only: the board still has it, so its row stays as a ghost. */
const deleteLocally = (b: { state: any }, path: string) => {
  removeFromTree(b, `src/${path}`);
  b.state.board = { ...b.state.board, status: [{ path, status: "board_only" }] };
};

it("a file deleted locally but still on the board keeps the edits not written (review 2026-12-05 #2, P1)", async () => {
  const b = fake("files-ghost-a", { text: "v1" });
  const { host, rerender } = renderLive(b);
  await click(host, "code.py");
  await typeEnd(host, "!"); // within the 400 ms before the write
  deleteLocally(b, "code.py");
  await rerender();
  expect(host.querySelector(".kept-draft pre")?.textContent).toBe("v1!");
  expect(host.textContent).toContain(translate("en", "files.gone", { path: "src/code.py" }));
  await act(async () => sleep(600));
  expect(b.writes).toEqual([]); // the deleted file is not written again
  await click(host, "other.py"); // leaving would drop them
  expect(host.textContent).toContain("Copy or discard the kept edits of src/code.py first");
  expect(getOpen("files-ghost-a")?.kept).toBe("v1!");
});

it("a draft from before the tab closed is kept when only the board's copy of its file is left (review 2026-12-05 #2, P1)", async () => {
  const b = fake("files-ghost-b", { text: "v1" });
  setOpen("files-ghost-b", { path: "src/code.py", file: { text: "v1" }, text: "typed before", saved: "v1" });
  deleteLocally(b, "code.py");
  const { host } = renderLive(b);
  await act(async () => sleep(10));
  expect(host.querySelector(".kept-draft pre")?.textContent).toBe("typed before");
  await click(host, "other.py"); // the draft is not taken for saved and dropped
  expect(getOpen("files-ghost-b")?.kept).toBe("typed before");
  expect(getOpen("files-ghost-b")?.path).toBe("src/code.py");
});

it("a file deleted while its draft is being restored keeps the draft (review 2026-12-05 #2, P1)", async () => {
  const b = fake("files-ghost-c", { text: "v1" });
  let open!: () => void;
  b.readGate = new Promise<void>((r) => (open = r));
  let gone = false;
  const action = b.action;
  b.action = async (name: string, p: any) => {
    const r = await action(name, p);
    if (name === "file.read" && gone) throw new Error("not_found: src/code.py");
    return r;
  };
  setOpen("files-ghost-c", { path: "src/code.py", file: { text: "v1" }, text: "typed before", saved: "v1" });
  const { host, rerender } = renderLive(b);
  await act(async () => sleep(10)); // the restore's read is on its way
  gone = true;
  removeFromTree(b, "src/code.py");
  await rerender();
  await act(async () => (open(), sleep(10))); // then it fails: the file is gone
  expect(host.querySelector(".kept-draft pre")?.textContent).toBe("typed before");
  expect(host.textContent).toContain(translate("en", "files.gone", { path: "src/code.py" }));
  expect(host.textContent).not.toContain("not_found");
  expect(getOpen("files-ghost-c")?.kept).toBe("typed before");
});

/** The Files and Version tabs side by side on one backend; a commit records what is on disk. */
function withVersionTab(projectId: string, disk: { text: string }) {
  const b = fake(projectId, disk);
  (b.state as any).git = { status: [{ path: "src/code.py", status: "modified" }], log: [], remotes: [] };
  const commits: string[] = [];
  const commitProjects: string[] = [];
  const action = b.action;
  (b as any).action = async (name: string, p: any) => {
    // like Backend.action: a git request without a project gets the one open when it is sent
    if (name === "git.commit_push") return commits.push(disk.text), commitProjects.push(p.project ?? b.state.project.id), { hash: "h", message: "m", pushed: false };
    return action(name, p);
  };
  const host = render(b);
  const version = document.createElement("div");
  document.body.appendChild(version);
  const root = createRoot(version);
  act(() =>
    root.render(
      <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
        <VersionTab backend={b as unknown as Backend} />
      </I18nContext.Provider>,
    ),
  );
  roots.push(() => {
    act(() => root.unmount());
    version.remove();
  });
  const commit = () => act(async () => ([...version.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Commit") as HTMLElement).click());
  return { b, host, version, commits, commitProjects, commit };
}

it("a commit right after typing takes the typed text: the write goes first (review 2026-12-05 #3, P1)", async () => {
  const disk = { text: "v1" };
  const { host, commits, commit } = withVersionTab("files-commit-a", disk);
  await click(host, "code.py");
  await typeEnd(host, " new"); // within the 400 ms before the write
  await commit();
  expect(commits).toEqual(["v1 new"]);
});

it("a write that fails stops the commit (review 2026-12-05 #3, P1)", async () => {
  const disk = { text: "v1" };
  const { b, host, version, commits, commit } = withVersionTab("files-commit-b", disk);
  await click(host, "code.py");
  b.failWrites = "disk full";
  await typeEnd(host, " new");
  await commit();
  expect(commits).toEqual([]);
  expect(version.textContent).toContain(translate("en", "err.edits_not_written"));
});

it("a commit just after the Files tab closed waits for its last write (review 2026-12-05 #3, P1)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-commit-c", disk);
  (b.state as any).git = { status: [{ path: "src/code.py", status: "modified" }], log: [], remotes: [] };
  const commits: string[] = [];
  const action = b.action;
  (b as any).action = async (name: string, p: any) => {
    if (name === "git.commit_push") return commits.push(disk.text), { hash: "h", message: "m", pushed: false };
    return action(name, p);
  };
  const files = document.createElement("div");
  document.body.appendChild(files);
  const filesRoot = createRoot(files);
  act(() =>
    filesRoot.render(
      <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
        <FilesTab backend={b as unknown as Backend} landscape />
      </I18nContext.Provider>,
    ),
  );
  await click(files, "code.py");
  await typeEnd(files, " new");
  b.holdWrites = true; // the last write takes its time
  act(() => filesRoot.unmount()); // the tab closes: its last write starts
  files.remove();
  const version = document.createElement("div");
  document.body.appendChild(version);
  const root = createRoot(version);
  act(() =>
    root.render(
      <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
        <VersionTab backend={b as unknown as Backend} />
      </I18nContext.Provider>,
    ),
  );
  roots.push(() => {
    act(() => root.unmount());
    version.remove();
  });
  const clicked = act(async () => ([...version.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Commit") as HTMLElement).click());
  await act(async () => sleep(20));
  expect(commits).toEqual([]); // still waiting for the write
  b.release();
  await clicked;
  await act(async () => sleep(10));
  expect(commits).toEqual(["v1 new"]);
});

it("a commit names the project it was asked for, also when another one opened while it waited (review 2026-12-05 #4, P1)", async () => {
  const disk = { text: "v1" };
  const { b, host, commitProjects, commit } = withVersionTab("files-commit-d", disk);
  await click(host, "code.py");
  b.holdWrites = true;
  await typeEnd(host, " new");
  const clicked = commit(); // waits for the write
  await act(async () => sleep(450));
  b.state.project.id = "another-project"; // opened meanwhile
  b.release();
  await clicked;
  await act(async () => sleep(10));
  expect(commitProjects).toEqual(["files-commit-d"]); // the backend refuses it: project_changed
});

it("a last write that failed after the Files tab closed keeps refusing commits until the tab writes it (review 2026-12-05 #4, P2)", async () => {
  const disk = { text: "v1" };
  const b = fake("files-commit-e", disk);
  (b.state as any).git = { status: [{ path: "src/code.py", status: "modified" }], log: [], remotes: [] };
  const commits: string[] = [];
  const action = b.action;
  (b as any).action = async (name: string, p: any) => {
    if (name === "git.commit_push") return commits.push(disk.text), { hash: "h", message: "m", pushed: false };
    return action(name, p);
  };
  const mount = (el: () => any) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
          {el()}
        </I18nContext.Provider>,
      ),
    );
    const close = () => {
      act(() => root.unmount());
      host.remove();
    };
    return { host, close };
  };
  const files = mount(() => <FilesTab backend={b as unknown as Backend} landscape />);
  await click(files.host, "code.py");
  await typeEnd(files.host, " new");
  b.failWrites = "disk full";
  files.close(); // its last write fails
  await act(async () => sleep(600));
  const version = mount(() => <VersionTab backend={b as unknown as Backend} />);
  roots.push(version.close);
  const commitNow = () => act(async () => ([...version.host.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Commit") as HTMLElement).click());
  await commitNow();
  await commitNow(); // still refused later on: nothing retried it
  expect(commits).toEqual([]);
  expect(version.host.textContent).toContain(translate("en", "err.edits_not_written"));
  b.failWrites = null;
  const again = mount(() => <FilesTab backend={b as unknown as Backend} landscape />); // the tab writes the draft
  roots.push(again.close);
  await act(async () => sleep(50));
  await commitNow();
  expect(commits).toEqual(["v1 new"]);
});

for (const how of ["its read fails", "the file changed outside"] as const) {
  it(`a draft not written when the Files tab opens again (${how}) still refuses commits (review 2026-12-05 #5, P2)`, async () => {
    const disk = { text: "v1" };
    const pid = `files-commit-f-${how.length}`;
    const b = fake(pid, disk);
    (b.state as any).git = { status: [{ path: "src/code.py", status: "modified" }], log: [], remotes: [] };
    const commits: string[] = [];
    let failReads = false;
    const action = b.action;
    (b as any).action = async (name: string, p: any) => {
      if (name === "git.commit_push") return commits.push(disk.text), { hash: "h", message: "m", pushed: false };
      if (name === "file.read" && failReads) throw new Error("io_error: busy");
      return action(name, p);
    };
    const mount = (el: () => any) => {
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      act(() =>
        root.render(
          <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
            {el()}
          </I18nContext.Provider>,
        ),
      );
      const close = () => {
        act(() => root.unmount());
        host.remove();
      };
      return { host, close };
    };
    const files = mount(() => <FilesTab backend={b as unknown as Backend} landscape />);
    await click(files.host, "code.py");
    await typeEnd(files.host, " new");
    b.failWrites = "disk full";
    files.close(); // its last write fails: a draft
    await act(async () => sleep(600));
    b.failWrites = null;
    if (how === "its read fails") failReads = true;
    else disk.text = "changed outside";
    const again = mount(() => <FilesTab backend={b as unknown as Backend} landscape />);
    await act(async () => sleep(50));
    const version = mount(() => <VersionTab backend={b as unknown as Backend} />);
    roots.push(version.close);
    const commitNow = () => act(async () => ([...version.host.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Commit") as HTMLElement).click());
    await commitNow();
    expect(commits).toEqual([]);
    expect(version.host.textContent).toContain(translate("en", "err.edits_not_written"));
    expect(getOpen(pid)?.text).toBe("v1 new"); // the draft is still there
    // closed again with the draft still unsettled: commits stay refused (review 2026-12-05 #6, P2)
    again.close();
    await act(async () => sleep(50));
    await commitNow();
    expect(commits).toEqual([]);
    expect(getOpen(pid)?.text).toBe("v1 new");
  });
}

it("once the draft is settled (here: the disk version chosen) the commit goes ahead (review 2026-12-05 #5, P2)", async () => {
  setOpen("files-commit-g", { path: "src/code.py", file: { text: "v1" }, text: "typed before", saved: "v0" }); // typed over v0
  const { host, commits, commit } = withVersionTab("files-commit-g", { text: "v1" });
  await act(async () => sleep(50));
  await commit(); // in conflict: refused
  expect(commits).toEqual([]);
  await click(host, "code.py"); // opening the file again takes the disk version
  await commit();
  expect(commits).toEqual(["v1"]);
});

for (const [outcome, expected] of [
  ["written over its base", ["typed before"]],
  ["in conflict: the file changed outside", []],
  ["kept: the file is binary now", []],
] as const) {
  it(`a tab closed while its draft is restored: the commit follows the restore (${outcome})`, async () => {
    const disk = { text: "v1" };
    const pid = `files-commit-h-${outcome.length}`;
    const b = fake(pid, disk);
    (b.state as any).git = { status: [{ path: "src/code.py", status: "modified" }], log: [], remotes: [] };
    const commits: string[] = [];
    const action = b.action;
    (b as any).action = async (name: string, p: any) => {
      if (name === "git.commit_push") return commits.push(disk.text), { hash: "h", message: "m", pushed: false };
      return action(name, p);
    };
    let open!: () => void;
    b.readGate = new Promise<void>((r) => (open = r));
    setOpen(pid, { path: "src/code.py", file: { text: "v1" }, text: "typed before", saved: "v1" });
    const mount = (el: () => any) => {
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      act(() =>
        root.render(
          <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
            {el()}
          </I18nContext.Provider>,
        ),
      );
      return () => {
        act(() => root.unmount());
        host.remove();
      };
    };
    const closeFiles = mount(() => <FilesTab backend={b as unknown as Backend} landscape />);
    await act(async () => sleep(10)); // its restore reads the disk
    closeFiles(); // closed before the disk answered
    if (outcome.startsWith("in conflict")) disk.text = "changed outside";
    if (outcome.startsWith("kept")) b.binary = true;
    roots.push(mount(() => <VersionTab backend={b as unknown as Backend} />));
    open(); // the disk answers now
    const commitNow = () =>
      act(async () => ([...document.querySelectorAll(".version button")].find((x) => x.textContent?.trim() === "Commit") as HTMLElement).click());
    await commitNow();
    await act(async () => sleep(10));
    expect(commits).toEqual(expected);
    if (!expected.length) expect(document.body.textContent).toContain(translate("en", "err.edits_not_written"));
  });
}

it("a tab opened again while the closed tab still restores its draft reads the file only once that draft is written: its later edits stay (review 2026-12-06 #1)", async () => {
  const disk = { text: "v1" };
  const pid = "files-restore-late";
  const b = fake(pid, disk);
  let open!: () => void;
  b.readGate = new Promise<void>((r) => (open = r));
  setOpen(pid, { path: "src/code.py", file: { text: "v1" }, text: "old draft", saved: "v1" });
  const mount = () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
          <FilesTab backend={b as unknown as Backend} landscape />
        </I18nContext.Provider>,
      ),
    );
    return {
      host,
      close: () => {
        act(() => root.unmount());
        host.remove();
      },
    };
  };
  const first = mount();
  await act(async () => sleep(10)); // its restore reads the disk
  first.close(); // closed before the disk answered
  b.readGate = null;
  open(); // the disk answers the closed tab now
  await act(async () => sleep(10));
  const again = mount(); // opened again at once
  await act(async () => sleep(20));
  expect(editorText(again.host)).toBe("old draft");
  await typeEnd(again.host, " NEW");
  again.close(); // writes the new edits now
  await act(async () => sleep(600)); // longer than the autosave delay
  expect(disk.text).toBe("old draft NEW");
  expect(b.writes.at(-1)).toBe("old draft NEW");
  const third = mount();
  await act(async () => sleep(20));
  expect(editorText(third.host)).toBe("old draft NEW");
  third.close();
});

it("a tab opened again while the closed tab's last write is on its way reads the file after it: its later edits stay (review 2026-12-06 #1)", async () => {
  const disk = { text: "v1" };
  const pid = "files-close-late";
  const b = fake(pid, disk);
  const action = b.action;
  let first = true;
  (b as any).action = async (name: string, p: any) => {
    if (name === "file.write" && first) {
      first = false;
      await sleep(300); // the closing write is slow
    }
    return action(name, p);
  };
  const mount = () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
          <FilesTab backend={b as unknown as Backend} landscape />
        </I18nContext.Provider>,
      ),
    );
    return {
      host,
      close: () => {
        act(() => root.unmount());
        host.remove();
      },
    };
  };
  const a = mount();
  await act(async () => ([...a.host.querySelectorAll(".tree-name")].find((x) => x.textContent?.includes("code.py")) as HTMLElement).click());
  await typeEnd(a.host, " A");
  a.close(); // its write starts and takes a while
  const again = mount();
  for (let i = 0; i < 100 && editorText(again.host) !== "v1 A"; i++) await act(async () => sleep(10));
  expect(editorText(again.host)).toBe("v1 A");
  await typeEnd(again.host, " NEW");
  again.close();
  await act(async () => sleep(600));
  expect(disk.text).toBe("v1 A NEW");
  const third = mount();
  await act(async () => sleep(20));
  expect(editorText(third.host)).toBe("v1 A NEW");
  third.close();
});

for (const [when, strict] of [
  ["after the failed delete", false],
  ["while the delete is on its way", false],
  // StrictMode runs the tab's cleanup once after mounting: the tab is still open (review 2026-12-07 #2)
  ["after the failed delete", true],
  ["while the delete is on its way", true],
] as const) {
  it(`a delete that fails keeps writing the file: typing ${when} is written${strict ? " (StrictMode)" : ""} (review 2026-12-06 round 3 #2)`, async () => {
    const disk = { text: "v1" };
    const b = fake(`files-del-fail-${when.length}-${strict}`, disk);
    let fail!: () => void;
    const action = b.action;
    b.action = async (name: string, p: any) => {
      if (name === "file.delete") {
        await new Promise<void>((r) => (fail = r));
        throw new Error("PermissionError: read-only");
      }
      return action(name, p);
    };
    const host = render(b, true, strict);
    await click(host, "code.py");
    const confirm = window.confirm;
    window.confirm = () => true;
    try {
      await act(async () => (host.querySelector(`button[title="${translate("en", "files.delete")}"]`) as HTMLElement).click());
    } finally {
      window.confirm = confirm;
    }
    await act(async () => sleep(10));
    if (when.startsWith("while")) await typeEnd(host, " NEW");
    await act(async () => fail());
    await act(async () => sleep(10));
    if (when.startsWith("after")) await typeEnd(host, " NEW");
    await act(async () => sleep(500)); // longer than the autosave delay
    expect(disk.text).toBe("v1 NEW");
    await click(host, "other.py");
    await click(host, "code.py");
    expect(editorText(host)).toBe("v1 NEW");
  });
}

/** A tab whose delete is on its way: typing, closing it, and a delete that fails later. */
function deleteSetup(id: string) {
  const disk = { text: "v1" };
  const b = fake(id, disk);
  let settle!: (ok: boolean) => void;
  const action = b.action;
  b.action = async (name: string, p: any) => {
    if (name === "file.delete") {
      if (!(await new Promise<boolean>((r) => (settle = r)))) throw new Error("PermissionError: read-only");
      b.state.tree = b.state.tree.filter((e: { path: string }) => e.path !== p.path);
      return {};
    }
    return action(name, p);
  };
  const mount = () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
          <FilesTab backend={b as unknown as Backend} landscape />
        </I18nContext.Provider>,
      ),
    );
    return {
      host,
      close: () => {
        act(() => root.unmount());
        host.remove();
      },
    };
  };
  /** Opens code.py, deletes it, types " old" while the delete is on its way, closes the tab. */
  const typeAndClose = async () => {
    const first = mount();
    await click(first.host, "code.py");
    const confirm = window.confirm;
    window.confirm = () => true;
    try {
      await act(async () => (first.host.querySelector(`button[title="${translate("en", "files.delete")}"]`) as HTMLElement).click());
    } finally {
      window.confirm = confirm;
    }
    await act(async () => sleep(10));
    await typeEnd(first.host, " old");
    first.close();
  };
  return { disk, b, mount, typeAndClose, fail: () => act(async () => settle(false)), succeed: () => act(async () => settle(true)) };
}

it("typing while a delete is on its way survives closing the tab: a delete that fails gives it back (review 2026-12-07 #1)", async () => {
  const { disk, b, mount, typeAndClose, fail } = deleteSetup("files-del-closed");
  await typeAndClose();
  await fail();
  await act(async () => sleep(500));
  expect(disk.text).toBe("v1"); // the closed tab writes nothing
  expect(b.writes).toEqual([]);
  // not on disk yet: a commit is refused until a Files tab takes the draft over
  await expect(settleWrites("files-del-closed")).rejects.toThrow(/code\.py/);
  const again = mount();
  for (let i = 0; i < 50 && editorText(again.host) !== "v1 old"; i++) await act(async () => sleep(10));
  expect(editorText(again.host)).toBe("v1 old");
  await act(async () => sleep(500));
  expect(disk.text).toBe("v1 old"); // written over the version it was typed on
  await settleWrites("files-del-closed");
  again.close();
});

it("typing while a delete is on its way that succeeds after the tab closed is kept to copy (review 2026-12-07 #1)", async () => {
  const { b, mount, typeAndClose, succeed } = deleteSetup("files-del-gone");
  await typeAndClose();
  await succeed();
  const again = mount();
  await act(async () => sleep(50));
  expect(again.host.querySelector(".kept-draft pre")?.textContent).toBe("v1 old");
  expect(again.host.textContent).toContain(translate("en", "files.gone", { path: "src/code.py" }));
  expect(b.writes).toEqual([]); // the deleted file is not brought back
  again.close();
});

it("a tab opened again while the closed tab's delete is on its way waits for it; the old tab writes nothing (review 2026-12-06 round 4 #1, 2026-12-07 #1)", async () => {
  const { disk, b, mount, typeAndClose, fail } = deleteSetup("files-del-late");
  await typeAndClose();
  const again = mount();
  await act(async () => sleep(500));
  expect(editorText(again.host)).toBeNull(); // nothing read or written while the delete is on its way
  expect(b.writes).toEqual([]);
  await fail(); // the old delete fails now
  for (let i = 0; i < 50 && editorText(again.host) !== "v1 old"; i++) await act(async () => sleep(10));
  expect(editorText(again.host)).toBe("v1 old");
  await typeEnd(again.host, " NEW");
  await act(async () => sleep(600));
  expect(disk.text).toBe("v1 old NEW");
  expect(b.writes).toEqual(["v1 old NEW"]); // only the open tab writes
  again.close();
});

for (const strict of [false, true]) {
  it(`a draft from before is restored and written${strict ? " under StrictMode" : ""} (review 2026-12-07 round 2 #2)`, async () => {
    const pid = `files-restore-strict-${strict}`;
    const disk = { text: "v1" };
    const b = fake(pid, disk);
    setOpen(pid, { path: "src/code.py", file: { text: "v1" }, text: "unwritten draft", saved: "v1" });
    const host = render(b, true, strict);
    await act(async () => sleep(650));
    expect(editorText(host)).toBe("unwritten draft");
    expect(disk.text).toBe("unwritten draft");
    await settleWrites(pid);
  });
}
