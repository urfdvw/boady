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
  /** the write on its way, if any */
  private running: Promise<void> | null = null;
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

  /** Typed and not being written yet (a write on its way lands anyway). */
  get unwritten(): string | null {
    return this.pending;
  }

  /** Something not on disk yet (typed, or being written). */
  get dirty(): boolean {
    return this.pending !== null || this.inflight !== null;
  }

  /** Write what is pending now (tab closed). One write at a time: a newer text waits for
   *  the write on its way, so an older write can never land, or fail and be retried,
   *  after a newer one (code review #66). A failure is kept in ``error`` and the text stays
   *  pending unless newer text is waiting; callers that go on only once the text is on
   *  disk use ``settle``. */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    while (this.running) await this.running;
    if (this.pending === null) return;
    const text = this.pending;
    this.pending = null;
    this.inflight = text;
    const job = (async () => {
      try {
        await this.write(text);
        this.written = text;
        this.error = null;
      } catch (e: any) {
        this.error = String(e?.message || e);
        if (this.pending === null) this.pending = text; // retried with the next edit or flush
      } finally {
        this.inflight = null;
        this.onChange();
      }
    })();
    this.running = job;
    await job;
    if (this.running === job) this.running = null;
  }

  /** Everything typed is on disk, or this throws (the write's error): switching files and
   *  saving to the board go on only then, so a failed write never drops the text or sends
   *  the old file to the board (code review #60). */
  async settle(): Promise<void> {
    await this.flush();
    while (this.running) await this.running;
    if (this.dirty) throw new Error(this.error || "write_pending");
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
