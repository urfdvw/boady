import { useState } from "react";
import { translateError, useI18n } from "../i18n";

export interface Note {
  ok: boolean;
  text: string;
}

/**
 * A tab's requests (to the backend or the board) and what the last one answered. Requests
 * may overlap (the Library tab reads its list again while a change runs): the tab is busy
 * until every one of them ended, and ``busy`` names the oldest one still on its way (review
 * 2026-12-07 round 3 #4, and its clean-code note: one mechanism for every tab).
 */
export function useRequests() {
  const { lang } = useI18n();
  const [running, setRunning] = useState<string[]>([]);
  const [note, setNote] = useState<Note | null>(null);

  /** Runs ``fn``: its error, or ``ok`` of its answer, becomes the note (an earlier note is
   *  cleared first, unless ``keepNote``). Answers ``fn``'s result, or undefined if it failed. */
  const run = async <T,>(label: string, fn: () => Promise<T>, opts: { ok?: (r: T) => string; keepNote?: boolean } = {}): Promise<T | undefined> => {
    setRunning((r) => [...r, label]);
    if (!opts.keepNote) setNote(null);
    try {
      const r = await fn();
      if (opts.ok) setNote({ ok: true, text: opts.ok(r) });
      return r;
    } catch (e: any) {
      setNote({ ok: false, text: translateError(lang, e?.message ?? String(e)) });
      return undefined;
    } finally {
      setRunning((r) => {
        const i = r.indexOf(label);
        return i < 0 ? r : [...r.slice(0, i), ...r.slice(i + 1)];
      });
    }
  };

  return { busy: running[0] ?? null, note, run };
}
