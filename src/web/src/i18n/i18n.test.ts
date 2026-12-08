import { describe, expect, it } from "vitest";
import en from "./en.json";
import zh from "./zh.json";
import { translate, translateError, translateNotice } from "./index";

describe("i18n", () => {
  it("both languages define the same keys", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
  });

  it("placeholders match between languages", () => {
    const vars = (s: string) => (s.match(/\{\w+\}/g) || []).sort();
    for (const k of Object.keys(en) as (keyof typeof en)[]) {
      expect(vars((zh as any)[k]), k).toEqual(vars(en[k]));
    }
  });

  it("substitutes variables and translates errors", () => {
    expect(translate("en", "chat.permTitle", { tool: "Write" })).toBe("Claude wants to use Write");
    expect(translateError("zh", "name_taken")).toBe("已有同名项目。");
    expect(translateError("en", "boom")).toBe("Error: boom");
  });

  it("keeps the detail after a known error code", () => {
    // the device label shows this: Claude's answer must not be swallowed
    expect(translateError("en", "identify_failed: You've hit your 5-hour limit")).toBe(
      "Could not identify the board. (You've hit your 5-hour limit)",
    );
    expect(translateError("zh", "case_collision: the board has both 'a.py' and 'A.py'")).toContain("'a.py' and 'A.py'");
    // a pull whose stashed changes conflict names the files (review 2026-12-07 round 3 #5)
    expect(translateError("en", "pull_conflict: src/code.py, lib/a.py")).toBe(`${translate("en", "err.pull_conflict")} (src/code.py, lib/a.py)`);
    expect(translateError("zh", "pull_not_ff")).toBe(translate("zh", "err.pull_not_ff"));
  });

  it("translates backend notices (review 10, coverage)", () => {
    expect(translateNotice("en", 'mirror_refreshed: {"files": 4, "unsaved": 2}')).toBe("Board read: 4 files, 2 unsaved.");
    expect(translateNotice("en", "mirror_refreshed: not json")).toBe("mirror_refreshed: not json");
    // the error inside a notice is translated too (code review #18)
    const zh = translateNotice("zh", "github_failed: gh_missing: install the GitHub CLI (gh) and run `gh auth login`");
    expect(zh).toContain("没有安装 GitHub 命令行工具");
    expect(zh).toContain("项目已建立");
    expect(translateNotice("en", "refresh_failed: Device not connected.")).toBe("Could not read the board: Device not connected.");
    expect(translateNotice("zh", 'mirror_refreshed: {"files": 1, "unsaved": 0}')).toBe(translate("zh", "notice.mirror_refreshed", { files: 1, unsaved: 0 }));
    expect(translateNotice("en", "Claude Code could not start: boom")).toBe("Claude Code could not start: boom"); // unknown: as is
  });
});
