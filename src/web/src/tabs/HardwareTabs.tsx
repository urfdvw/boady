import { Pause, Play, RefreshCw, Trash2, Upload } from "lucide-react";
import { XtermConsole } from "../components/XtermConsole";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Backend } from "../backend";
import type { DeviceManager, PortName } from "../hw/device";
import { REPL_KEYS } from "../hw/replKeys";
import { translateError, useI18n } from "../i18n";
import { settleWrites } from "../state/drafts";

export function useDevice(dm: DeviceManager): DeviceManager {
  useSyncExternalStore(dm.subscribe, dm.getVersion);
  return dm;
}

// ------------------------------------------------------------------ Serial
export function SerialTab({ backend, hw }: { backend: Backend; hw: DeviceManager }) {
  const { t, lang } = useI18n();
  const dm = useDevice(hw);
  const [port, setPort] = useState<PortName>("repl");
  const [err, setErr] = useState<string | null>(null);
  const hasData = !!dm.conns.data;
  const active: PortName = port === "data" && !hasData ? "repl" : port;

  if (!dm.attached) return <div className="tab-page placeholder"><h3>{t("serial.title")}</h3><p>{t("serial.needBoard")}</p></div>;

  const agentLock = backend.state?.serial.lock[active] === "agent";
  const syncing = active === "repl" && !!dm.busy;
  const readOnly = agentLock || syncing;
  const send = async (s: string) => {
    setErr(null);
    try {
      await dm.consoleWrite(active, s);
    } catch (e: any) {
      setErr(translateError(lang, e.message));
    }
  };

  return (
    <div className="tab-page serial">
      {hasData && (
        <div className="subtabs">
          {(["repl", "data"] as PortName[]).map((p) => (
            <button key={p} className={`btn ${active === p ? "primary" : ""}`} onClick={() => setPort(p)}>
              {t(`serial.${p}` as any)}
            </button>
          ))}
        </div>
      )}
      <XtermConsole key={active} history={dm.history[active]} readOnly={readOnly} onInput={(d) => !readOnly && send(d)} />
      {readOnly && <div className="notice">{agentLock ? t("serial.readonly") : t("serial.syncing")}</div>}
      {err && <div className="notice error">{err}</div>}
      <div className="serial-keys" role="toolbar" aria-label={t("serial.keys")}>
        {active === "repl" &&
          REPL_KEYS.map((k) => (
            <button key={k.id} className="btn serial-key" disabled={readOnly} title={t(k.meaning as any)} onClick={() => send(k.data)}>
              <span className="serial-key-label">{k.label}</span>
              <span className="serial-key-meaning">{t(k.meaning as any)}</span>
            </button>
          ))}
        <button className="btn serial-key" onClick={() => dm.clearTerminal(active)}>
          {t("serial.clear")}
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Plot
const COLORS = ["#2f6fde", "#e0663a", "#2c8a4b", "#b0408f", "#c48a10", "#16a3b8", "#6b5bd6", "#7a7a7a"];

export function PlotTab({ hw }: { hw: DeviceManager }) {
  const { t } = useI18n();
  const dm = useDevice(hw);
  const [paused, setPaused] = useState(false);
  const [frozen, setFrozen] = useState<number[][]>([]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const points = paused ? frozen : (dm.plot.points ?? []);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    c.width = w * dpr;
    c.height = h * dpr;
    const g = c.getContext("2d")!;
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, h);
    if (!points.length) return;
    const series = Math.max(...points.map((p) => p.length));
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of points) for (const v of p) (lo = Math.min(lo, v)), (hi = Math.max(hi, v));
    if (lo === hi) (lo -= 1), (hi += 1);
    const pad = 28;
    const x = (i: number) => pad + (i / Math.max(1, points.length - 1)) * (w - pad - 8);
    const y = (v: number) => 8 + (1 - (v - lo) / (hi - lo)) * (h - 24);
    const muted = getComputedStyle(c).color;
    g.fillStyle = muted;
    g.font = "11px system-ui";
    g.fillText(hi.toPrecision(4), 2, 14);
    g.fillText(lo.toPrecision(4), 2, h - 18);
    g.strokeStyle = muted;
    g.globalAlpha = 0.3;
    g.beginPath();
    g.moveTo(pad, y(lo));
    g.lineTo(w - 8, y(lo));
    g.stroke();
    g.globalAlpha = 1;
    for (let s = 0; s < series; s++) {
      g.strokeStyle = COLORS[s % COLORS.length];
      g.lineWidth = 1.5;
      g.beginPath();
      let started = false;
      points.forEach((p, i) => {
        if (s >= p.length) return;
        if (!started) g.moveTo(x(i), y(p[s]));
        else g.lineTo(x(i), y(p[s]));
        started = true;
      });
      g.stroke();
    }
  });

  const series = points.length ? Math.max(...points.map((p) => p.length)) : 0;
  return (
    <div className="tab-page plot">
      <div className="button-row">
        <button
          className="btn"
          onClick={() => {
            if (!paused) setFrozen(dm.plot.points.map((p) => [...p]));
            setPaused(!paused);
          }}
        >
          {paused ? <Play size={14} /> : <Pause size={14} />} {paused ? t("plot.resume") : t("plot.pause")}
        </button>
        <button
          className="btn"
          onClick={() => {
            dm.plot.clear();
            setFrozen([]);
          }}
        >
          <Trash2 size={14} /> {t("plot.clear")}
        </button>
        <span className="legend">
          {Array.from({ length: series }, (_, i) => (
            <span key={i} style={{ color: COLORS[i % COLORS.length] }}>
              ● {i + 1}
            </span>
          ))}
        </span>
      </div>
      {points.length === 0 && <p className="muted">{t("plot.empty")}</p>}
      <canvas ref={canvas} className="plot-canvas" />
    </div>
  );
}

// ------------------------------------------------------------------ Library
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
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const run = async (fn: () => Promise<any>, ok?: string, keepNote = false) => {
    setBusy(true);
    if (!keepNote) setNote(null);
    try {
      const r = await fn();
      if (ok) setNote({ ok: true, text: ok });
      return r;
    } catch (e: any) {
      setNote({ ok: false, text: translateError(lang, e.message) });
    } finally {
      setBusy(false);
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

// ------------------------------------------------------------------ Device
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
