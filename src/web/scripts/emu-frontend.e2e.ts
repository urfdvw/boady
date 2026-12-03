/// <reference types="node" />
/**
 * End-to-end without hardware: acts as the boady frontend (the real Backend
 * client + DeviceManager) with a virtual board (emulated Pico), against a running
 * backend and real Claude Code.
 *
 *   python run.py                                   # in another terminal (logged in to Claude)
 *   BOADY_E2E_TYPE=circuitpython npm run e2e:emu    # or micropython
 *   BOADY_E2E_PROMPT="..." npm run e2e:emu          # optional chat turn
 *
 * Flow (D51, D52, D49): make a virtual board (its firmware from BOADY_E2E_TYPE),
 * connect it (no identification; CircuitPython: the filesystem check), open the
 * project e2e-<type> (create it, or open it from the list: it is rebound to this
 * board), answer the first-sync question (BOADY_E2E_SYNC: to_board, the default,
 * to_local or none), check the mirror and the unsaved files; on MicroPython also a
 * file written by the board: read the board, don't save it (it lands in the local
 * git), then save its deletion. A local edit is reported by the watcher
 * (files.changed). With a prompt, the turn must end without an error notice and the
 * board's REPL output must contain BOADY_E2E_EXPECT.
 *
 * Env: BOADY_URL (default ws://127.0.0.1:8765/ws), BOADY_TOKEN (default
 * ~/.boady/token), BOADY_E2E_PROJECT (project name, default e2e-<type>),
 * BOADY_E2E_PERMISSION (write_protect, the default, or auto), BOADY_E2E_APPROVE:
 * "none" (default, every approval is denied), "all", or a comma list of tool
 * names (e.g. "mcp__boady__sync_to_device").
 */
import "fake-indexeddb/auto";
import { readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { expect, it } from "vitest";
import { WebSocketConnection } from "../src/adapters/websocket";
import { Backend } from "../src/backend";
import { DeviceManager } from "../src/hw/device";
import { createBoard, fromHex } from "../src/hw/emulator/browser";
import { EmulatorLink, InProcessHost } from "../src/hw/emulator/link";
import { PicoMachine } from "../src/hw/emulator/pico";

const type = (process.env.BOADY_E2E_TYPE ?? "circuitpython") as "circuitpython" | "micropython";
const firmware = {
  micropython: "micropython-rpi_pico-1.29.0.uf2",
  circuitpython: "circuitpython-raspberry_pi_pico-10.3.2.uf2",
}[type];
const url = process.env.BOADY_URL ?? "ws://127.0.0.1:8765/ws";
const token = process.env.BOADY_TOKEN ?? readFileSync(`${homedir()}/.boady/token`, "utf8").trim();
const project = process.env.BOADY_E2E_PROJECT ?? `e2e-${type}`;
const syncDirection = (process.env.BOADY_E2E_SYNC ?? "to_board") as "to_board" | "to_local" | "none";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, fn: () => T | undefined | null | false, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(100);
  }
}

it(`virtual ${type} board end to end`, async () => {
  const dm = new DeviceManager();
  const backend = new Backend(new WebSocketConnection(url), dm, token);
  backend.start();
  await until("backend connection", () => backend.status === "connected" && backend.state, 10000);
  const claude = await until("Claude login status", () => backend.state?.auth.claude, 60000);
  expect(claude.logged_in, "log in to Claude first (the app's login page, or claude setup-token)").toBe(true);
  console.log(`[e2e] connected and logged in; making a ${type} virtual board`);

  // a new virtual board (a new machine ID every run: the project is rebound to it)
  const vb = await createBoard({ name: `e2e ${type}`, runtime: type });
  const fw = new Uint8Array(readFileSync(new URL(`../public/emulator/firmware/${firmware}`, import.meta.url)));
  const pico = new PicoMachine({ firmware: fw, uid: fromHex(vb.uid) });
  const host = new InProcessHost(pico);
  pico.start();
  await host.ready();
  const approve = (process.env.BOADY_E2E_APPROVE ?? "none").split(",").map((s) => s.trim());
  const allowed = (name: string) => approve.includes("all") || approve.includes(name);
  const answered = new Set<string>();
  /** Answer every new approval card by the BOADY_E2E_APPROVE policy. */
  const answer = () => {
    for (const p of backend.pending.values()) {
      if (answered.has(p.request_id)) continue;
      answered.add(p.request_id);
      const ok = allowed(p.tool);
      console.log(`[e2e] ${ok ? "approving" : "denying"} ${p.tool}`);
      backend.reply(p.request_id, ok);
    }
  };
  const t0 = Date.now();
  await dm.connectEmulator(new EmulatorLink(host, { runtime: type, firmware, board: vb.id }, async () => {}), {
    id: vb.id,
    name: vb.name,
    uid: vb.uid,
    runtime: vb.runtime,
    version: vb.version,
    mpy: vb.mpy,
  });
  const dev = await until("board known", () => (backend.state?.device.uid ? backend.state.device : null), 10000);
  console.log(`[e2e] virtual board attached in ${Date.now() - t0} ms (no identification): uid=${dev.uid} runtime=${dev.runtime}`);
  expect(dev.uid).toBe(vb.uid);
  expect(dev.runtime).toBe(type);
  expect(dev.virtual).toBe(vb.id);

  if (type === "circuitpython") {
    const fs = await dm.checkFs();
    console.log(`[e2e] CircuitPython filesystem: ${JSON.stringify(fs)}`);
    expect(fs.readonly || fs.canSwitch, "a way to write the files").toBe(true);
    dm.setFs(fs.readonly ? "switch" : "serial");
  }

  // a new board: the backend asks which project
  await until("project selection", () => backend.selectRequired, 20000);
  const existing = backend.state!.projects.find((p) => p.name === project);
  if (existing) {
    await backend.action("project.select", { id: existing.id });
    console.log(`[e2e] opened ${project} from the list (rebound to the new board)`);
  } else {
    await backend.action("project.create", { name: project });
    console.log(`[e2e] created ${project}`);
  }
  await until("project open", () => backend.state?.project?.name === project, 20000);
  expect(backend.state!.project!.board_uid).toBe(vb.uid);
  expect(backend.state!.project!.type).toBe(type);
  const board = await until("mirror of this board", () => (backend.state?.board.complete && !backend.state.board.stale ? backend.state.board : null), 180000);
  console.log(`[e2e] board read: ${board.status.length} unsaved: ${board.status.map((e) => `${e.status}:${e.path}`).join(", ")}`);

  if (backend.state!.project!.initial_sync_pending) {
    const r = await backend.action("project.initial_sync", { direction: syncDirection });
    console.log(`[e2e] first sync ${syncDirection}: ${JSON.stringify(r).slice(0, 200)}`);
    await until("first sync recorded", () => !backend.state?.project?.initial_sync_pending, 10000);
    if (syncDirection !== "none") await until("nothing unsaved", () => backend.state?.board.status.length === 0, 60000);
  }
  await backend.action("project.set_permission", { level: process.env.BOADY_E2E_PERMISSION ?? "write_protect" });

  // seamless local git: a change made outside the app is reported by the watcher
  const changed: string[][] = [];
  const off = backend.onFilesChanged((paths) => changed.push(paths));
  writeFileSync(join(backend.state!.project!.dir, "src", "e2e_note.txt"), `e2e ${Date.now()}\n`);
  await until("files.changed", () => changed.some((p) => p.includes("src/e2e_note.txt")), 10000);
  await until("unsaved A", () => backend.state?.board.status.find((e) => e.path === "e2e_note.txt" && e.status === "local_only"), 10000);
  await backend.action("board.save", { paths: ["e2e_note.txt"] });
  await until("saved", () => !backend.state?.board.status.some((e) => e.path === "e2e_note.txt"), 30000);
  console.log("[e2e] a file written outside the app showed up and was saved on its own");
  off();

  if (type === "micropython") {
    // a file the board's program writes: read the board, don't save it (local takes it)
    const at = dm.history.repl.text().length;
    await dm.consoleWrite("repl", "\x03");
    await sleep(300);
    await dm.consoleWrite("repl", "f=open('e2e_log.txt','w');f.write('from the board');f.close();print('LOG'+'GED')\r");
    await until("board wrote", () => dm.history.repl.text().slice(at).includes("LOGGED"), 20000);
    const refreshed = await backend.action("board.refresh");
    expect(refreshed.board_only).toContain("e2e_log.txt");
    await until("unsaved D", () => backend.state?.board.status.find((e) => e.path === "e2e_log.txt" && e.status === "board_only"), 10000);
    await backend.action("board.discard", { paths: ["e2e_log.txt"] });
    expect((await backend.action("file.read", { path: "src/e2e_log.txt" })).text).toBe("from the board");
    await backend.action("file.delete", { path: "src/e2e_log.txt" });
    await until("unsaved D again", () => backend.state?.board.status.find((e) => e.path === "e2e_log.txt"), 10000);
    const saved = await backend.action("board.save", { paths: ["e2e_log.txt"] });
    expect(saved.deleted).toEqual(["e2e_log.txt"]);
    console.log("[e2e] board-written file: discarded into local, then its deletion saved");
  }

  const prompt = process.env.BOADY_E2E_PROMPT;
  if (prompt) {
    const before = backend.items.length;
    const replBefore = dm.history.repl.text().length;
    backend.sendMessage(prompt);
    await until("turn start", () => backend.running, 30000);
    await until("turn end", () => {
      answer();
      return !backend.running;
    }, 900000);
    const turn = backend.items.slice(before);
    for (const i of turn) {
      if (i.kind === "assistant") console.log(`[claude] ${i.text}`);
      else if (i.kind === "tool_use") console.log(`[tool] ${i.name} ${JSON.stringify(i.input).slice(0, 160)}`);
      else if (i.kind === "tool_result") console.log(`[result]${i.is_error ? " ERROR" : ""} ${i.content.slice(0, 200).replace(/\n/g, " ")}`);
      else if (i.kind === "notice") console.log(`[notice] ${i.text}`);
      else if (i.kind === "permission") console.log(`[approval] ${i.tool}`);
    }
    const cards = turn.filter((i) => i.kind === "permission");
    if ((process.env.BOADY_E2E_PERMISSION ?? "write_protect") === "auto") expect(cards, "fully automatic: no approval cards").toEqual([]);
    else expect(cards.every((c) => c.kind === "permission" && c.tool === "mcp__boady__sync_to_device"), "write protect: only saving asks").toBe(true);
    const errors = turn.filter((i) => i.kind === "notice" && i.level === "error");
    expect(errors, "the turn must not end with an error").toEqual([]);
    const expectText = process.env.BOADY_E2E_EXPECT;
    if (expectText) {
      const output = dm.history.repl.text().slice(replBefore);
      expect(output, "board output during the turn").toContain(expectText);
      console.log(`[e2e] board printed ${JSON.stringify(expectText)}`);
    }
  }
  await dm.disconnect(false);
  pico.stop();
}, 1200000);
