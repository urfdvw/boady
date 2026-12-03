import { useState } from "react";
import type { Backend } from "../backend";
import { translateError, useI18n } from "../i18n";

/**
 * Asked once after a project is created or cloned (D51): make local and board
 * equal now, either way, or leave the differences unsaved. Reuses discard all
 * (board -> local) and save all (local -> board).
 */
export function InitialSync({ backend }: { backend: Backend }) {
  const { t, lang } = useI18n();
  const board = backend.state?.board;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const n = board?.status.length ?? 0;
  const choose = async (direction: "to_local" | "to_board" | "none") => {
    setBusy(direction);
    setError(null);
    try {
      await backend.action("project.initial_sync", { direction });
    } catch (e: any) {
      setError(translateError(lang, e.message));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="connect-overlay" role="dialog" aria-modal>
      <div className="connect-box">
        <h2>{t("sync.title")}</h2>
        <p>{board?.complete ? t("sync.help", { n }) : t("sync.reading")}</p>
        {error && <div className="notice error">{error}</div>}
        <div className="sync-choices">
          <button className="btn" disabled={!!busy || !board?.complete} onClick={() => choose("to_local")}>
            <b>{t("sync.toLocal")}</b>
            <span className="muted small">{t("sync.toLocalHelp")}</span>
          </button>
          <button className="btn" disabled={!!busy || !board?.complete} onClick={() => choose("to_board")}>
            <b>{t("sync.toBoard")}</b>
            <span className="muted small">{t("sync.toBoardHelp")}</span>
          </button>
          <button className="btn" disabled={!!busy} onClick={() => choose("none")}>
            <b>{t("sync.none")}</b>
            <span className="muted small">{t("sync.noneHelp")}</span>
          </button>
        </div>
        {busy && <span className="spinner" />}
      </div>
    </div>
  );
}
