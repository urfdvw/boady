import { RefreshCw, Upload } from "lucide-react";
import { useState } from "react";
import type { Backend } from "../backend";
import type { DeviceManager, PortName } from "../hw/device";
import { translateError, useI18n } from "../i18n";
import { settleWrites } from "../state/drafts";
import { useDevice } from "../hw/useDevice";

/**
 * The connected board (real or virtual), its mirror and the last save. Connecting
 * happens on the connect screen (D51); "Disconnect" goes back to it.
 */
export function DeviceTab({ backend, hw }: { backend: Backend; hw: DeviceManager }) {
  const { t, lang } = useI18n();
  const dm = useDevice(hw);
  const st = backend.state;
  const d = st?.device;
  const board = st?.board;
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const row = (k: string, v: string | null | undefined) => (
    <div className="kv">
      <span className="muted">{k}</span>
      <span>{v || "—"}</span>
    </div>
  );
  const run = async (label: string, fn: () => Promise<any>, summarize?: (r: any) => string) => {
    setBusy(label);
    setNote(null);
    try {
      const r = await fn();
      if (summarize) setNote({ ok: true, text: summarize(r) });
    } catch (e: any) {
      setNote({ ok: false, text: translateError(lang, e.message) });
    } finally {
      setBusy(null);
    }
  };

  /** The board gets what the editor typed: its writes land first, and an edit that could not be
   *  written stops the save (review 2026-12-06 round 3 #6), as for a commit. The save names the
   *  project it was asked for. */
  const saveAll = async () => {
    const project = st?.project?.id;
    await settleWrites(project);
    return backend.action("board.save", project ? { project } : {});
  };

  const ls = d?.last_sync;
  const unsaved = board?.status.length ?? 0;
  const driveState = !dm.drive ? t("device.driveNone") : dm.driveOk ? t("device.driveOk") : t("device.driveNoPerm");
  const ports = (Object.keys(dm.conns) as PortName[]).map((p) => t(`serial.${p}` as any)).join(", ");
  const kind = !d?.attached ? null : d.virtual ? `${t("board.virtual")} · ${dm.virtual?.name ?? d.virtual}` : t("board.real");
  const summary = (s: Record<string, unknown>) =>
    Object.entries(s)
      .map(([k, v]) => `${t(`device.sum.${k}` as any)} ${v}`)
      .join(", ");

  return (
    <div className="tab-page device">
      <div className="card">
        <div className="card-body">
          {row(t("device.status"), d?.attached ? (d.identifying ? t("device.identifying") : t("common.connected")) : t("common.notConnected"))}
          {row(t("device.board"), kind)}
          {row(t("device.uid"), d?.uid)}
          {row(t("device.runtime"), d?.runtime)}
          {row(t("device.firmware"), d?.version)}
          {row(t("device.project"), st?.project?.name)}
          {d?.runtime === "circuitpython" && row(t("device.fs"), d.fs ? t(`device.fs.${d.fs}` as any) : null)}
          {row(t("device.channel"), d?.channel)}
          {row(t("device.ports"), ports)}
          {row(t("device.mirror"), board?.mirror_time ? new Date(board.mirror_time * 1000).toLocaleString(lang) : t("common.never"))}
          {row(t("device.unsaved"), String(unsaved))}
          {ls && row(t("device.lastSync"), t("device.syncSummary", { direction: t(`device.dir.${ls.direction}` as any), when: new Date(ls.time * 1000).toLocaleTimeString(lang), summary: summary(ls.summary) }))}
          {d?.error && <div className="notice error">{translateError(lang, d.error)}</div>}
          {dm.error && <div className="notice error">{translateError(lang, dm.error)}</div>}
        </div>
        <div className="card-actions">
          <button className="btn" disabled={!!busy || !d?.uid || !st?.project} onClick={() => run("refresh", () => backend.action("board.refresh"), (r) => t("files.refreshed", { files: r.files ?? 0, unsaved: r.unsaved ?? 0 }))}>
            <RefreshCw size={14} /> {t("device.refresh")}
          </button>
          <button
            className="btn"
            disabled={!!busy || !d?.uid || !st?.project || unsaved === 0}
            onClick={() => window.confirm(t("device.confirmSaveAll", { n: unsaved })) && run("save", () => saveAll(), (r) => t("files.savedSummary", { written: r.written?.length ?? 0, deleted: r.deleted?.length ?? 0 }))}
          >
            <Upload size={14} /> {t("device.saveAll")}
          </button>
          {dm.attached && !dm.emulated && d?.runtime === "circuitpython" && !dm.conns.data && (
            <button className="btn" onClick={() => dm.requestDataPort()}>
              {t("device.addData")}
            </button>
          )}
          {dm.attached && (
            <button className="btn" disabled={!!busy} onClick={() => run("disconnect", () => dm.disconnect())}>
              {t("device.disconnect")}
            </button>
          )}
          {busy && <span className="spinner" />}
        </div>
      </div>
      {note && <div className={`notice ${note.ok ? "ok" : "error"}`}>{note.text}</div>}
      {d?.runtime === "circuitpython" && dm.caps.msc && !dm.emulated && (
        <section>
          <h3>{t("device.drive")}</h3>
          <p className="muted small">{t("device.mscHelp")}</p>
          <div className="kv">
            <span className="muted">{t("device.drive")}</span>
            <span>{driveState}</span>
          </div>
          <div className="button-row">
            <button className="btn" onClick={() => dm.chooseDrive().catch(() => {})}>
              {t("device.chooseDrive")}
            </button>
            {dm.drive && !dm.driveOk && (
              <button className="btn" onClick={() => dm.reauthorizeDrive()}>
                {t("device.reauth")}
              </button>
            )}
            {dm.drive && (
              <button className="btn" onClick={() => dm.forgetDrive()}>
                {t("device.forgetDrive")}
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
