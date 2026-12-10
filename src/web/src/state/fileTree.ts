/**
 * The Files tab's tree (D49): the local git tree plus the files only the board has
 * (shown as ghost entries), each unsaved file marked green A (only local: saving
 * writes it to the board), red D (only on the board: saving deletes it there) or
 * yellow M (both, different). Only ``src/`` is marked. Pure logic, no DOM.
 */
import type { BoardEntry, TreeEntry } from "../backend";

export type Mark = "A" | "D" | "M";

export interface Row {
  path: string; // project-relative, e.g. "src/code.py"
  dir: boolean;
  size?: number;
  mark?: Mark;
  /** only on the board (not on disk): no editor, only its diff */
  ghost?: boolean;
  /** a directory holding unsaved files */
  unsavedInside?: boolean;
  /** set when a board entry shares its path with a local entry of the other kind (a board
   *  file `lib` where local has a folder `lib/`, or the reverse): the row's own key */
  key?: string;
}

/** The key of a row (its path, unless it shares the path with another row). */
export const rowKey = (r: Row): string => r.key ?? r.path;
const SHADOW = "\u0000board";

export const SRC = "src/";

export const MARKS: Record<BoardEntry["status"], Mark> = { local_only: "A", board_only: "D", modified: "M" };

/** "src/a/b.py" -> "a/b.py" (board entries are src-relative); null outside src/. */
export const srcRel = (path: string): string | null => (path.startsWith(SRC) ? path.slice(SRC.length) : null);

/** Directories first per level, then by name ignoring case (as the backend's files.tree). */
export function compareRows(a: Row, b: Row): number {
  const pa = a.path.split("/");
  const pb = b.path.split("/");
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const da = i < pa.length - 1 || a.dir;
    const db = i < pb.length - 1 || b.dir;
    // a folder and a file of the same name: the folder (and what is in it) first
    if (da !== db) return da ? -1 : 1;
    if (pa[i] === pb[i]) continue;
    const la = pa[i].toLowerCase();
    const lb = pb[i].toLowerCase();
    if (la !== lb) return la < lb ? -1 : 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return pa.length - pb.length;
}

export function mergeTree(tree: TreeEntry[], board: BoardEntry[]): Row[] {
  const status = new Map(board.map((e) => [SRC + e.path, e.status]));
  const rows = new Map<string, Row>();
  for (const e of tree) {
    const s = e.dir ? undefined : status.get(e.path);
    rows.set(e.path, { path: e.path, dir: e.dir, ...(e.size !== undefined ? { size: e.size } : {}), ...(s ? { mark: MARKS[s] } : {}) });
  }
  // the folder row at ``d``: the local one, or the board's next to a local file of that name
  const dirAt = (d: string): Row | undefined => (rows.get(d)?.dir ? rows.get(d) : rows.get(d + SHADOW));
  for (const [path, s] of status) {
    const have = rows.get(path);
    if (have && !have.dir) continue;
    // a local folder where the board has a file: the board's file gets its own row, so it
    // is marked and can be chosen on its own (code review #58)
    if (have?.dir) rows.set(path + SHADOW, { path, dir: false, mark: MARKS[s], ghost: true, key: path + SHADOW });
    else rows.set(path, { path, dir: false, mark: MARKS[s], ghost: true });
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join("/");
      if (dirAt(d)) continue;
      if (rows.has(d)) rows.set(d + SHADOW, { path: d, dir: true, ghost: true, key: d + SHADOW }); // local file, board folder
      else rows.set(d, { path: d, dir: true, ghost: true });
    }
  }
  for (const path of status.keys()) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const r = dirAt(parts.slice(0, i).join("/"));
      if (r) r.unsavedInside = true;
    }
  }
  return [...rows.values()].sort(compareRows);
}

/** The row of an open file: never the folder that shares its path. */
export const fileRow = (rows: Row[], path: string | null): Row | undefined =>
  path === null ? undefined : rows.find((r) => r.path === path && !r.dir);

/** Rows below a collapsed directory are hidden. */
export function visibleRows(rows: Row[], collapsed: Set<string>): Row[] {
  return rows.filter((r) => {
    const parts = r.path.split("/");
    for (let i = 1; i < parts.length; i++) if (collapsed.has(parts.slice(0, i).join("/"))) return false;
    return true;
  });
}
