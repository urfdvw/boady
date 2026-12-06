import { CloudUpload, Download, GitCommitHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import type { Backend } from "../backend";
import { DiffView } from "../components/DiffView";
import { translateError, useI18n } from "../i18n";
import { settleWrites } from "../state/drafts";

/**
 * Version tab (D49): the local git's changes, diffs and history. Pull (with a
 * remote), commit and push (an empty message is written by Claude), or publish
 * to GitHub. No reset: going back is git's job (Claude can do it in the chat).
 */
export function VersionTab({ backend }: { backend: Backend }) {
  const { t, lang } = useI18n();
  const st = backend.state;
  const changes = st?.git.status ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (selected && !changes.some((c) => c.path === selected)) setSelected(null);
    if (!selected) {
      setDiff("");
      return;
    }
    // an answer for a file that is no longer selected (or an older status) is dropped (review 13)
    let current = true;
    backend
      .action("git.diff", { path: selected })
      .then((r) => current && setDiff(r.diff))
      .catch((e) => current && setDiff(String(e.message)));
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, st?.git.status]);

  const run = async (label: string, fn: () => Promise<any>, ok?: (r: any) => string) => {
    setBusy(label);
    setNote(null);
    try {
      const r = await fn();
      if (ok) setNote({ ok: true, text: ok(r) });
    } catch (e: any) {
      setNote({ ok: false, text: translateError(lang, e.message) });
    } finally {
      setBusy(null);
    }
  };

  const hasRemote = (st?.git.remotes ?? []).length > 0;
  const commit = () =>
    run(
      "commit",
      async () => {
        // the commit takes the files on disk: typing not written yet goes there first, and a
        // write that failed stops the commit (review 2026-12-05 #3, P1). It names the project
        // it was asked for: opened another one meanwhile, the backend refuses it (#4, P1).
        const project = st?.project?.id;
        await settleWrites(project);
        const r = await backend.action("git.commit_push", { message: message.trim(), ...(project ? { project } : {}) });
        setMessage("");
        return r;
      },
      (r) =>
        !r.message ? t("version.pushed") : r.pushed ? t("version.committedPushed", { message: r.message }) : t("version.committed", { message: r.message }),
    );

  return (
    <div className="tab-page version">
      <section>
        <h3>{t("version.changes")}</h3>
        {changes.length === 0 ? (
          <div className="empty">{t("version.noChanges")}</div>
        ) : (
          <ul className="changes">
            {changes.map((c) => (
              <li key={c.path} className={selected === c.path ? "selected" : ""}>
                <button className="change" onClick={() => setSelected(selected === c.path ? null : c.path)}>
                  <span className={`git-badge git-${c.status}`}>{t(`version.status.${c.status}` as any)}</span>
                  <span className="ellipsis">{c.path}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {selected && (
          <div className="diff-box">
            <div className="label">
              {t("version.diff")}: {selected}
            </div>
            <DiffView diff={diff} />
          </div>
        )}
        <div className="commit-row">
          <input value={message} placeholder={t("version.commitMsg")} onChange={(e) => setMessage(e.target.value)} />
          {/* with a remote and nothing to commit it pushes earlier commits (code review #6) */}
          <button className="btn primary" disabled={!!busy || (changes.length === 0 && !hasRemote)} onClick={commit}>
            <GitCommitHorizontal size={14} />{" "}
            {!hasRemote ? t("version.commit") : changes.length === 0 ? t("version.push") : t("version.commitPush")}
          </button>
        </div>
        <p className="muted small">{t("version.messageHelp")}</p>
        <div className="button-row">
          {hasRemote ? (
            <button className="btn" disabled={!!busy} onClick={() => run("pull", () => backend.action("git.pull"), () => t("version.pulled"))}>
              <Download size={14} /> {t("version.pull")}
            </button>
          ) : (
            <button
              className="btn"
              disabled={!!busy}
              onClick={() => window.confirm(t("version.confirmPublish")) && run("publish", () => backend.action("git.publish"), () => t("version.published"))}
            >
              <CloudUpload size={14} /> {t("version.publish")}
            </button>
          )}
          {busy && <span className="spinner" />}
          {busy === "commit" && !message.trim() && <span className="muted small">{t("version.writingMessage")}</span>}
        </div>
        {note && <div className={`notice ${note.ok ? "ok" : "error"}`}>{note.text}</div>}
      </section>
      <section>
        <h3>{t("version.history")}</h3>
        {(st?.git.log ?? []).length === 0 ? (
          <div className="empty">{t("version.noHistory")}</div>
        ) : (
          <ul className="history">
            {st!.git.log.map((c) => (
              <li key={c.hash}>
                <code>{c.hash.slice(0, 7)}</code> <span>{c.subject}</span>
                <span className="muted">
                  {c.author} · {new Date(c.time * 1000).toLocaleString(lang)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
