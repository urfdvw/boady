/**
 * Seamless editing (D49): the editor writes to the local git 400 ms after the last
 * keystroke; there is no save-to-disk button. When the file changes on disk
 * (Claude, git, another tool) the new content is shown unless it is the echo of
 * our own write, or the user has typed something not yet written: then the
 * editor wins and its write lands last (last writer wins).
 */
export const AUTOSAVE_MS = 400;

export type DiskVerdict = "echo" | "replace" | "keep";

export class AutoSaver {
  /** content known to be on disk (last written by us or read) */
  written: string;
  /** typed and not written yet */
  private pending: string | null = null;
  /** being written right now */
  private inflight: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  error: string | null = null;

  constructor(
    private write: (text: string) => Promise<void>,
    initial: string,
    private delay = AUTOSAVE_MS,
    private onChange: () => void = () => {},
  ) {
    this.written = initial;
  }

  /** The user typed: write after ``delay`` of quiet. */
  edit(text: string): void {
    this.pending = text === this.written && this.inflight === null ? null : text;
    if (this.timer) clearTimeout(this.timer);
    this.timer = this.pending === null ? null : setTimeout(() => void this.flush(), this.delay);
  }

  /** Something not on disk yet (typed, or being written). */
  get dirty(): boolean {
    return this.pending !== null || this.inflight !== null;
  }

  /** Write what is pending now (tab closed, file switched). */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.pending === null) return;
    const text = this.pending;
    this.pending = null;
    this.inflight = text;
    try {
      await this.write(text);
      this.written = text;
      this.error = null;
    } catch (e: any) {
      this.error = String(e?.message || e);
      if (this.pending === null) this.pending = text; // retried with the next edit or flush
    } finally {
      if (this.inflight === text) this.inflight = null;
      this.onChange();
    }
  }

  /** The file's content on disk arrived (after files.changed). */
  onDisk(text: string): DiskVerdict {
    if (text === this.inflight || (text === this.written && this.pending === null)) return "echo";
    if (this.dirty) return "keep"; // the editor's pending write lands after it
    this.written = text;
    return "replace";
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
