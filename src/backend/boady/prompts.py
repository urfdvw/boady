"""All prompt text lives in ``src/prompts/*.md``; code only references files."""

from __future__ import annotations

import re
from pathlib import Path

from .config import PROMPTS_DIR


def load(rel: str, root: Path = PROMPTS_DIR) -> str:
    return (root / rel).read_text(encoding="utf-8")


def system_prompt(project_type: str, virtual_board: bool = False) -> str:
    """Boady system prompt: common rules + type specifics (+ the emulator's notes while
    a virtual board is connected, D52)."""
    text = load("system/common.md") + "\n\n" + load(f"system/{project_type}.md")
    if virtual_board:
        text += "\n\n" + load("system/rp2040js.md")
    return text


def project_claude_md(project_type: str) -> str:
    return load(f"project_claude_md/{project_type}.md")


def task(name: str, **fmt: str) -> str:
    """``tasks/<name>.md`` with ``{{key}}`` replaced, in one pass: a value that holds
    ``{{other}}`` (a diff can) stays as it is."""
    return re.sub(r"\{\{(\w+)\}\}", lambda m: fmt.get(m.group(1), m.group(0)), load(f"tasks/{name}.md"))
