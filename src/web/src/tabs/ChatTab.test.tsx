// @vitest-environment happy-dom
/** Chat tab: a message the backend refuses while Claude starts a turn comes back into the box (code review #46). */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import type { Connection, Hardware } from "../adapters/types";
import { Backend } from "../backend";
import { I18nContext, translate } from "../i18n";
import { ChatTab } from "./ChatTab";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("puts a refused message back into the box", async () => {
  const sent: any[] = [];
  const conn: Connection = { open() {}, close() {}, send: (m: object) => void sent.push(m), onMessage: () => {}, onOpen: () => {}, onClose: () => {} };
  const hw: Hardware = { caps: { serial: true, msc: false }, mode: "browser", handle: async () => ({}) };
  const backend = new Backend(conn, hw, "t");
  backend.start();
  conn.onMessage({ type: "hello.ok" });
  conn.onMessage({ type: "state", project: { id: "p", permission_level: "write_protect" }, device: { attached: true }, agent: { running: false } });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = () =>
    act(() =>
      root.render(
        <I18nContext.Provider value={{ lang: "en", t: (k: string, v?: Record<string, string | number>) => translate("en", k, v) } as any}>
          <ChatTab backend={backend} />
        </I18nContext.Provider>,
      ),
    );
  render();
  const box = host.querySelector("textarea") as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(box, "second message");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => (host.querySelector("button.btn.primary.icon") as HTMLElement).click());
  expect(sent.at(-1)).toEqual({ type: "user_message", text: "second message" });
  expect((host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
  act(() => conn.onMessage({ type: "agent_event", kind: "item", item: { id: "n1", kind: "notice", level: "error", text: "agent_busy" } }));
  render();
  expect((host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("second message");
  expect(host.textContent).toContain("not sent");
  act(() => root.unmount());
  host.remove();
});
