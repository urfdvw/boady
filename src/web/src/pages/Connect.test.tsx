// @vitest-environment happy-dom
/** The connect page's board choice shows why the last board went away (review 2026-12-05 #3, P2). */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import type { Backend } from "../backend";
import type { DeviceManager } from "../hw/device";
import { I18nContext, translate } from "../i18n";
import { Connect } from "./Connect";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("a virtual board's last image that was not stored is said in the user's language", () => {
  const dm = {
    attached: false,
    caps: { serial: true, msc: false },
    error: "flash_not_saved: QuotaExceededError",
    subscribe: () => () => {},
    getVersion: () => 0,
  } as unknown as DeviceManager;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <I18nContext.Provider value={{ lang: "zh", t: (k: string, v?: Record<string, string | number>) => translate("zh", k, v) } as any}>
        <Connect backend={{ state: null } as unknown as Backend} hw={dm} />
      </I18nContext.Provider>,
    ),
  );
  expect(host.querySelector(".notice.error")?.textContent).toBe(`${translate("zh", "err.flash_not_saved")} (QuotaExceededError)`);
  act(() => root.unmount());
  host.remove();
});
