#!/usr/bin/env bash
# boady installer — Pixel Linux terminal (Debian), other Debian/Ubuntu, or macOS.
#
#   curl -fsSL https://raw.githubusercontent.com/urfdvw/boady/main/install.sh | bash
#
# Installs the system packages (Debian: python3, python3-venv, git, gh, qrencode),
# clones boady into ~/boady (or updates it), installs the backend into ~/boady/.venv,
# and prints the pairing code and the start command. Run it again to upgrade.
# Claude Code is not installed here (spec「安装、登录与运行」): install it yourself.
#
# Environment: BOADY_DIR (default ~/boady), BOADY_REPO, BOADY_BRANCH (default main).

set -euo pipefail

BOADY_DIR="${BOADY_DIR:-$HOME/boady}"
BOADY_REPO="${BOADY_REPO:-https://github.com/urfdvw/boady.git}"
BOADY_BRANCH="${BOADY_BRANCH:-main}"
PORT=8765

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[33mwarning:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

sudo_cmd() {
  if [ "$(id -u)" -eq 0 ]; then "$@"; elif command -v sudo >/dev/null 2>&1; then sudo "$@"; else die "need root to run: $*"; fi
}

install_packages() {
  if command -v apt-get >/dev/null 2>&1; then
    say "Installing system packages (apt)"
    sudo_cmd apt-get update -qq
    sudo_cmd env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 python3-venv python3-pip git gh qrencode curl ca-certificates
  elif [ "$(uname -s)" = Darwin ]; then
    command -v git >/dev/null 2>&1 || die "git is missing: run 'xcode-select --install'"
    command -v gh >/dev/null 2>&1 || warn "gh (GitHub CLI) is missing: 'brew install gh' to sign in to GitHub from boady"
  else
    warn "no apt-get: make sure python3 (>= 3.10, with venv), git and gh are installed"
  fi
}

check_python() {
  PY="$(command -v python3 || true)"
  [ -n "$PY" ] || die "python3 is missing"
  "$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' || die "python3 >= 3.10 is needed ($("$PY" --version))"
}

fetch_boady() {
  if [ -d "$BOADY_DIR/.git" ]; then
    say "Updating $BOADY_DIR"
    git -C "$BOADY_DIR" pull --ff-only
  elif [ -e "$BOADY_DIR" ]; then
    die "$BOADY_DIR exists and is not a git checkout; move it away or set BOADY_DIR"
  else
    say "Cloning boady into $BOADY_DIR"
    git clone --branch "$BOADY_BRANCH" "$BOADY_REPO" "$BOADY_DIR"
  fi
}

install_backend() {
  say "Installing the backend into $BOADY_DIR/.venv"
  [ -x "$BOADY_DIR/.venv/bin/python" ] || "$PY" -m venv "$BOADY_DIR/.venv"
  "$BOADY_DIR/.venv/bin/python" -m pip install -q --upgrade pip
  "$BOADY_DIR/.venv/bin/python" -m pip install -q -r "$BOADY_DIR/src/backend/requirements.txt"
}

check_claude() {
  if command -v claude >/dev/null 2>&1 || [ -x "$HOME/.local/bin/claude" ]; then
    say "Claude Code found: $(command -v claude || echo "$HOME/.local/bin/claude")"
  else
    warn "Claude Code (claude) not found. boady does not install it; see https://docs.claude.com/en/docs/claude-code"
  fi
}

show_pairing() {
  local token url
  token="$("$BOADY_DIR/.venv/bin/python" "$BOADY_DIR/run.py" --show-token)"
  url="http://127.0.0.1:$PORT/#token=$token"
  say "Done"
  echo
  echo "Start the backend (keep this terminal open; Ctrl-C stops it):"
  echo "  $BOADY_DIR/.venv/bin/python $BOADY_DIR/run.py"
  echo
  echo "Pairing code: $token"
  echo "Open:         $url"
  if command -v qrencode >/dev/null 2>&1; then qrencode -t ANSIUTF8 "$url"; fi
  echo
  echo "Pixel Linux terminal: allow port $PORT when the terminal asks to forward it,"
  echo "set the Terminal app's battery use to Unrestricted, and do not swipe it away."
  echo "Upgrade later by running this installer again."
}

main() {
  install_packages
  check_python
  fetch_boady
  install_backend
  check_claude
  show_pairing
}

main "$@"
