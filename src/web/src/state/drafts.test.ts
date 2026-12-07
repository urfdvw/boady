import { describe, expect, it } from "vitest";
import { getOpen, hasUnsaved, isDirty, readApplies, setOpen } from "./drafts";

describe("drafts (review finding 4)", () => {
  it("keeps the unsaved text per project after the Files tab unmounts", () => {
    setOpen("p1", { path: "src/code.py", file: { text: "a" }, text: "a edited", saved: "a" });
    setOpen("p2", null);
    expect(getOpen("p1")?.text).toBe("a edited");
    expect(isDirty(getOpen("p1"))).toBe(true);
    expect(getOpen("p2")).toBeNull();
    expect(hasUnsaved()).toBe(true);
    setOpen("p1", { path: "src/code.py", file: { text: "a edited" }, text: "a edited", saved: "a edited" });
    expect(hasUnsaved()).toBe(false);
  });
});

describe("late read answers (review 2, finding 4)", () => {
  const ticket = { seq: 1, text: "v1" };
  it("never overwrite text typed while the read was pending", () => {
    expect(readApplies(ticket, { seq: 1, text: "v1 typed" })).toBe(false);
  });
  it("are ignored when a newer read started", () => {
    expect(readApplies(ticket, { seq: 2, text: "v1" })).toBe(false);
  });
  it("apply to an unchanged editor", () => {
    expect(readApplies(ticket, { seq: 1, text: "v1" })).toBe(true);
  });
});
