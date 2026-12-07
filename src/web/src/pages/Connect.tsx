import { Cpu, MonitorSmartphone, Plus, Trash2, Usb } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Backend } from "../backend";
import type { DeviceManager } from "../hw/device";
import type { Runtime, VirtualBoard } from "../hw/emulator/browser";
import { translateError, useI18n } from "../i18n";
import { useDevice } from "../tabs/HardwareTabs";

const boards = () => import("../hw/emulator/browser"); // loaded only when virtual boards are used

/**
 * Whether the connected board is ready to work with (D51): connected, identified (a
 * virtual board needs no identification) and, for CircuitPython, a way to write
 * its files found.
 */
export function boardReady(backend: Backend, dm: DeviceManager): boolean {
  const d = backend.state?.device;
  if (!dm.attached || !d?.attached || !d.uid || d.identifying) return false;
  if (d.runtime === "circuitpython") return dm.fsMode === "serial" || dm.fsMode === "msc" || dm.fsMode === "switch";
  return true;
}

/**
 * The connect screen (D51): real or virtual board, identification, the CircuitPython
 * filesystem check, and the help page. Full page when the app starts; an overlay
 * (the tabs stay mounted underneath) when the board goes away mid-work.
 */
export function Connect({ backend, hw, overlay = false, lost = overlay }: { backend: Backend; hw: DeviceManager; overlay?: boolean; lost?: boolean }) {
  const { t } = useI18n();
  const dm = useDevice(hw);
  const [mode, setMode] = useState<"choose" | "virtual">("choose");
  const d = backend.state?.device;

  let body;
  if (!dm.attached)
    body = mode === "virtual" ? <VirtualBoards dm={dm} onBack={() => setMode("choose")} /> : <Choose dm={dm} onVirtual={() => setMode("virtual")} />;
  else if (d?.error && !d.uid) body = <Failed backend={backend} dm={dm} />;
  else if (!d?.attached || !d.uid || d.identifying) body = <Waiting text={dm.emulated ? t("connect.starting") : t("connect.identifying")} dm={dm} />;
  else if (d.runtime === "circuitpython" && dm.fsMode === "none") body = <Help dm={dm} />;
  else if (d.runtime === "circuitpython") body = <FsCheck dm={dm} />;
  else body = <Waiting text={t("connect.ready")} dm={dm} />;

  return (
    <div className={overlay ? "connect-overlay" : "center-page connect"} role={overlay ? "dialog" : undefined} aria-modal={overlay || undefined}>
      <div className="connect-box">
        <h2>{lost ? t("connect.lost") : t("connect.title")}</h2>
        {overlay && <p className="muted small">{lost ? t("connect.lostHelp") : t("connect.openHelp", { name: backend.state?.project?.name ?? "" })}</p>}
        {body}
      </div>
    </div>
  );
}

function Choose({ dm, onVirtual }: { dm: DeviceManager; onVirtual(): void }) {
  const { t, lang } = useI18n();
  return (
    <div className="connect-choose">
      <button className="btn big" disabled={!dm.caps.serial} onClick={() => dm.requestBoard()}>
        <Usb size={22} />
        <span>
          <b>{t("connect.real")}</b>
          <span className="muted small">{dm.caps.serial ? t("connect.realHelp") : t("device.noHw")}</span>
        </span>
      </button>
      <button className="btn big" onClick={onVirtual}>
        <MonitorSmartphone size={22} />
        <span>
          <b>{t("connect.virtual")}</b>
          <span className="muted small">{t("connect.virtualHelp")}</span>
        </span>
      </button>
      {dm.error && <div className="notice error">{translateError(lang, dm.error)}</div>}
    </div>
  );
}

function Waiting({ text, dm }: { text: string; dm: DeviceManager }) {
  const { t } = useI18n();
  return (
    <div className="connect-wait">
      <span className="spinner" /> <span>{text}</span>
      <div className="button-row">
        <button className="btn" onClick={() => dm.disconnect()}>
          {t("device.disconnect")}
        </button>
      </div>
    </div>
  );
}

function Failed({ backend, dm }: { backend: Backend; dm: DeviceManager }) {
  const { t, lang } = useI18n();
  return (
    <div>
      <div className="notice error">{translateError(lang, backend.state!.device.error!)}</div>
      <div className="button-row">
        <button className="btn primary" onClick={() => dm.retryIdentify()}>
          {t("connect.retry")}
        </button>
        <button className="btn" onClick={() => dm.disconnect()}>
          {t("device.disconnect")}
        </button>
      </div>
    </div>
  );
}

/** CircuitPython: writable over serial, the CIRCUITPY drive, or the runtime switch (fallback). */
function FsCheck({ dm }: { dm: DeviceManager }) {
  const { t, lang } = useI18n();
  const [step, setStep] = useState<"checking" | "drive" | "error">("checking");
  const [error, setError] = useState<string | null>(null);
  const canSwitch = useRef(false);
  const started = useRef(false);
  const fallback = () => dm.setFs(canSwitch.current ? "switch" : "none");

  const check = async () => {
    setStep("checking");
    setError(null);
    try {
      const r = await dm.checkFs();
      canSwitch.current = r.canSwitch;
      if (!r.readonly) return dm.setFs("serial");
      if (!dm.emulated && dm.caps.msc) {
        if (await dm.driveMatches()) return dm.setFs("msc");
        return setStep("drive");
      }
      fallback();
    } catch (e: any) {
      setError(translateError(lang, e.message));
      setStep("error");
    }
  };
  useEffect(() => {
    if (!started.current) {
      started.current = true;
      void check();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = async () => {
    setError(null);
    try {
      await dm.chooseDrive();
    } catch {
      return; // chooser cancelled
    }
    if (await dm.driveMatches()) dm.setFs("msc");
    else setError(t("connect.driveMismatch"));
  };

  if (step === "checking") return <Waiting text={t("connect.fsChecking")} dm={dm} />;
  if (step === "error")
    return (
      <div>
        <div className="notice error">{error}</div>
        <div className="button-row">
          <button className="btn primary" onClick={check}>
            {t("connect.retry")}
          </button>
          <button className="btn" onClick={() => dm.disconnect()}>
            {t("device.disconnect")}
          </button>
        </div>
      </div>
    );
  return (
    <div>
      <p>{t("connect.driveAsk")}</p>
      {error && <div className="notice error">{error}</div>}
      <div className="button-row">
        <button className="btn primary" onClick={choose}>
          {t("device.chooseDrive")}
        </button>
        <button className="btn" onClick={fallback}>
          {t("connect.driveSkip")}
        </button>
      </div>
    </div>
  );
}

/** No way to write the files from here: how to turn on serial file access (boot.py). */
function Help({ dm }: { dm: DeviceManager }) {
  const { t } = useI18n();
  return (
    <div className="connect-help">
      <p>{t("connect.help.intro")}</p>
      <ol>
        <li>{t("connect.help.step1")}</li>
        <li>
          {t("connect.help.step2")}
          <pre className="code">{'import storage\nstorage.remount("/", readonly=False)'}</pre>
        </li>
        <li>{t("connect.help.step3")}</li>
        <li>{t("connect.help.step4")}</li>
      </ol>
      <p className="muted small">{t("connect.help.undo")}</p>
      <div className="button-row">
        <button className="btn primary" onClick={() => dm.disconnect()}>
          {t("connect.reconnect")}
        </button>
      </div>
    </div>
  );
}

/** The virtual boards of this browser: make, delete, connect (D52). */
export function VirtualBoards({ dm, onBack }: { dm: DeviceManager; onBack?: () => void }) {
  const { t, lang } = useI18n();
  const [list, setList] = useState<VirtualBoard[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [fw, setFw] = useState<"circuitpython" | "micropython" | "uf2">("circuitpython");
  const [uf2Runtime, setUf2Runtime] = useState<Runtime>("circuitpython");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = async () => setList(await (await boards()).listBoards());
  // false once the page is left: a start still on its way then stops its emulator
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    reload().catch((e) => setError(String(e?.message || e)));
    return () => {
      shown.current = false;
    };
  }, []);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (e: any) {
      setError(translateError(lang, e.message));
    } finally {
      setBusy(null);
    }
  };
  const create = () =>
    run("create", async () => {
      const m = await boards();
      const uf2 = fw === "uf2" && file ? { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name } : undefined;
      if (fw === "uf2" && !uf2) throw new Error("no_uf2");
      await m.createBoard({ name, runtime: fw === "uf2" ? uf2Runtime : fw, uf2 });
      setAdding(false);
      setName("");
      setFile(null);
      await reload();
    });
  const remove = (b: VirtualBoard) =>
    window.confirm(t("vb.confirmDelete", { name: b.name })) &&
    run(`delete-${b.id}`, async () => {
      await (await boards()).deleteBoard(b.id);
      await reload();
    });
  const connect = (b: VirtualBoard) =>
    run(`connect-${b.id}`, async () => {
      const m = await boards();
      const seq = dm.connections;
      const link = await m.startBoard(b);
      if (!shown.current || dm.connections !== seq) {
        // the page was left, or another board connected meanwhile: this start is stale, its
        // emulator is stopped instead of taking the connection over (review 2026-12-06 round 4 #2)
        await link.close().catch(() => {});
        return;
      }
      const info = await dm.connectEmulator(link, { id: b.id, name: b.name, uid: b.uid, runtime: b.runtime, version: b.version, mpy: b.mpy });
      if (info.version !== b.version) await m.putBoard({ ...b, version: info.version, mpy: info.mpy });
    });

  return (
    <div className="vb">
      <div className="section-head">
        <h3>{t("vb.title")}</h3>
        {onBack && (
          <button className="btn" onClick={onBack}>
            {t("common.back")}
          </button>
        )}
      </div>
      <p className="muted small">{t("vb.help")}</p>
      {error && <div className="notice error">{error}</div>}
      {list === null && <span className="spinner" />}
      {list?.length === 0 && !adding && <div className="empty">{t("vb.none")}</div>}
      <ul className="project-list">
        {(list ?? []).map((b) => (
          <li key={b.id} className="card">
            <div className="card-body">
              <Cpu size={14} /> <b>{b.name}</b> <span className="pill">{t(`type.${b.runtime}` as any)}</span>
              <div className="muted small">
                {b.firmwareLabel}
                {b.version && b.firmware === "uf2" ? ` (${b.version})` : ""} · {t("vb.machineId", { uid: b.uid })} · {new Date(b.created).toLocaleDateString(lang)}
              </div>
            </div>
            <div className="card-actions">
              <button className="btn primary" disabled={!!busy} onClick={() => connect(b)}>
                {t("vb.connect")}
              </button>
              <button className="btn icon" title={t("vb.delete")} disabled={!!busy} onClick={() => remove(b)}>
                <Trash2 size={14} />
              </button>
              {busy === `connect-${b.id}` && <span className="spinner" />}
            </div>
          </li>
        ))}
      </ul>
      {adding ? (
        <div className="card">
          <div className="card-body">
            <label>
              {t("vb.name")}
              <input value={name} autoFocus onChange={(e) => setName(e.target.value)} placeholder="pico-1" />
            </label>
            <div className="label">{t("vb.firmware")}</div>
            <div className="button-row">
              {(["circuitpython", "micropython", "uf2"] as const).map((x) => (
                <button key={x} className={`btn ${fw === x ? "primary" : ""}`} onClick={() => setFw(x)}>
                  {x === "uf2" ? t("vb.uf2") : t(`vb.builtin.${x}` as any)}
                </button>
              ))}
            </div>
            {fw === "uf2" && (
              <>
                <input type="file" accept=".uf2" aria-label={t("vb.uf2File")} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
                <div className="label">{t("vb.uf2Runtime")}</div>
                <div className="button-row">
                  {(["circuitpython", "micropython"] as Runtime[]).map((x) => (
                    <button key={x} className={`btn ${uf2Runtime === x ? "primary" : ""}`} onClick={() => setUf2Runtime(x)}>
                      {t(`type.${x}` as any)}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          <div className="card-actions">
            <button className="btn primary" disabled={!!busy || !name.trim() || (fw === "uf2" && !file)} onClick={create}>
              {t("vb.create")}
            </button>
            <button className="btn" onClick={() => setAdding(false)}>
              {t("common.cancel")}
            </button>
            {busy === "create" && <span className="spinner" />}
          </div>
        </div>
      ) : (
        <button className="btn" onClick={() => setAdding(true)}>
          <Plus size={14} /> {t("vb.new")}
        </button>
      )}
    </div>
  );
}
