import { useState } from "react";
import type { Backend } from "../backend";
import { translateError, useI18n } from "../i18n";

/**
 * Claude login (D51): required before the connect screen. The backend runs
 * ``claude setup-token``; the user opens the link, signs in and pastes the code
 * back. A long-lived token can also be pasted directly.
 */
export function Login({ backend, embedded = false }: { backend: Backend; embedded?: boolean }) {
  const { t, lang } = useI18n();
  const claude = backend.state?.auth.claude;
  const [url, setUrl] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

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
  const start = () => run("start", async () => setUrl((await backend.action("login.start")).url));
  const submit = () =>
    run("code", async () => {
      await backend.action("login.code", { code: code.trim() });
      setUrl(null);
      setCode("");
    });
  const paste = () =>
    run("token", async () => {
      await backend.action("login.token", { token: token.trim() });
      setToken("");
    });
  // a login made outside boady (e.g. `claude /login` in a terminal; code review #7)
  const recheck = () => run("status", async () => void (await backend.action("login.status")));
  const cancel = () => {
    backend.action("login.cancel").catch(() => {});
    setUrl(null);
  };

  const body = (
    <>
      {!embedded && <h1>boady</h1>}
      <h3>{t("login.title")}</h3>
      <p className="muted">{t("login.help")}</p>
      {claude?.error === "claude_missing" && <div className="notice error">{t("login.cliMissing")}</div>}
      {error && <div className="notice error">{error}</div>}
      {!url ? (
        <div className="button-row">
          <button className="btn primary" disabled={!!busy || claude?.error === "claude_missing"} onClick={start}>
            {t("login.start")}
          </button>
          <button className="btn" disabled={!!busy} onClick={recheck}>
            {t("login.recheck")}
          </button>
          {(busy === "start" || busy === "status") && <span className="spinner" />}
        </div>
      ) : (
        <div className="login-steps">
          <p>{t("login.openLink")}</p>
          <a className="btn" href={url} target="_blank" rel="noreferrer">
            {t("login.link")}
          </a>
          <form
            className="pair-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (code.trim()) submit();
            }}
          >
            <input value={code} autoFocus placeholder={t("login.code")} onChange={(e) => setCode(e.target.value)} />
            <button className="btn primary" type="submit" disabled={!!busy || !code.trim()}>
              {t("login.submit")}
            </button>
            <button className="btn" type="button" onClick={cancel}>
              {t("common.cancel")}
            </button>
          </form>
          {busy === "code" && <span className="spinner" />}
        </div>
      )}
      <details className="login-token">
        <summary>{t("login.tokenTitle")}</summary>
        <p className="muted small">{t("login.tokenHelp")}</p>
        <form
          className="pair-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (token.trim()) paste();
          }}
        >
          <input value={token} type="password" placeholder="sk-ant-oat01-…" onChange={(e) => setToken(e.target.value)} />
          <button className="btn" type="submit" disabled={!!busy || !token.trim()}>
            {t("login.saveToken")}
          </button>
        </form>
      </details>
    </>
  );
  return embedded ? <div className="login-embedded">{body}</div> : <div className="center-page login">{body}</div>;
}
