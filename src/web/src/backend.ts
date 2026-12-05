import { useSyncExternalStore } from "react";
import type { Connection, Hardware } from "./adapters/types";
import { notifyInBackground } from "./android";

export type ProjectType = "circuitpython" | "micropython";

export type PermissionLevel = "write_protect" | "auto";

export interface ProjectInfo {
  id: string;
  name: string;
  type: ProjectType;
  board_uid: string | null;
  /** D50: two levels; only the agent's save to the board asks in write_protect. */
  permission_level: PermissionLevel;
  /** D51: the one initial sync question after create / clone is still open. */
  initial_sync_pending: boolean;
  last_opened: number | null;
  created_at: number;
  dir: string;
}

export interface TreeEntry {
  path: string;
  dir: boolean;
  size?: number;
}

export interface GitChange {
  path: string;
  from?: string; // rename source
  status: "added" | "modified" | "deleted" | "renamed";
}

export interface Commit {
  hash: string;
  author: string;
  time: number;
  subject: string;
}

export interface DeviceInfo {
  attached: boolean;
  usb: Record<string, unknown>;
  ports: string[];
  uid: string | null;
  runtime: string | null;
  mpy_version: number | null;
  version: string | null;
  channel: string | null;
  /** id of the virtual board, null for a real board (D52) */
  virtual: string | null;
  /** CircuitPython filesystem access found by the frontend (D51) */
  fs: "serial" | "msc" | "switch" | null;
  identifying: boolean;
  error: string | null;
  last_sync: { time: number; direction: string; summary: Record<string, unknown> } | null;
}

/** One unsaved file: local git src/ and the mirror of the board differ (D49). */
export interface BoardEntry {
  path: string;
  status: "local_only" | "board_only" | "modified";
}

export interface BoardState {
  status: BoardEntry[];
  mirror_time: number | null;
  complete: boolean;
  /** the mirror does not describe the connected board (yet) */
  stale: boolean;
  /** the comparison failed (e.g. a folder of src/ cannot be read): the marks are unknown */
  error?: string;
}

export interface BackendState {
  version: string;
  prefs: { language?: string };
  projects: ProjectInfo[];
  project: ProjectInfo | null;
  device: DeviceInfo;
  serial: { lock: Record<string, string | null> };
  agent: { running: boolean };
  auth: { claude: any; github: any; github_login?: { status: "waiting" | "done" | "error"; code?: string; url?: string; error?: string } | null };
  tree: TreeEntry[];
  git: { status: GitChange[]; log: Commit[]; remotes: string[] };
  board: BoardState;
}

export type ChatItem =
  | { id: string; kind: "user" | "assistant"; text: string }
  | { id: string; kind: "tool_use"; tool_use_id: string; name: string; input: any }
  | { id: string; kind: "tool_result"; tool_use_id: string; content: string; is_error: boolean }
  | { id: string; kind: "notice"; level: string; text: string }
  | {
      id: string;
      kind: "permission";
      request_id: string;
      status: "pending" | "allowed" | "denied";
      tool?: string;
      input?: any;
    };

export type ConnStatus = "connecting" | "pairing" | "badtoken" | "connected" | "offline" | "replaced";

/** Paths (project-relative) changed on disk, from the backend's watcher. */
export type FilesListener = (paths: string[], project: string) => void;

const TOKEN_KEY = "boady.token";

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadToken(): string | null {
  try {
    return storage()?.getItem(TOKEN_KEY) ?? null;
  } catch {
    return null;
  }
}

export function saveToken(token: string | null): void {
  try {
    if (token) storage()?.setItem(TOKEN_KEY, token);
    else storage()?.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

/** Client for the backend protocol. Holds all state the UI renders. */
export class Backend {
  status: ConnStatus = "connecting";
  state: BackendState | null = null;
  items: ChatItem[] = [];
  partial = "";
  running = false;
  pending = new Map<string, any>(); // request_id -> permission_request
  selectRequired: any = null;
  /** set when a turn ends; cleared by the UI when the chat tab is visible */
  turnEndedUnseen = false;
  private lastSent: string | null = null;
  private unsent: string | null = null;
  chatVisible = true;

  private version = 0;
  private listeners = new Set<() => void>();
  private filesListeners = new Set<FilesListener>();
  private actions = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  /** Unique per page, so an answer meant for an older window can never match a request here. */
  private idPrefix = Math.random().toString(36).slice(2, 10);
  private hwAborts = new Map<string, AbortController>();
  private epoch = 0; // bumped on every disconnect

  constructor(private conn: Connection, private hw: Hardware, private token: string | null) {
    conn.onOpen = () => this.hello();
    conn.onClose = () => {
      if (this.status !== "replaced" && this.status !== "badtoken" && this.status !== "pairing") this.set({ status: "offline" });
      for (const [, a] of this.actions) a.reject(new Error("disconnected"));
      this.actions.clear();
      this.abortHardware();
    };
    conn.onMessage = (m) => this.onMessage(m);
    hw.bind?.({ send: (m) => this.conn.send(m), state: () => this.state });
  }

  start(): void {
    if (!this.token) {
      this.set({ status: "pairing" });
      return;
    }
    this.set({ status: "connecting" });
    this.conn.open();
  }

  /** New pairing code from Settings: used for every later reconnect. */
  setToken(token: string): void {
    this.token = token;
    saveToken(token);
  }

  pair(token: string): void {
    this.token = token.trim();
    saveToken(this.token);
    this.conn.close();
    this.start();
  }

  reconnect(): void {
    this.conn.close();
    this.start();
  }

  /** Files changed on disk (Claude, git, the user's other tools): the Files tab reloads them. */
  onFilesChanged(fn: FilesListener): () => void {
    this.filesListeners.add(fn);
    return () => this.filesListeners.delete(fn);
  }

  // --- store plumbing ---
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getVersion = () => this.version;
  private set(patch: Partial<Backend>) {
    Object.assign(this, patch);
    this.bump();
  }
  bump() {
    this.version++;
    for (const l of this.listeners) l();
  }

  private hello() {
    this.conn.send({ type: "hello", token: this.token, mode: this.hw.mode, hw: this.hw.caps });
  }

  // --- incoming ---
  private onMessage(m: any) {
    switch (m.type) {
      case "hello.ok":
        this.selectRequired = null; // re-sent by the backend if still pending
        this.pending.clear(); // likewise: approvals answered or dropped meanwhile must not stay (code review, #27)
        this.set({ status: "connected" });
        this.hw.onConnected?.();
        break;
      case "hello.error":
        saveToken(null);
        this.token = null;
        this.conn.close();
        this.set({ status: "badtoken" });
        break;
      case "replaced":
        this.abortHardware();
        this.conn.close();
        this.hw.release?.();
        this.set({ status: "replaced" });
        break;
      case "state":
        this.state = m as BackendState;
        if (!this.state.project) this.items = [];
        this.bump();
        break;
      case "agent_event":
        this.onAgentEvent(m);
        break;
      case "permission_request":
        this.pending.set(m.request_id, m);
        if (!this.items.some((i) => i.id === m.request_id)) {
          notifyInBackground("approval"); // APK in the background: the launcher dot
          const { type: _t, request_id, kind: _k, ...rest } = m;
          this.items = [...this.items, { id: request_id, kind: "permission", request_id, status: "pending", ...rest }];
        }
        this.bump();
        break;
      case "files.changed":
        for (const l of this.filesListeners) l(m.paths || [], m.project);
        break;
      case "project.select_required":
        this.selectRequired = m;
        this.bump();
        break;
      case "action.result": {
        const a = this.actions.get(m.id);
        if (a) {
          this.actions.delete(m.id);
          if (m.ok) a.resolve(m.result);
          else a.reject(new Error(m.error || "error"));
        }
        break;
      }
      case "hw.request":
        this.onHwRequest(m);
        break;
      case "hw.cancel":
        for (const id of m.ids || []) this.hwAborts.get(id)?.abort();
        break;
      case "error":
        console.warn("backend error:", m.error);
        break;
    }
  }

  private onAgentEvent(m: any) {
    switch (m.kind) {
      case "history":
        this.items = m.items || [];
        this.running = !!m.running;
        this.partial = m.partial || "";
        // pending approvals are re-sent separately; keep their status pending
        break;
      case "item":
        // a message sent while Claude was still starting a turn is refused: give its text
        // back to the chat box (code review #46)
        if (m.item.kind === "notice" && m.item.text === "agent_busy" && this.lastSent !== null) {
          this.unsent = this.unsent ? `${this.unsent}\n${this.lastSent}` : this.lastSent;
          this.lastSent = null;
        }
        this.items = [...this.items, m.item];
        if (m.item.kind === "assistant") this.partial = "";
        break;
      case "delta":
        this.partial += m.text;
        break;
      case "turn_start":
        this.running = true;
        this.partial = "";
        break;
      case "turn_end":
        this.running = false;
        this.partial = "";
        if (!this.chatVisible) this.turnEndedUnseen = true;
        notifyInBackground("turn_end");
        break;
      case "permission_resolved":
        this.pending.delete(m.request_id);
        this.items = this.items.map((i) =>
          i.kind === "permission" && i.request_id === m.request_id ? { ...i, status: m.allowed ? "allowed" : "denied" } : i,
        );
        break;
    }
    this.bump();
  }

  /**
   * The backend fails every pending hw request when the connection drops or is
   * replaced, so stop them here too; their late responses are never sent on a
   * newer connection (see ``epoch``).
   */
  private abortHardware() {
    this.epoch++;
    for (const ac of this.hwAborts.values()) ac.abort();
    this.hwAborts.clear();
  }

  private async onHwRequest(m: any) {
    const ac = new AbortController();
    const epoch = this.epoch;
    this.hwAborts.set(m.id, ac);
    let reply: object;
    try {
      const result = await this.hw.handle(m.op, m.params, ac.signal);
      reply = { type: "hw.response", id: m.id, ok: true, result };
    } catch (e: any) {
      reply = { type: "hw.response", id: m.id, ok: false, error: String(e?.message || e) };
    } finally {
      if (this.hwAborts.get(m.id) === ac) this.hwAborts.delete(m.id);
    }
    if (epoch === this.epoch) this.conn.send(reply);
  }

  // --- outgoing ---
  action<T = any>(action: string, params: object = {}): Promise<T> {
    const id = `${this.idPrefix}-${this.nextId++}`;
    // work on a project's files, git or board names the project this page shows; the backend
    // refuses it if another project is open by now (review 13)
    const project = this.state?.project?.id;
    if (project && /^(file|git|lib|board)\.|^project\.(set_permission|initial_sync)$/.test(action)) params = { project, ...params };
    return new Promise<T>((resolve, reject) => {
      if (this.status !== "connected") {
        reject(new Error("not connected"));
        return;
      }
      this.actions.set(id, { resolve, reject });
      this.conn.send({ type: "action", id, action, params });
    });
  }

  sendMessage(text: string) {
    this.lastSent = text;
    this.conn.send({ type: "user_message", text });
  }

  /** Takes the text of a message the backend refused (agent_busy), for the chat box. */
  takeUnsent(): string | null {
    const u = this.unsent;
    this.unsent = null;
    return u;
  }

  interrupt() {
    this.conn.send({ type: "interrupt" });
  }

  reply(requestId: string, allow: boolean) {
    this.conn.send({ type: "permission_reply", request_id: requestId, allow });
  }

  dismissSelect() {
    this.selectRequired = null;
    this.bump();
  }

  setChatVisible(v: boolean) {
    if (this.chatVisible === v) return;
    this.chatVisible = v;
    if (v) this.turnEndedUnseen = false;
    this.bump();
  }
}

/** Re-render on any backend change. */
export function useBackend(b: Backend): Backend {
  useSyncExternalStore(b.subscribe, b.getVersion);
  return b;
}
