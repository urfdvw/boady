import { describe, expect, it } from "vitest";
import type { Connection, Hardware } from "./adapters/types";
import { Backend } from "./backend";
import { fromUtf8 } from "./hw/bytes";
import { DeviceManager } from "./hw/device";

class FakeConn implements Connection {
  sent: any[] = [];
  opened = 0;
  onMessage: (m: any) => void = () => {};
  onOpen: () => void = () => {};
  onClose: () => void = () => {};
  open() {
    this.opened++;
    this.onOpen();
  }
  close() {}
  send(m: object) {
    this.sent.push(m);
  }
}

function setup() {
  const conn = new FakeConn();
  const signals: AbortSignal[] = [];
  let finish: (v: any) => void = () => {};
  const hw: Hardware = {
    caps: { serial: true, msc: false },
    mode: "browser",
    handle: (_op, _p, signal) => {
      signals.push(signal);
      return new Promise((res) => (finish = res));
    },
  };
  const b = new Backend(conn, hw, "old-token");
  b.start();
  conn.onMessage({ type: "hello.ok" });
  return { b, conn, hw, signals, done: (v: any) => finish(v) };
}

describe("backend client review fixes", () => {
  it("aborts hardware work on disconnect and drops its late reply (finding 5)", async () => {
    const { conn, signals, done } = setup();
    conn.onMessage({ type: "hw.request", id: "hw1", op: "fs.apply", params: {} });
    expect(signals[0].aborted).toBe(false);
    conn.onClose();
    expect(signals[0].aborted).toBe(true);
    conn.onOpen(); // reconnected
    done({ written: [] });
    await new Promise((r) => setTimeout(r, 0));
    expect(conn.sent.some((m) => m.type === "hw.response")).toBe(false);
  });

  it("aborts hardware work and releases the hardware when replaced by another frontend", () => {
    const { conn, signals, hw } = setup();
    let released = 0;
    hw.release = () => released++;
    conn.onMessage({ type: "hw.request", id: "hw1", op: "fs.read_all", params: {} });
    conn.onMessage({ type: "replaced" });
    expect(signals[0].aborted).toBe(true);
    expect(released).toBe(1); // code review, #23
  });

  it("forgets approvals across a reconnect; the backend re-sends those still waiting (code review #27)", () => {
    const { b, conn } = setup();
    conn.onMessage({ type: "permission_request", request_id: "r1", kind: "tool", tool: "x", input: {} });
    conn.onMessage({ type: "permission_request", request_id: "r2", kind: "tool", tool: "y", input: {} });
    expect(b.pending.size).toBe(2);
    conn.onClose();
    conn.onOpen();
    conn.onMessage({ type: "hello.ok" });
    conn.onMessage({ type: "permission_request", request_id: "r2", kind: "tool", tool: "y", input: {} });
    expect([...b.pending.keys()]).toEqual(["r2"]);
  });

  it("action ids differ between page loads (review 2, finding 7)", () => {
    const a = setup();
    const b = setup();
    a.b.action("state.refresh");
    b.b.action("state.refresh");
    const id = (s: ReturnType<typeof setup>) => s.conn.sent.find((m) => m.type === "action").id;
    expect(id(a)).not.toBe(id(b));
  });

  it("uses a reset pairing code on the next reconnect (finding 10)", () => {
    const { b, conn } = setup();
    b.setToken("new-token");
    conn.onClose();
    conn.onOpen();
    const hellos = conn.sent.filter((m) => m.type === "hello");
    expect(hellos[hellos.length - 1].token).toBe("new-token");
  });
});

describe("chat state (review 7, coverage)", () => {
  it("builds the chat from history, items, deltas and turns", () => {
    const { b, conn } = setup();
    conn.onMessage({ type: "agent_event", kind: "history", items: [{ id: "u1", kind: "user", text: "hi" }], running: true, partial: "Wor" });
    expect(b.items.map((i) => i.id)).toEqual(["u1"]);
    expect(b.running).toBe(true);
    conn.onMessage({ type: "agent_event", kind: "delta", text: "king" });
    expect(b.partial).toBe("Working");
    conn.onMessage({ type: "agent_event", kind: "item", item: { id: "a1", kind: "assistant", text: "Working on it" } });
    expect(b.partial).toBe("");
    conn.onMessage({ type: "agent_event", kind: "turn_end", result: {} });
    expect(b.running).toBe(false);
    conn.onMessage({ type: "agent_event", kind: "turn_start" });
    expect(b.running).toBe(true);
    // a state without a project clears the chat
    conn.onMessage({ type: "state", project: null, device: {}, serial: { lock: {} } });
    expect(b.items).toEqual([]);
  });

  it("merges a re-sent approval into one card and resolves it", () => {
    const { b, conn } = setup();
    const req = { type: "permission_request", request_id: "perm1", kind: "tool", tool: "mcp__boady__sync_to_device", input: {} };
    conn.onMessage({ type: "agent_event", kind: "history", items: [{ id: "perm1", kind: "permission", request_id: "perm1", status: "pending" }] });
    conn.onMessage(req); // re-sent after a reconnect
    conn.onMessage(req);
    expect(b.items.filter((i) => i.id === "perm1")).toHaveLength(1);
    expect(b.pending.has("perm1")).toBe(true);
    b.reply("perm1", true);
    expect(conn.sent[conn.sent.length - 1]).toEqual({ type: "permission_reply", request_id: "perm1", allow: true });
    conn.onMessage({ type: "agent_event", kind: "permission_resolved", request_id: "perm1", allowed: true });
    expect(b.pending.has("perm1")).toBe(false);
    expect((b.items.find((i) => i.id === "perm1") as any).status).toBe("allowed");
    // a new request that is not in the history yet becomes a card
    conn.onMessage({ ...req, request_id: "perm2" });
    expect((b.items.find((i) => i.id === "perm2") as any).status).toBe("pending");
  });

  it("marks a turn that ended while the chat was hidden", () => {
    const { b, conn } = setup();
    b.setChatVisible(false);
    conn.onMessage({ type: "agent_event", kind: "turn_end", result: {} });
    expect(b.turnEndedUnseen).toBe(true);
    b.setChatVisible(true);
    expect(b.turnEndedUnseen).toBe(false);
    conn.onMessage({ type: "agent_event", kind: "turn_end", result: {} });
    expect(b.turnEndedUnseen).toBe(false);
  });

  it("routes action results to their caller and fails them on disconnect", async () => {
    const { b, conn } = setup();
    const ok = b.action("state.refresh");
    const bad = b.action("git.push");
    const lost = b.action("lib.list");
    const [a1, a2] = conn.sent.filter((m) => m.type === "action");
    conn.onMessage({ type: "action.result", id: a2.id, ok: false, error: "no remote" });
    conn.onMessage({ type: "action.result", id: a1.id, ok: true, result: { x: 1 } });
    conn.onMessage({ type: "action.result", id: "someone-else", ok: true, result: {} }); // ignored
    await expect(ok).resolves.toEqual({ x: 1 });
    await expect(bad).rejects.toThrow("no remote");
    conn.onClose();
    await expect(lost).rejects.toThrow("disconnected");
    await expect(b.action("state.refresh")).rejects.toThrow("not connected");
  });

  it("answers hardware requests and stops the ones the backend cancels", async () => {
    const { conn, signals, done } = setup();
    conn.onMessage({ type: "hw.request", id: "hw1", op: "fs.read_all", params: {} });
    conn.onMessage({ type: "hw.cancel", ids: ["hw1", "unknown"] });
    expect(signals[0].aborted).toBe(true);
    done({ files: {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(conn.sent.find((m) => m.type === "hw.response")).toEqual({ type: "hw.response", id: "hw1", ok: true, result: { files: {} } });
  });

  it("keeps a select-required card until dismissed or a new hello", () => {
    const { b, conn } = setup();
    conn.onMessage({ type: "project.select_required", reason: "unknown_board", uid: "U" });
    expect(b.selectRequired.reason).toBe("unknown_board");
    b.dismissSelect();
    expect(b.selectRequired).toBeNull();
    conn.onMessage({ type: "project.select_required", reason: "runtime_mismatch" });
    conn.onMessage({ type: "hello.ok" });
    expect(b.selectRequired).toBeNull();
  });
});


describe("project-scoped actions (review 13, finding 1)", () => {
  it("name the project the page shows", () => {
    const { b, conn } = setup();
    conn.onMessage({ type: "state", project: { id: "pA" }, device: {}, serial: { lock: {} } });
    b.action("file.write", { path: "src/x.py", text: "1" });
    b.action("git.commit_push", { message: "m" });
    b.action("board.save", { paths: ["code.py"] });
    b.action("project.set_permission", { level: "auto" });
    b.action("project.select", { id: "pB" });
    b.action("prefs.set", { language: "en" });
    const sent = conn.sent.filter((m) => m.type === "action").map((m) => [m.action, m.params.project]);
    expect(sent).toEqual([
      ["file.write", "pA"],
      ["git.commit_push", "pA"],
      ["board.save", "pA"],
      ["project.set_permission", "pA"],
      ["project.select", undefined],
      ["prefs.set", undefined],
    ]);
  });
});

describe("files changed on disk (D49)", () => {
  it("are passed to the subscribers until they unsubscribe", () => {
    const { conn, b } = setup();
    const got: [string[], string][] = [];
    const off = b.onFilesChanged((paths, project) => got.push([paths, project]));
    conn.onMessage({ type: "files.changed", project: "pA", paths: ["src/code.py"] });
    off();
    conn.onMessage({ type: "files.changed", project: "pA", paths: ["src/other.py"] });
    expect(got).toEqual([[["src/code.py"], "pA"]]);
  });
});

describe("hardware requests on a real DeviceManager (review 2026-12-05 #2, P2)", () => {
  it("a serial write cancelled while it waits for the port is never written", async () => {
    const conn = new FakeConn();
    const dm = new DeviceManager();
    const b = new Backend(conn, dm, "token");
    dm.bind({ send: (m) => conn.send(m), state: () => b.state });
    b.start();
    conn.onMessage({ type: "hello.ok" });
    const written: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    (dm as any).conns = {
      repl: {
        info: {},
        port: null,
        onData: () => {},
        onLost: () => {},
        async write(d: Uint8Array) {
          written.push(fromUtf8(d));
          if (written.length === 1) await held; // the first write takes its time
        },
        close: async () => {},
      },
    };
    conn.onMessage({ type: "hw.request", id: "w1", op: "serial.write", params: { port: "repl", data: "first" } });
    conn.onMessage({ type: "hw.request", id: "w2", op: "serial.write", params: { port: "repl", data: "second" } });
    await new Promise((r) => setTimeout(r, 0));
    conn.onMessage({ type: "hw.cancel", ids: ["w2"] }); // Stop, while the second one waits
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(written).toEqual(["first"]);
    const replies = conn.sent.filter((m) => m.type === "hw.response");
    expect(replies).toContainEqual({ type: "hw.response", id: "w1", ok: true, result: {} });
    expect(replies).toContainEqual({ type: "hw.response", id: "w2", ok: false, error: "cancelled" });
  });
});
