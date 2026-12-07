import { ArrowLeft, ChevronDown, ChevronRight, File, FilePlus, Folder, FolderPlus, GitCompare, Pencil, RefreshCw, Trash2, Undo2, Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Backend } from "../backend";
import { CodeEditor } from "../components/CodeEditor";
import { DiffView } from "../components/DiffView";
import { translateError, useI18n } from "../i18n";
import { AutoSaver } from "../state/autosave";
import { addWriter, getOpen, leftover, readApplies, setLeftover, setOpen, type OpenFile, type ReadTicket } from "../state/drafts";
import { fileRow, mergeTree, rowKey, srcRel, SRC, visibleRows, type Mark } from "../state/fileTree";

const MARK_CLASS: Record<Mark, string> = { A: "mark-a", D: "mark-d", M: "mark-m" };

/**
 * Files tab (D49): the local git, edited seamlessly (written 400 ms after the last
 * keystroke), and the files that differ from the board's mirror, saved to the board
 * or discarded per file, several at once or all.
 */
export function FilesTab({ backend, landscape }: { backend: Backend; landscape: boolean }) {
  const { t, lang } = useI18n();
  const st = backend.state;
  // the project this tab was opened for (App mounts a new tab for another project); requests
  // that waited (#74) or were flushed late (#25) still name it
  const projectId = useRef(st?.project?.id).current;
  const board = st?.board;
  const unsaved = board?.status ?? [];
  const rows = useMemo(() => mergeTree(st?.tree ?? [], unsaved), [st?.tree, unsaved]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const restored = getOpen(projectId);
  const [path, setPath] = useState<string | null>(restored?.path ?? null);
  const [file, setFile] = useState<OpenFile["file"] | null>(restored?.file ?? null);
  const [text, setText] = useState(restored?.text ?? "");
  const [showDiff, setShowDiff] = useState(false);
  const [diff, setDiff] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [, setTick] = useState(0);
  const saver = useRef<AutoSaver | null>(null);
  // latest editor state for async answers (closures would see stale values)
  const live = useRef({ seq: 0, path, text, saved: restored?.saved ?? "", binary: false });

  const row = fileRow(rows, path);
  const ghost = !!row?.ghost;
  // a local file shown as binary (not a board-only ghost)
  live.current = { ...live.current, path, text, saved: saver.current?.written ?? live.current.saved, binary: !!file?.binary && !ghost };
  const rel = path ? srcRel(path) : null;
  const entry = rel !== null ? unsaved.find((e) => e.path === rel) : undefined;

  /** Every request names the project this tab was opened for, not the one open when it is
   *  sent: a write flushed after a switch (code review #25), or a Save or a read that waited
   *  for a draft meanwhile (#74), is refused by the backend (project_changed) instead of
   *  acting on the new project. */
  const call = <T = any,>(action: string, params: object = {}) => backend.action<T>(action, { ...params, ...(projectId ? { project: projectId } : {}) });

  const makeSaver = (p: string, initial: string) => {
    saver.current?.dispose();
    const s = new AutoSaver(
      (body) => call("file.write", { path: p, text: body }),
      initial,
      undefined,
      () => setTick((n) => n + 1),
    );
    saver.current = s;
    return s;
  };

  // The file open before the tab was closed: while closed the tab heard of no change, so the
  // disk is read again before the editor opens (code review #59, #65: the old text was
  // editable meanwhile). Without a draft the disk version is shown. A draft (a write that
  // failed at closing) is written only over the version it was typed on; if the file
  // changed meanwhile it stays in the editor unwritten, with a note, and stays a draft over
  // its own base across tab switches (#64) until the user chooses: typing writes it,
  // opening the file again shows the disk version.
  // While a draft is not settled (being restored, or kept over a changed file) the file
  // cannot be left: the store holds one open file per project, so opening another would
  // drop the draft (code review #71). Opening the same file again retries a failed restore,
  // or (in a conflict) takes the disk version.
  const initial = useRef(restored).current;
  // a binary file is read again too: it may be text by now (#80); a board-only ghost is not
  // on the local disk
  const initialRow = initial ? fileRow(rows, initial.path) : undefined;
  const reread = useRef(!!initialRow && !initialRow.ghost).current;
  // a draft whose file is gone by now (deleted or renamed outside while the tab was closed;
  // only the board's copy may be left, as a ghost row)
  const goneDraft = useRef(
    initial && (!initialRow || initialRow.ghost) && initial.file.text !== undefined && initial.text !== initial.saved ? initial.text : null,
  );
  const [restoring, setRestoringState] = useState(reread);
  const restoringRef = useRef(restoring);
  const setRestoring = (v: boolean) => {
    restoringRef.current = v;
    setRestoringState(v);
  };
  const [conflicted, setConflicted] = useState(false);
  const conflict = useRef(false);
  const setConflict = (v: boolean) => {
    conflict.current = v;
    setConflicted(v);
  };
  const restoreP = useRef<Promise<void>>(Promise.resolve());
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [kept, setKept] = useState<string | null>(initial?.kept ?? null);
  const keptRef = useRef(kept);
  keptRef.current = kept;
  // false once the tab is closed: an answer that comes later (a failed delete) leaves the file
  // to the tab opened since (review 2026-12-06 round 4 #1)
  const mounted = useRef(true);
  // a delete on its way and the version on disk under it: typing meanwhile is a draft over that
  // version, kept in the store when the tab closes (review 2026-12-07 #1)
  const deleting = useRef<{ base: string; done: Promise<unknown> } | null>(null);
  /** Why the open file may not be left yet, or null. */
  const hold = (): string | null => {
    const p = live.current.path;
    if (!p) return null;
    if (keptRef.current !== null) return t("files.keptFirst", { path: p });
    if (conflict.current) return t("files.draftChoose", { path: p });
    if (restoringRef.current && initial && initial.text !== initial.saved) return t("files.draftRestoreFirst", { path: p });
    return null;
  };
  const restore = (before?: () => Promise<void>): Promise<void> => {
    const restored = initial!;
    const p = restored.path;
    const draft = restored.text !== restored.saved ? restored.text : null;
    const seq = ++live.current.seq;
    setRestoreFailed(false);
    // the draft a closed tab is still restoring or writing lands before this tab reads the
    // file, or its write could land after this tab's newer edits (review 2026-12-06 #1)
    return (before ? before().catch(() => {}) : Promise.resolve())
      .then(() => call("file.read", { path: p }))
      .then((f: { text?: string; binary?: boolean; size?: number }) => {
        if (live.current.seq !== seq || live.current.path !== p) return; // another file was opened
        setRestoring(false);
        setFile(f);
        if (f.text === undefined) {
          saver.current = null;
          setText("");
          live.current.text = "";
          if (draft !== null) {
            keptRef.current = draft; // also for the commit check of a tab already closed
            setKept(draft); // shown to copy until discarded (#73)
          }
          return;
        }
        const disk = f.text;
        const kept = draft !== null && disk !== draft;
        const s = makeSaver(p, kept ? restored.saved : disk);
        if (!kept) {
          setText(disk);
          live.current.text = disk;
        } else if (disk === restored.saved) {
          s.edit(draft);
        } else {
          setConflict(true); // shown with its two choices above the editor (#76)
        }
      })
      .catch((e: any) => {
        if (live.current.seq !== seq) return; // the file went away meanwhile: its draft is kept
        setRestoreFailed(true);
        setNote({ ok: false, text: translateError(lang, e.message) });
      });
  };
  // the project the open file was stored for (the store is per project)
  const storedFor = useRef<string | undefined>(projectId);
  // closing the tab writes what is still pending; once written, the stored copy is no draft.
  // A commit waits for the open file's writes, also for this last one (review 2026-12-05 #3).
  useEffect(() => {
    // set again on every setup: React's StrictMode (development) runs the cleanup once right
    // after mounting, and the tab stays open (review 2026-12-07 #2)
    mounted.current = true;
    // the draft a closed tab could not write is this tab's now: its restore writes it or keeps it
    const before = leftover(projectId);
    setLeftover(projectId, null);
    if (reread) restoreP.current = restore(before);
    const off = addWriter(projectId, async () => {
      await before?.().catch(() => {}); // a last write still on its way lands first
      await restoreP.current;
      await saver.current?.settle();
      // a draft not written (its restore failed, or the file changed under it) or kept edits
      // stop the commit until they are written or discarded (review 2026-12-05 #5, P2)
      const why = hold();
      if (why) throw new Error(why);
    });
    return () => {
      mounted.current = false;
      off();
      // a draft left unsettled (restore failed, in conflict, kept edits) keeps refusing
      // commits after the tab closed, until a Files tab opens again and takes it over
      // (review 2026-12-05 #6, P2)
      const unsettled = hold();
      // the restore of this run, not of the next: under StrictMode the next setup restores
      // again, waiting for this cleanup's job, which must not wait for it in turn (review
      // 2026-12-07 round 2 #2)
      const restoring = restoreP.current;
      const s = saver.current;
      const pid = storedFor.current;
      s?.dispose();
      const del = deleting.current;
      if (!s && del) {
        // closed while its file is being deleted: a tab opened again reads the file once the
        // delete is settled, and restores what was typed meanwhile (stored as a draft); until
        // then commits are refused
        setLeftover(pid, async () => {
          await del.done.catch(() => {});
          const cur = getOpen(pid);
          if (cur && cur.text !== cur.saved) throw new Error(t("files.draftRestoreFirst", { path: cur.path }));
        });
        return;
      }
      if (!s && !unsettled) return;
      // no retry from here: a draft is written only by a Files tab, over the version it was
      // typed on (#59); until then commits are refused
      const job = s
        ? s.flush().then(() => {
            const cur = getOpen(pid);
            if (cur && !s.dirty && cur.text === s.written) setOpen(pid, { ...cur, saved: s.written });
          })
        : Promise.resolve();
      const last = async () => {
        await job;
        if (s?.dirty) throw new Error(s.error || "write_pending");
        if (!unsettled) return;
        // a restore still on its way when the tab closed goes on: it writes the draft over the
        // version it was typed on, or leaves it in conflict or kept; the check follows it
        await restoring;
        const late = saver.current;
        if (late && late !== s) await late.settle();
        const why = hold();
        if (why) throw new Error(why);
      };
      setLeftover(pid, last);
      if (!unsettled)
        void job.then(() => {
          if (!s?.dirty && leftover(pid) === last) setLeftover(pid, null);
        });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // keep the open file and the draft outside the component (survives tab switches)
  useEffect(() => {
    if (restoring) return; // the stored copy (and its draft) stays as it is until the disk is read
    storedFor.current = projectId;
    setOpen(projectId, path && file ? { path, file, text, saved: saver.current?.written ?? deleting.current?.base ?? text, ...(kept !== null ? { kept } : {}) } : null);
  });

  const read = async (p: string, opening: boolean) => {
    const ticket: ReadTicket = { seq: ++live.current.seq, path: p, text: live.current.text, opening };
    const f = await call("file.read", { path: p });
    if (!readApplies(ticket, live.current)) return;
    setRestoring(false);
    setConflict(false); // the disk version was chosen
    setPath(p);
    setFile(f);
    setText(f.text ?? "");
    live.current.text = f.text ?? "";
    if (f.text !== undefined) makeSaver(p, f.text);
    else saver.current = null;
  };

  const open = async (p: string, isGhost: boolean) => {
    setNote(null);
    await restoreP.current; // a restore on its way settles the draft first (#71)
    if (restoringRef.current && initial && p === initial.path) {
      restoreP.current = restore(); // the restore failed: opening the file retries it
      return;
    }
    const why = p === live.current.path && (conflict.current || keptRef.current !== null) ? null : hold();
    if (why) return setNote({ ok: false, text: why });
    try {
      await saver.current?.settle();
    } catch (e: any) {
      // the open file's text is not on disk: stay on it (code review #60)
      setNote({ ok: false, text: translateError(lang, e.message) });
      return;
    }
    if (isGhost) {
      saver.current = null;
      setPath(p);
      setFile({ binary: true });
      setText("");
      setShowDiff(true);
      return;
    }
    setShowDiff(false);
    try {
      await read(p, true);
    } catch (e: any) {
      setNote({ ok: false, text: translateError(lang, e.message) });
    }
  };

  // files changed on disk: reload the open one unless it is our own echo or the user is typing
  useEffect(
    () =>
      backend.onFilesChanged(async (paths, project) => {
        const p = live.current.path;
        // a draft kept over a changed file is not replaced until the user chooses (#64)
        if (project !== projectId || !p || !paths.includes(p) || conflict.current) return;
        if (!saver.current && !live.current.binary) return; // being restored, or a ghost
        try {
          const f = await call("file.read", { path: p });
          if (live.current.path !== p) return;
          const s = saver.current;
          if (f.text === undefined) {
            // no longer text: the editor stops writing it, typing not yet written is kept
            // to copy (code review #75); a write already on its way still lands, and the
            // change it makes opens the file as text again
            if (s) {
              s.dispose();
              saver.current = null;
              const unwritten = s.unwritten;
              const before = keptRef.current;
              if (unwritten !== null) setKept(before === null ? unwritten : `${before}\n\n${unwritten}`);
            }
            setFile(f);
            setText("");
            live.current.text = "";
            return;
          }
          if (!s) {
            if (!live.current.binary) return;
            makeSaver(p, f.text); // text again (#75)
            setFile(f);
            setText(f.text);
            live.current.text = f.text;
            return;
          }
          if (s.onDisk(f.text) === "replace") {
            setText(f.text);
            live.current.text = f.text;
          }
        } catch {
          /* deleted: the tree update closes it */
        }
      }),
    [backend, projectId],
  );

  // The open file disappeared (deleted or renamed outside, or a ghost that got discarded or
  // saved). A local text file whose row is now a ghost is gone from the disk too: only the
  // board's copy is left (review 2026-12-05 #2). Edits not on disk (typing not written yet,
  // a failed write, a draft in conflict, being restored or from before the tab closed) are
  // kept to copy, as for a file that is no longer text, and keep the file open until
  // discarded; a clean file just closes (review 2026-12-05, P1).
  useEffect(() => {
    if (!path) return;
    if (file?.gone) {
      if (kept === null) {
        // the kept edits were discarded: the gone file closes
        setPath(null);
        setFile(null);
      }
      return;
    }
    if (row && !(row.ghost && file?.text !== undefined)) return;
    const s = saver.current;
    let lost: string | null = null;
    if (conflict.current || (s && s.dirty)) lost = live.current.text;
    else if (!s && restoringRef.current && initial?.path === path && initial.text !== initial.saved) lost = initial.text;
    else if (!s && goneDraft.current !== null && initial?.path === path) lost = goneDraft.current;
    goneDraft.current = null;
    live.current.seq++; // a read on its way (the restore) no longer applies
    s?.dispose(); // nothing is written back to a file that is gone
    saver.current = null;
    setConflict(false);
    setRestoring(false);
    setRestoreFailed(false);
    const before = keptRef.current;
    if (lost === null && before === null) {
      setPath(null);
      setFile(null);
      return;
    }
    if (lost !== null) setKept(before === null ? lost : `${before}\n\n${lost}`);
    setFile({ gone: true });
    setText("");
    live.current.text = "";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, kept]);

  // board diff of the open file (only for the file still selected, review 13)
  useEffect(() => {
    if (!showDiff || rel === null) return setDiff("");
    let current = true;
    call("board.diff", { path: rel })
      .then((r) => current && setDiff(r.diff || ""))
      .catch((e) => current && setDiff(String(e.message)));
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showDiff, rel, board]);

  // selection holds only files that are still unsaved
  const unsavedPaths = useMemo(() => new Set(unsaved.map((e) => e.path)), [unsaved]);
  const chosen = [...selected].filter((p) => unsavedPaths.has(p));
  const allChosen = unsaved.length > 0 && chosen.length === unsaved.length;
  const toggle = (p: string) => {
    const s = new Set(chosen);
    s.has(p) ? s.delete(p) : s.add(p);
    setSelected(s);
  };

  const run = async (label: string, fn: () => Promise<any>, done?: (r: any) => string) => {
    setBusy(label);
    setNote(null);
    try {
      await restoreP.current; // a draft being restored is written (or kept) first (#72)
      await saver.current?.settle(); // the board gets what is on disk: the typed text first (#60)
      const r = await fn();
      if (done) setNote({ ok: true, text: done(r) });
    } catch (e: any) {
      setNote({ ok: false, text: translateError(lang, e.message) });
    } finally {
      setBusy(null);
    }
  };
  /** Saving or discarding the open file while its draft is not settled would act on the
   *  disk version the user has not chosen (code review #72). */
  const touchesHeld = async (paths: string[]): Promise<boolean> => {
    await restoreP.current;
    // kept edits do not stop saving the file: they are not the file any more
    const why = rel !== null && paths.includes(rel) && keptRef.current === null ? hold() : null;
    if (why) setNote({ ok: false, text: why });
    return !!why;
  };
  const saveFiles = async (paths: string[]) =>
    !(await touchesHeld(paths)) &&
    run("save", () => call("board.save", { paths }), (r) => t("files.savedSummary", { written: r.written?.length ?? 0, deleted: r.deleted?.length ?? 0 }));
  const discardFiles = async (paths: string[]) =>
    !(await touchesHeld(paths)) &&
    window.confirm(t("files.confirmDiscard", { n: paths.length })) &&
    run("discard", () => call("board.discard", { paths }), () => t("files.discarded", { n: paths.length }));
  const refresh = () => run("refresh", () => call("board.refresh"), (r) => t("files.refreshed", { files: r.files ?? 0, unsaved: r.unsaved ?? 0 }));

  const baseDir = () => {
    if (!path) return SRC;
    if (row?.dir) return path + "/";
    const i = path.lastIndexOf("/");
    return i < 0 ? "" : path.slice(0, i + 1);
  };
  const create = (dir: boolean) => {
    const name = window.prompt(dir ? t("files.newFolderPrompt") : t("files.newFilePrompt"), baseDir());
    if (!name?.trim() || name.endsWith("/")) return;
    const p = name.trim();
    run("create", async () => {
      await call("file.create", { path: p, dir });
      if (!dir) await open(p, false);
    });
  };
  /** Renaming or deleting the open file (the editor's buttons) leaves it: refused while its
   *  draft or kept edits are not settled, they would be dropped with it (code review #81). */
  const leavesHeld = async (): Promise<boolean> => {
    await restoreP.current;
    const why = hold();
    if (why) setNote({ ok: false, text: why });
    return !!why;
  };
  const remove = async (p: string) =>
    !(await leavesHeld()) &&
    window.confirm(t("files.confirmDelete", { path: p })) &&
    run("delete", async () => {
      // nothing is written while the delete is on its way (it would bring the file back)
      const s = saver.current;
      s?.dispose();
      saver.current = null;
      const done = call("file.delete", { path: p });
      if (s) deleting.current = { base: s.written, done };
      try {
        await done;
      } catch (e) {
        // the file is still there: the editor writes it again, also what was typed meanwhile
        // (review 2026-12-06 round 3 #2)
        if (s && mounted.current && !saver.current && live.current.path === p) {
          saver.current = s;
          s.edit(live.current.text);
          setTick((n) => n + 1);
        }
        throw e;
      } finally {
        if (deleting.current?.done === done) deleting.current = null;
      }
    });
  const rename = async (p: string) => {
    if (await leavesHeld()) return;
    const to = window.prompt(t("files.renamePrompt"), p);
    if (!to?.trim() || to.trim() === p) return;
    run("rename", async () => {
      await call("file.rename", { from: p, to: to.trim() });
      if (p === path) await open(to.trim(), false);
    });
  };

  const when = board?.mirror_time ? new Date(board.mirror_time * 1000).toLocaleString(lang) : t("common.never");

  const toolbar = (
    <div className="files-bar">
      <label className="check" title={t("files.selectAll")}>
        <input type="checkbox" checked={allChosen} disabled={unsaved.length === 0} onChange={() => setSelected(allChosen ? new Set() : new Set(unsavedPaths))} />
        <span>{t("files.unsavedCount", { n: unsaved.length })}</span>
      </label>
      <button className="btn" disabled={!!busy || chosen.length === 0} onClick={() => saveFiles(chosen)}>
        <Upload size={14} /> {t("files.save")}
      </button>
      <button className="btn" disabled={!!busy || chosen.length === 0} onClick={() => discardFiles(chosen)}>
        <Undo2 size={14} /> {t("files.dontSave")}
      </button>
      <button className="btn icon" title={t("files.refresh")} disabled={!!busy} onClick={refresh}>
        <RefreshCw size={14} />
      </button>
      <button className="btn icon" title={t("files.newFile")} disabled={!!busy} onClick={() => create(false)}>
        <FilePlus size={14} />
      </button>
      <button className="btn icon" title={t("files.newFolder")} disabled={!!busy} onClick={() => create(true)}>
        <FolderPlus size={14} />
      </button>
      {busy && <span className="spinner" />}
      <span className="muted small files-mirror">
        {t("files.mirrorTime", { when })}
        {board?.stale && <span className="pill warn">{t("files.stale")}</span>}
      </span>
    </div>
  );

  const tree = (
    <div className="file-tree">
      {rows.length === 0 && <div className="empty">{t("files.empty")}</div>}
      {visibleRows(rows, collapsed).map((e) => {
        const depth = e.path.split("/").length - 1;
        const name = e.path.split("/").pop();
        const r = srcRel(e.path);
        const checkable = !e.dir && e.mark && r !== null;
        return (
          <div key={rowKey(e)} className={`tree-row ${!e.dir && e.path === path ? "selected" : ""} ${e.ghost ? "ghost" : ""}`} style={{ paddingLeft: 4 + depth * 14 }}>
            {checkable ? (
              <input type="checkbox" aria-label={t("files.select", { path: e.path })} checked={chosen.includes(r!)} onChange={() => toggle(r!)} />
            ) : (
              <span className="tree-pad" />
            )}
            <button
              className="tree-name"
              onClick={() => {
                if (e.dir) {
                  const c = new Set(collapsed);
                  c.has(e.path) ? c.delete(e.path) : c.add(e.path);
                  setCollapsed(c);
                } else open(e.path, !!e.ghost);
              }}
            >
              {e.dir ? collapsed.has(e.path) ? <ChevronRight size={14} /> : <ChevronDown size={14} /> : <span className="tree-pad" />}
              {e.dir ? <Folder size={14} /> : <File size={14} />}
              <span className="ellipsis">{name}</span>
              {e.mark && <span className={`file-mark ${MARK_CLASS[e.mark]}`} title={t(`files.mark.${e.mark}` as any)}>{e.mark}</span>}
              {e.dir && e.unsavedInside && <span className="file-dot" />}
            </button>
          </div>
        );
      })}
    </div>
  );

  const editor = (
    <div className="editor-pane">
      {path ? (
        <>
          <div className="editor-head">
            {!landscape && (
              <button
                className="btn icon"
                title={t("common.back")}
                onClick={async () => {
                  await restoreP.current;
                  const why = hold();
                  if (why) return setNote({ ok: false, text: why });
                  try {
                    await saver.current?.settle();
                  } catch (e: any) {
                    return setNote({ ok: false, text: translateError(lang, e.message) });
                  }
                  setPath(null);
                  setFile(null);
                }}
              >
                <ArrowLeft size={16} />
              </button>
            )}
            <span className="ellipsis">{path}</span>
            {entry && <span className={`file-mark ${MARK_CLASS[entry.status === "local_only" ? "A" : entry.status === "board_only" ? "D" : "M"]}`}>{t(`files.status.${entry.status}` as any)}</span>}
            {saver.current?.dirty && <span className="muted small">{t("files.writing")}</span>}
            {rel !== null && (
              <button className={`btn icon ${showDiff ? "primary" : ""}`} title={t("files.diff")} disabled={ghost} onClick={() => setShowDiff(!showDiff)}>
                <GitCompare size={14} />
              </button>
            )}
            {entry && (
              <>
                <button className="btn" disabled={!!busy || conflicted || restoring} onClick={() => saveFiles([entry.path])}>
                  <Upload size={14} /> {t("files.save")}
                </button>
                <button className="btn" disabled={!!busy || conflicted || restoring} onClick={() => discardFiles([entry.path])}>
                  <Undo2 size={14} /> {t("files.dontSave")}
                </button>
              </>
            )}
            {!ghost && !file?.gone && (
              <>
                <button className="btn icon" title={t("files.rename")} disabled={!!busy} onClick={() => rename(path)}>
                  <Pencil size={14} />
                </button>
                <button className="btn icon" title={t("files.delete")} disabled={!!busy} onClick={() => remove(path)}>
                  <Trash2 size={14} />
                </button>
              </>
            )}
          </div>
          {saver.current?.error && <div className="notice error">{translateError(lang, saver.current.error)}</div>}
          {conflicted && (
            // the choice is made here, in both layouts: in portrait the tree is not shown (code review #76)
            <div className="notice error">
              {t("files.draftConflict", { path })}
              <div className="choice">
                <button
                  className="btn"
                  onClick={() => {
                    setConflict(false);
                    saver.current?.edit(live.current.text);
                  }}
                >
                  {t("files.keepMine")}
                </button>
                <button className="btn" onClick={() => open(path, false)}>
                  {t("files.useDisk")}
                </button>
              </div>
            </div>
          )}
          {kept !== null && (
            // shown whatever the file is now: they keep the file open until discarded (code review #77)
            <div className="kept-draft">
              <div className="notice error">{t(file?.gone ? "files.draftKeptGone" : "files.draftKept", { path })}</div>
              <pre className="diff-box">{kept}</pre>
              <button className="btn" onClick={() => window.confirm(t("files.confirmDiscardKept")) && setKept(null)}>
                {t("files.discardKept")}
              </button>
            </div>
          )}
          {showDiff ? (
            <div className="diff-box">
              <div className="label">{t("files.diffHelp")}</div>
              <DiffView diff={diff || t("files.noDiff")} />
            </div>
          ) : restoring ? (
            restoreFailed ? (
              // retried here, in both layouts: in portrait the tree is not shown (#79)
              <div className="empty">
                <button className="btn" onClick={() => open(path, false)}>
                  {t("files.retryRead")}
                </button>
              </div>
            ) : (
              <div className="empty">{t("common.loading")}</div>
            )
          ) : file?.gone ? (
            <div className="empty">{t("files.gone", { path })}</div>
          ) : file?.binary ? (
            <div className="empty">{t("files.binary", { size: file.size ?? 0 })}</div>
          ) : (
            <CodeEditor
              path={path}
              value={text}
              onChange={(v) => {
                if (conflict.current) setConflict(false); // typing chose the draft
                live.current.text = v;
                setText(v);
                saver.current?.edit(v);
              }}
            />
          )}
        </>
      ) : (
        <div className="empty">{t("files.selectFile")}</div>
      )}
    </div>
  );

  return (
    <div className="tab-page files">
      {toolbar}
      {board?.error && <div className="notice error">{translateError(lang, board.error)}</div>}
      {note && <div className={`notice ${note.ok ? "ok" : "error"}`}>{note.text}</div>}
      {landscape ? (
        <div className="files-split">
          {tree}
          {editor}
        </div>
      ) : path ? (
        editor
      ) : (
        tree
      )}
    </div>
  );
}
