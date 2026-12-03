import EXCLUDE from "../../../shared/sync_exclude.json";

/** Files never synced in either direction; one list with the backend (src/shared, D47). */
const EXCLUDE_NAMES = new Set(EXCLUDE.names);
const EXCLUDE_FOLDED = new Set(EXCLUDE.folded_names.map((n) => n.toLowerCase()));

export function excluded(path: string): boolean {
  const p = path.replace(/^\/+|\/+$/g, "");
  if (EXCLUDE.root_files.includes(p)) return true;
  return p
    .split("/")
    .some(
      (part) =>
        EXCLUDE_NAMES.has(part) || EXCLUDE.prefixes.some((x) => part.startsWith(x)) || EXCLUDE_FOLDED.has(part.replace(/[. ]+$/, "").toLowerCase()),
    );
}

/** UID line of boot_out.txt (CircuitPython), e.g. "UID:4150325537323115". */
export function bootOutUid(text: string): string | null {
  const m = text.match(/^UID:\s*([0-9A-Fa-f]+)\s*$/m);
  return m ? m[1].toUpperCase() : null;
}
