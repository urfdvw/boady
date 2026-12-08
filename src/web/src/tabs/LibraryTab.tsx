import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { Backend } from "../backend";
import { translateError, useI18n } from "../i18n";

interface Lib {
  name: string;
  version: string;
  latest: string | null;
  outdated: boolean;
}

export function LibraryTab({ backend }: { backend: Backend }) {
  const { t, lang } = useI18n();
  const type = backend.state?.project?.type;
  const [libs, setLibs] = useState<Lib[] | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<string[]>([]);
  // requests on their way: a list read again by the watcher may end while a change still runs,
  // and must not enable the buttons under it (review 2026-12-07 round 3 #4)
  const [pending, setPending] = useState(0);
  const busy = pending > 0;
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const run = async (fn: () => Promise<any>, ok?: string, keepNote = false) => {
    setPending((n) => n + 1);
    if (!keepNote) setNote(null);
    try {
      const r = await fn();
      if (ok) setNote({ ok: true, text: ok });
      return r;
    } catch (e: any) {
      setNote({ ok: false, text: translateError(lang, e.message) });
    } finally {
      setPending((n) => n - 1);
    }
  };
  const refresh = (keepNote = false) => run(async () => setLibs((await backend.action("lib.list")).libraries), undefined, keepNote);
  /** Install, update or uninstall, then read the list again: what the change answered (done,
   *  or its error) stays on screen (review 2026-12-06 round 3 #7). */
  const change = (fn: () => Promise<any>) => run(fn, t("library.done")).then(() => refresh(true));

  // another project starts clean
  const projectId = backend.state?.project?.id;
  useEffect(() => {
    if (type) refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, projectId]);
  // the list is read again when the files under src/lib change (a change's own files, Claude's,
  // a library replaced by another: the number of files says nothing, review 2026-12-07 round 2
  // #5); the outcome of the last change stays (review 2026-12-06 round 4 #4)
  useEffect(() => {
    if (!type) return;
    return backend.onFilesChanged((paths, project) => {
      if (project === projectId && paths.some((p) => p === "src/lib" || p.startsWith("src/lib/"))) refresh(true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backend, type, projectId]);

  const mp = type === "micropython";

  return (
    <div className="tab-page library">
      <p className="muted small">
        {t("library.mirrorNote")} {mp && t("library.mipNote")}
      </p>
      <section>
        <div className="section-head">
          <h3>{t("library.installed")}</h3>
          <button className="btn icon" title={t("common.refresh")} disabled={busy} onClick={() => refresh()}>
            <RefreshCw size={14} />
          </button>
          {!mp && (
            <button className="btn" disabled={busy || !libs?.some((l) => l.outdated)} onClick={() => change(() => backend.action("lib.update"))}>
              {t("library.updateAll")}
            </button>
          )}
          {busy && <span className="spinner" />}
        </div>
        {libs && libs.length === 0 && <div className="empty">{t("library.none")}</div>}
        <ul className="lib-list">
          {(libs ?? []).map((l) => (
            <li key={l.name}>
              <span className="ellipsis">
                <b>{l.name}</b> <span className="muted">{l.version}</span>
                {l.outdated && <span className="pill warn">{t("library.outdated", { latest: l.latest ?? "?" })}</span>}
              </span>
              <button
                className="btn"
                disabled={busy}
                onClick={() => window.confirm(t("library.confirmUninstall", { name: l.name })) && change(() => backend.action("lib.uninstall", { names: [l.name] }))}
              >
                {t("library.uninstall")}
              </button>
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h3>{t("library.search")}</h3>
        <form
          className="commit-row"
          onSubmit={(e) => {
            e.preventDefault();
            run(async () => setResults((await backend.action("lib.search", { query })).results));
          }}
        >
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={mp ? "aioble" : "bme280"} />
          <button className="btn primary" disabled={busy} type="submit">
            {t("library.search")}
          </button>
          {mp && (
            <button className="btn" type="button" disabled={busy || !query.trim()} onClick={() => change(() => backend.action("lib.install", { names: [query.trim()] }))}>
              {t("library.install")}
            </button>
          )}
        </form>
        <ul className="lib-list">
          {results.map((name) => (
            <li key={name}>
              <span className="ellipsis">{name}</span>
              <button className="btn" disabled={busy || !!libs?.some((l) => l.name === name)} onClick={() => change(() => backend.action("lib.install", { names: [name] }))}>
                {t("library.install")}
              </button>
            </li>
          ))}
        </ul>
      </section>
      {note && <div className={`notice ${note.ok ? "ok" : "error"}`}>{note.text}</div>}
    </div>
  );
}
