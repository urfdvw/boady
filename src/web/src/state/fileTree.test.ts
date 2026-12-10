import { describe, expect, it } from "vitest";
import { fileRow, mergeTree, rowKey, srcRel, visibleRows } from "./fileTree";

describe("Files tab tree (D49)", () => {
  const tree = [
    { path: "README.md", dir: false, size: 3 },
    { path: "src", dir: true },
    { path: "src/lib", dir: true },
    { path: "src/lib/a.py", dir: false, size: 1 },
    { path: "src/code.py", dir: false, size: 5 },
    { path: "src/new.py", dir: false, size: 1 },
  ];
  const board = [
    { path: "code.py", status: "modified" as const },
    { path: "new.py", status: "local_only" as const },
    { path: "data/log.txt", status: "board_only" as const },
    { path: "lib/b.py", status: "board_only" as const },
  ];

  it("marks unsaved files A / D / M and adds the board's files as ghosts", () => {
    const rows = mergeTree(tree, board);
    const by = Object.fromEntries(rows.map((r) => [r.path, r]));
    expect(by["src/code.py"].mark).toBe("M");
    expect(by["src/new.py"].mark).toBe("A");
    expect(by["src/data/log.txt"]).toMatchObject({ mark: "D", ghost: true, dir: false });
    expect(by["src/data"]).toMatchObject({ dir: true, ghost: true, unsavedInside: true });
    expect(by["src/lib/b.py"]).toMatchObject({ mark: "D", ghost: true });
    expect(by["src/lib"].ghost).toBeUndefined(); // exists locally
    expect(by["src/lib/a.py"].mark).toBeUndefined();
    expect(by["README.md"].mark).toBeUndefined(); // only src/ is marked
    expect(by["src"].unsavedInside).toBe(true);
  });

  it("sorts directories first per level, then by name", () => {
    expect(mergeTree(tree, board).map((r) => r.path)).toEqual([
      "src",
      "src/data",
      "src/data/log.txt",
      "src/lib",
      "src/lib/a.py",
      "src/lib/b.py",
      "src/code.py",
      "src/new.py",
      "README.md",
    ]);
  });

  it("hides rows below a collapsed directory", () => {
    const rows = visibleRows(mergeTree(tree, board), new Set(["src/lib", "src/data"]));
    expect(rows.map((r) => r.path)).not.toContain("src/lib/a.py");
    expect(rows.map((r) => r.path)).toContain("src/lib");
  });

  it("a board file named like a local folder (and the reverse) keeps its own row (code review #58)", () => {
    const local = [
      { path: "src", dir: true },
      { path: "src/lib", dir: true },
      { path: "src/lib/helper.py", dir: false, size: 1 },
      { path: "src/data", dir: false, size: 1 },
    ];
    const swap = [
      { path: "lib", status: "board_only" as const },
      { path: "lib/helper.py", status: "local_only" as const },
      { path: "data", status: "local_only" as const },
      { path: "data/log.txt", status: "board_only" as const },
    ];
    const rows = mergeTree(local, swap);
    expect(rows.map((r) => [r.path, r.dir, r.mark ?? "", !!r.ghost])).toEqual([
      ["src", true, "", false],
      ["src/data", true, "", true], // the board's folder, before the local file of that name
      ["src/data/log.txt", false, "D", true],
      ["src/lib", true, "", false],
      ["src/lib/helper.py", false, "A", false],
      ["src/data", false, "A", false],
      ["src/lib", false, "D", true], // the board's file: marked, and chosen on its own
    ]);
    expect(new Set(rows.map(rowKey)).size).toBe(rows.length);
    expect(rows.filter((r) => r.dir && r.path === "src/data")[0].unsavedInside).toBe(true);
    expect(fileRow(rows, "src/lib")).toMatchObject({ dir: false, ghost: true, mark: "D" });
    // collapsing the local folder keeps the board's file of that name visible
    expect(visibleRows(rows, new Set(["src/lib"])).filter((r) => r.path === "src/lib")).toHaveLength(2);
  });

  it("maps paths to src-relative ones", () => {
    expect(srcRel("src/a/b.py")).toBe("a/b.py");
    expect(srcRel("README.md")).toBeNull();
  });
});
