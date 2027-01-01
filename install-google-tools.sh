#!/bin/bash
set -euo pipefail
checkout="$(cd -- "$(dirname "$0")" && pwd -P)"
case "$checkout" in
  "$HOME"/Documents/*|"$HOME"/Downloads/*|"$HOME"/Desktop/*|*/plugins/environment-git-worktree/host-data/worktrees/*)
    echo "Run from a permanent dotfiles checkout outside macOS protected folders." >&2
    exit 1 ;;
esac
if [[ -f "$checkout/.git" ]]; then
  echo "Run from the main dotfiles checkout, not a linked worktree." >&2
  exit 1
fi

mkdir -p "$HOME/.local/bin" "$HOME/.config/jp-google"
chmod 700 "$HOME/.config/jp-google"
export PATH="$HOME/.local/bin:$PATH"
command -v uv >/dev/null || brew install uv
command -v gog >/dev/null || brew install openclaw/tap/gogcli
command -v gwscli >/dev/null || curl -fsSL https://dl.google.com/workspace-cli/install.sh | bash
gwscli version
gog --version

link_google_tool() {
  [[ "$2" -ef "$1" ]] && return
  if [[ -e "$2" || -L "$2" ]]; then
    echo "Check existing $2 before linking $1." >&2
    exit 1
  fi
  ln -s "$1" "$2"
}
link_google_tool "$checkout/jp-google" "$HOME/.local/bin/jp-google"
for root in "$HOME"/{.claude,.codex,.codex-gmail,.gemini/config}/skills; do
  if [[ "$root" == "$HOME/.codex-gmail/skills" && ! -d "$HOME/.codex-gmail" ]]; then
    continue
  fi
  mkdir -p "$root"
  for skill in gmail google-calendar meeting-options; do
    link_google_tool "$checkout/claude-skills/$skill" "$root/$skill"
  done
done
