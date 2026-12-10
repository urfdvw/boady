import { XtermConsole } from "../components/XtermConsole";
import { useState } from "react";
import type { Backend } from "../backend";
import type { DeviceManager, PortName } from "../hw/device";
import { REPL_KEYS } from "../hw/replKeys";
import { translateError, useI18n } from "../i18n";
import { useDevice } from "../hw/useDevice";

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
