import { afterEach, describe, expect, it, vi } from "vitest";
import { Backend } from "../backend";
import type { Hardware } from "./types";
import { WebSocketConnection } from "./websocket";

/** A browser WebSocket stand-in: close() fires onclose later, as browsers do. */
class FakeSocket {
  static OPEN = 1;
  static made: FakeSocket[] = [];
  readyState = 0;
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.made.push(this);
  }
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  close() {
    this.readyState = 3;
    setTimeout(() => this.onclose?.(), 5);
  }
  accept() {
    this.readyState = 1;
    this.onopen?.();
    this.onmessage?.({ data: JSON.stringify({ type: "hello.ok" }) });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeSocket.made = [];
});

const hw: Hardware = { caps: { serial: false, msc: false }, mode: "nohw", handle: async () => ({}) };

describe("the page's own close of the connection (review 2026-12-06 round 3 #5)", () => {
  const ways: [string, (b: Backend, ws: FakeSocket) => void][] = [
    ["reconnect", (b) => b.reconnect()],
    ["new pairing code", (b) => b.pair("new-token")],
    ["replaced by another window", (_b, ws) => ws.onmessage?.({ data: JSON.stringify({ type: "replaced" }) })],
    ["refused token", (_b, ws) => ws.onmessage?.({ data: JSON.stringify({ type: "hello.error" }) })],
  ];
  for (const [name, closeIt] of ways) {
    it(`fails the actions on their way (${name}); they never hang`, async () => {
      vi.stubGlobal("WebSocket", FakeSocket);
      const b = new Backend(new WebSocketConnection("ws://x/ws"), hw, "token");
      b.start();
      const ws = FakeSocket.made[0];
      ws.accept();
      expect(b.status).toBe("connected");
      const write = b.action("file.write", { path: "src/code.py", text: "x" });
      const outcome = write.then(
        () => "answered",
        (e: Error) => e.message,
      );
      closeIt(b, ws);
      await new Promise((r) => setTimeout(r, 20)); // the socket's own close event has come too
      expect(await Promise.race([outcome, new Promise((r) => setTimeout(() => r("still waiting"), 50))])).toBe("disconnected");
    });
  }

  it("the close is reported once, not again when the socket's close event comes", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const c = new WebSocketConnection("ws://x/ws");
    let closes = 0;
    c.onClose = () => closes++;
    c.open();
    FakeSocket.made[0].accept();
    c.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(closes).toBe(1);
    c.close(); // nothing open any more
    expect(closes).toBe(1);
    expect(FakeSocket.made.length).toBe(1); // a close by the page does not reconnect
  });
});
