import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutoSaver } from "./autosave";
import { minimalChange } from "../components/CodeEditor";

describe("seamless editing (D49)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const make = (initial = "v0") => {
    const writes: string[] = [];
    let release: () => void = () => {};
    let hold = false;
    const s = new AutoSaver(
      async (t) => {
        writes.push(t);
        if (hold) await new Promise<void>((r) => (release = r));
      },
      initial,
      400,
    );
    return { s, writes, holdWrites: () => (hold = true), release: () => release() };
  };

  it("writes 400 ms after the last keystroke, once", async () => {
    const { s, writes } = make();
    s.edit("v1");
    await vi.advanceTimersByTimeAsync(300);
    s.edit("v12");
    await vi.advanceTimersByTimeAsync(300);
    expect(writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(150);
    expect(writes).toEqual(["v12"]);
    expect(s.dirty).toBe(false);
    expect(s.written).toBe("v12");
  });

  it("ignores the echo of its own write; shows other changes", async () => {
    const { s } = make();
    s.edit("mine");
    await vi.advanceTimersByTimeAsync(400);
    expect(s.onDisk("mine")).toBe("echo");
    expect(s.onDisk("claude's")).toBe("replace");
    expect(s.written).toBe("claude's");
  });

  it("keeps unwritten typing: the editor's write lands last", async () => {
    const { s, writes } = make();
    s.edit("typing");
    expect(s.onDisk("claude's")).toBe("keep");
    await vi.advanceTimersByTimeAsync(400);
    expect(writes).toEqual(["typing"]);
  });

  it("an in-flight write's echo is not taken for a change", async () => {
    const { s, holdWrites, release } = make();
    holdWrites();
    s.edit("slow");
    await vi.advanceTimersByTimeAsync(400);
    expect(s.dirty).toBe(true);
    expect(s.onDisk("slow")).toBe("echo");
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.dirty).toBe(false);
  });

  it("flush writes right away (tab closed); typing back to the disk content writes nothing", async () => {
    const { s, writes } = make("same");
    s.edit("x");
    s.edit("same");
    await vi.advanceTimersByTimeAsync(500);
    expect(writes).toEqual([]);
    s.edit("now");
    await s.flush();
    expect(writes).toEqual(["now"]);
  });

  it("settle reports a failed write and waits for one on its way (code review #60)", async () => {
    let fail = true;
    const writes: string[] = [];
    const s = new AutoSaver(async (t) => {
      writes.push(t);
      if (fail) throw new Error("disk full");
    }, "a", 400);
    s.edit("b");
    await expect(s.settle()).rejects.toThrow("disk full");
    expect(s.dirty).toBe(true);
    fail = false;
    await s.settle();
    expect(s.written).toBe("b");
    // an autosave on its way: settle waits for it, and reports its failure
    let release: () => void = () => {};
    let calls = 0;
    const slow = new AutoSaver(
      () => (calls++ === 0 ? new Promise<void>((_, rej) => (release = () => rej(new Error("project_changed")))) : Promise.reject(new Error("project_changed"))),
      "a",
      400,
    );
    slow.edit("x");
    await vi.advanceTimersByTimeAsync(400);
    const settled = slow.settle();
    release();
    await expect(settled).rejects.toThrow("project_changed");
    expect(calls).toBe(2); // settle tried the pending text once more
  });

  it("one write at a time: an older write never lands or is retried after a newer one (code review #66)", async () => {
    const writes: string[] = [];
    const disk: string[] = [];
    const held: { text: string; done: (ok: boolean) => void }[] = [];
    const s = new AutoSaver(
      (t) =>
        new Promise<void>((res, rej) => {
          writes.push(t);
          held.push({ text: t, done: (ok) => (ok ? (disk.push(t), res()) : rej(new Error("disk full"))) });
        }),
      "v0",
      400,
    );
    s.edit("old");
    await vi.advanceTimersByTimeAsync(400);
    s.edit("new");
    await vi.advanceTimersByTimeAsync(400);
    expect(writes).toEqual(["old"]); // "new" waits for "old"
    held[0].done(false); // the older write fails: the newer text is written, not the older
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toEqual(["old", "new"]);
    held[1].done(true);
    await s.settle();
    expect(disk).toEqual(["new"]);
    expect(s.written).toBe("new");
    expect(writes).toEqual(["old", "new"]);
  });

  it("a failed write stays pending and reports the error", async () => {
    const s = new AutoSaver(async () => Promise.reject(new Error("disk full")), "a", 400);
    s.edit("b");
    await vi.advanceTimersByTimeAsync(400);
    expect(s.error).toBe("disk full");
    expect(s.dirty).toBe(true);
  });
});

describe("editor updates keep the cursor (D49)", () => {
  it("replace only the part that differs", () => {
    expect(minimalChange("print(1)\nx = 2\n", "print(1)\nx = 3\n")).toEqual({ from: 13, to: 14, insert: "3" });
    expect(minimalChange("abc", "abc")).toEqual({ from: 3, to: 3, insert: "" });
    expect(minimalChange("", "new")).toEqual({ from: 0, to: 0, insert: "new" });
    expect(minimalChange("aaa", "aa")).toEqual({ from: 2, to: 3, insert: "" });
  });
});
