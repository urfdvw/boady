// @vitest-environment happy-dom
/** Settings: GitHub device-flow login (spec「GitHub 登录」). */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { Backend } from "../backend";
import { I18nContext, translate } from "../i18n";
import { SettingsTab } from "./SettingsTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let cleanup: (() => void) | null = null;
afterEach(() => cleanup?.());

function render(auth: any, onAction: (name: string) => Promise<any> = async () => ({})) {
  const calls: string[] = [];
  const backend = {
    state: { version: "0.1.0", auth },
    action: (name: string) => {
      calls.push(name);
      return onAction(name);
    },
    setToken: () => {},
  } as unknown as Backend;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const draw = (b: Backend) =>
    act(() =>
      root.render(
        <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
          <SettingsTab backend={b} onOpenOnboarding={() => {}} onLanguage={() => {}} />
        </I18nContext.Provider>,
      ),
    );
  draw(backend);
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  return { host, calls, backend, draw };
}

const claude = { logged_in: true, cli: "/usr/bin/claude", token_file: true };
const button = (host: HTMLElement, text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement | undefined;

it("starts the device flow and shows the code with a link to GitHub's device page", async () => {
  const { host, calls } = render({ claude, github: { installed: true, logged_in: false }, github_login: null });
  await act(async () => button(host, "Sign in to GitHub")!.click());
  expect(calls).toContain("github.start");
});

it("while waiting: the one-time code, the device page and Cancel", async () => {
  const { host, calls } = render({
    claude,
    github: { installed: true, logged_in: false },
    github_login: { status: "waiting", code: "AB12-CD34", url: "https://github.com/login/device" },
  });
  expect(host.querySelector(".gh-code")!.textContent).toBe("AB12-CD34");
  const link = [...host.querySelectorAll("a")].find((a) => a.textContent === "Open github.com/login/device")!;
  expect(link.getAttribute("href")).toBe("https://github.com/login/device");
  expect(link.getAttribute("target")).toBe("_blank");
  await act(async () => button(host, "Cancel")!.click());
  expect(calls).toContain("github.cancel");
});

it("shows the end of the flow: signed in, or the error with its detail", () => {
  const ok = render({ claude, github: { installed: true, logged_in: true }, github_login: { status: "done" } });
  expect(ok.host.textContent).toContain("Signed in to GitHub");
  expect(button(ok.host, "Sign in to GitHub again")).toBeTruthy();
  cleanup!();
  const bad = render({ claude, github: { installed: true, logged_in: false }, github_login: { status: "error", error: "gh_failed: expired" } });
  expect(bad.host.textContent).toContain("The GitHub sign-in failed. (expired)");
});

it("a missing gh offers no sign-in", () => {
  const { host } = render({ claude, github: { installed: false, logged_in: false }, github_login: null });
  expect(button(host, "Sign in to GitHub")).toBeUndefined();
});
