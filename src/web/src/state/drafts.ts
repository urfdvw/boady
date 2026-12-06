/**
 * The Files tab's open file and unsaved text live here, outside React, so
 * closing the tab (only open tabs are mounted) or switching projects never
 * drops an edit. One entry per project.
 */
export interface OpenFile {
  path: string;
  /** gone: the file was deleted or renamed outside while its edits were kept */
  file: { text?: string; binary?: boolean; size?: number; gone?: boolean };
  text: string; // editor content
  saved: string; // content on disk when last read or saved
  /** edits that could not be written because the file is no longer text on disk: kept
   *  for the user to copy until they discard them (code review #73) */
  kept?: string;
}

const store = new Map<string, OpenFile | null>();

export const getOpen = (projectId: string | undefined): OpenFile | null => (projectId ? (store.get(projectId) ?? null) : null);

export function setOpen(projectId: string | undefined, f: OpenFile | null): void {
  if (projectId) store.set(projectId, f);
}

export const isDirty = (f: OpenFile | null): boolean =>
  !!f && (f.kept !== undefined || (f.file.text !== undefined && f.text !== f.saved));

export const hasUnsaved = (): boolean => [...store.values()].some(isDirty);

/** Per project, what brings its typed edits to disk (the Files tab's autosave, also the last
 *  write after the tab closed): work that takes the files as they are on disk (a commit)
 *  waits for them (review 2026-12-05 #3, P1). */
const writers = new Map<string, Set<() => Promise<void>>>();

export function addWriter(projectId: string | undefined, settle: () => Promise<void>): () => void {
  if (!projectId) return () => {};
  let set = writers.get(projectId);
  if (!set) writers.set(projectId, (set = new Set()));
  set.add(settle);
  return () => set.delete(settle);
}

/** The last write of a closed Files tab, per project: it keeps a commit waiting, and once
 *  it failed keeps refusing commits (its text is a draft, not on disk), until the Files tab
 *  opens again and takes the draft over (review 2026-12-05 #4, P2). */
const leftovers = new Map<string, () => Promise<void>>();

export function setLeftover(projectId: string | undefined, settle: (() => Promise<void>) | null): void {
  if (!projectId) return;
  if (settle) leftovers.set(projectId, settle);
  else leftovers.delete(projectId);
}

export const leftover = (projectId: string | undefined) => leftovers.get(projectId ?? "");

/** Every edit of the project is on disk, or this throws ``edits_not_written``. */
export async function settleWrites(projectId: string | undefined): Promise<void> {
  const last = leftover(projectId);
  for (const settle of [...(writers.get(projectId ?? "") ?? []), ...(last ? [last] : [])]) {
    try {
      await settle();
    } catch (e: any) {
      throw new Error(`edits_not_written: ${e?.message || e}`);
    }
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (e) => {
    if (hasUnsaved()) e.preventDefault();
  });
}

/** What the editor looked like when a file read was sent. */
export interface ReadTicket {
  seq: number; // increases with every read; only the newest may apply
  path: string;
  text: string; // editor text at request time
  opening: boolean; // user clicked a file (vs. background reload of the open one)
}

/**
 * Whether a read answer may replace the editor content. A late answer must
 * never overwrite typing: it applies only if no newer read started, the
 * editor text did not change since the request, and (for a background
 * reload) the same file is still open and has no unsaved edits.
 */
export function readApplies(
  ticket: ReadTicket,
  now: { seq: number; path: string | null; text: string; saved: string },
): boolean {
  if (ticket.seq !== now.seq || ticket.text !== now.text) return false;
  return ticket.opening || (now.path === ticket.path && now.text === now.saved);
}
