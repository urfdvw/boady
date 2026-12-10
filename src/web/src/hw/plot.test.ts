import { describe, expect, it } from "vitest";
import { PLOT_LINE_MAX, PlotBuffer } from "./plot";

describe("a stream without line breaks (review 2026-12-06 round 3 #8)", () => {
  it("keeps a bounded part of an unfinished line; the long line is skipped, the next ones plot", () => {
    const b = new PlotBuffer();
    const kib = "x".repeat(1024);
    for (let i = 0; i < 8 * 1024; i++) {
      b.feed(kib); // 8 MiB, no line break
      expect((b as any).partial.length).toBeLessThanOrEqual(PLOT_LINE_MAX);
    }
    b.feed("(9, 9)\n(1, 2)\n"); // the long line ends with something that looks like a point
    expect(b.points).toEqual([[1, 2]]);
  });

  it("a long line ending in a point is not a point, also when it ends in the same chunk", () => {
    const b = new PlotBuffer();
    b.feed("y".repeat(PLOT_LINE_MAX + 10) + "(3, 4)\r\n(5, 6)\r\n");
    expect(b.points).toEqual([[5, 6]]);
  });

  it("lines up to the limit still plot, also split across chunks", () => {
    const b = new PlotBuffer();
    const line = `(${Array.from({ length: 200 }, (_, i) => i).join(", ")})`;
    expect(line.length).toBeLessThan(PLOT_LINE_MAX);
    b.feed(line.slice(0, 300));
    b.feed(line.slice(300) + "\n");
    expect(b.points).toEqual([Array.from({ length: 200 }, (_, i) => i)]);
  });
});
