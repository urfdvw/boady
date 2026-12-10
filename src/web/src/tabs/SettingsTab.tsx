import { useEffect, useState } from "react";
import { isAndroidApp, openBatterySettings, openTerminalApp } from "../android";
import type { Backend } from "../backend";
import { translateError, useI18n, type Lang } from "../i18n";
import { Login } from "../pages/Login";

export function SettingsTab({ backend, onOpenOnboarding, onLanguage }: { backend: Backend; onOpenOnboarding(): void; onLanguage(l: Lang): void }) {
  const { t, lang } = useI18n();
  const st = backend.state;
  const [newCode, setNewCode] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [relogin, setRelogin] = useState(false);
  const auth = st?.auth;

  const check = async () => {
    setChecking(true);
    try {
      await backend.action("auth.status");
    } catch {
      /* shown as missing */
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    if (!auth?.claude) check();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resetPairing = async () => {
    if (!window.confirm(t("settings.confirmResetPairing"))) return;
    const r = await backend.action("pairing.reset");
    backend.setToken(r.token);
    setNewCode(r.token);
  };

  const gh = auth?.github;
  const ghState = !gh ? "…" : !gh.installed ? t("settings.notInstalled") : gh.logged_in ? t("settings.loggedIn") : t("settings.notLoggedIn");

  return (
    <div className="tab-page settings">
      <section>
        <h3>{t("settings.language")}</h3>
        <div className="button-row">
          {(["en", "zh"] as Lang[]).map((l) => (
            <button key={l} className={`btn ${lang === l ? "primary" : ""}`} onClick={() => onLanguage(l)}>
              {t(`lang.${l}` as any)}
            </button>
          ))}
        </div>
      </section>
      <section>
        <h3>{t("settings.accounts")}</h3>
        <div className="kv">
          <span>{t("settings.claude")}</span>
          <span className="muted">
            {t("settings.claudeCli", { path: auth?.claude?.cli ?? "—" })}
            <br />
            {t("settings.claudeToken", { state: auth?.claude?.token_file ? t("settings.present") : t("settings.absent") })}
          </span>
        </div>
        <div className="kv">
          <span>{t("settings.github")}</span>
          <span className="muted">{t("settings.ghState", { state: ghState })}</span>
        </div>
        {gh?.installed && <GithubLogin backend={backend} />}
        <div className="button-row">
          <button className="btn" disabled={checking} onClick={check}>
            {t("settings.check")}
          </button>
          {checking && <span className="spinner" />}
        </div>
        {!relogin ? (
          <button className="btn" onClick={() => setRelogin(true)}>
            {t("settings.signInAgain")}
          </button>
        ) : (
          <Login backend={backend} embedded />
        )}
      </section>
      <section>
        <h3>{t("settings.backend")}</h3>
        <p className="muted">{t("settings.version", { v: st?.version ?? "?" })}</p>
        <button className="btn" onClick={resetPairing}>
          {t("settings.resetPairing")}
        </button>
        {newCode && (
          <p>
            {t("settings.newCode", { code: "" })}
            <code className="select-all">{newCode}</code>
          </p>
        )}
      </section>
      <section>
        <h3>{t("settings.keepalive")}</h3>
        <p className="muted">{t("settings.keepaliveHelp")}</p>
        {isAndroidApp() && (
          <div className="button-row">
            <button className="btn" onClick={openTerminalApp}>
              {t("conn.openTerminal")}
            </button>
            <button className="btn" onClick={openBatterySettings}>
              {t("settings.batterySettings")}
            </button>
          </div>
        )}
      </section>
      <section>
        <h3>{t("settings.onboarding")}</h3>
        <button className="btn" onClick={onOpenOnboarding}>
          {t("settings.openOnboarding")}
        </button>
      </section>
    </div>
  );
}

/** GitHub device flow (spec「GitHub 登录」): the backend runs `gh auth login --web`; the code and page are shown here. */
function GithubLogin({ backend }: { backend: Backend }) {
  const { t, lang } = useI18n();
  const flow = backend.state?.auth?.github_login as { status: string; code?: string; url?: string; error?: string } | null | undefined;
  const loggedIn = !!backend.state?.auth?.github?.logged_in;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const start = async () => {
    setBusy(true);
    setErr(null);
    try {
      await backend.action("github.start");
    } catch (e: any) {
      setErr(translateError(lang, e.message));
    } finally {
      setBusy(false);
    }
  };
  if (flow?.status === "waiting") {
    return (
      <div className="gh-login">
        <p>{t("github.enterCode")}</p>
        <p>
          <code className="gh-code select-all">{flow.code}</code>
        </p>
        <div className="button-row">
          <a className="btn primary" href={flow.url} target="_blank" rel="noreferrer">
            {t("github.openPage")}
          </a>
          <button className="btn" onClick={() => backend.action("github.cancel")}>
            {t("common.cancel")}
          </button>
        </div>
        <p className="muted">{t("github.waiting")}</p>
      </div>
    );
  }
  return (
    <div className="gh-login">
      {flow?.status === "done" && <div className="notice">{t("github.done")}</div>}
      {flow?.status === "error" && <div className="notice error">{translateError(lang, flow.error || "")}</div>}
      {err && <div className="notice error">{err}</div>}
      <button className="btn" disabled={busy} onClick={start}>
        {loggedIn ? t("github.signInAgain") : t("github.signIn")}
      </button>
      {busy && <span className="spinner" />}
    </div>
  );
}
