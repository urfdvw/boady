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
}

export const SRC = "src/";

export const MARKS: Record<BoardEntry["status"], Mark> = { local_only: "A", board_only: "D", modified: "M" };

/** "src/a/b.py" -> "a/b.py" (board entries are src-relative); null outside src/. */
export const srcRel = (path: string): string | null => (path.startsWith(SRC) ? path.slice(SRC.length) : null);

/** Directories first per level, then by name ignoring case (as the backend's files.tree). */
export function compareRows(a: Row, b: Row): number {
  const pa = a.path.split("/");
  const pb = b.path.split("/");
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue;
    const da = i < pa.length - 1 || a.dir;
    const db = i < pb.length - 1 || b.dir;
    if (da !== db) return da ? -1 : 1;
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
  for (const [path, s] of status) {
    const have = rows.get(path);
    if (have && !have.dir) continue;
    if (have?.dir) continue; // a local directory where the board has a file: the D shows on save results
    rows.set(path, { path, dir: false, mark: MARKS[s], ghost: true });
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join("/");
      if (!rows.has(d)) rows.set(d, { path: d, dir: true, ghost: true });
    }
  }
  for (const path of status.keys()) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const r = rows.get(parts.slice(0, i).join("/"));
      if (r?.dir) r.unsavedInside = true;
    }
  }
  return [...rows.values()].sort(compareRows);
}

/** Rows below a collapsed directory are hidden. */
export function visibleRows(rows: Row[], collapsed: Set<string>): Row[] {
  return rows.filter((r) => {
    const parts = r.path.split("/");
    for (let i = 1; i < parts.length; i++) if (collapsed.has(parts.slice(0, i).join("/"))) return false;
    return true;
  });
}
