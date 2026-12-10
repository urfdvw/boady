# Prompts

All prompt text used by boady. Code references these files; no inline prompt strings.

- `system/common.md` + `system/<type>.md` (+ `system/rp2040js.md` while a virtual board is connected) — system prompt appended to Claude Code's preset when a project session starts.
- `project_claude_md/<type>.md` — CLAUDE.md template for new projects (`{{name}}` is replaced).
- `tasks/*.md` — one-shot agent calls: `identify_board.md` (runtime, version and UID of a newly connected real board; the emulator tests run its code blocks) and `commit_message.md` (a commit message from the staged diff when the user leaves it empty), each the system prompt; `*_request.md` is the message sent to it (`{{stat}}`, `{{diff}}` are replaced).
