#!/bin/bash
set -euox pipefail

###
# Install homebrew before running this script
###

# https://stackoverflow.com/questions/4774054/reliable-way-for-a-bash-script-to-get-the-full-path-to-itself
SCRIPTPATH="$( cd -- "$(dirname "$0")" >/dev/null 2>&1 ; pwd -P )"

# Keep this checkout out of ~/Documents (and ~/Desktop, ~/Downloads): macOS privacy
# protection (TCC) intermittently refuses reads there, and everything below symlinks
# live config — Claude hooks, the global gitignore, the `claude` shim — into it (CS-2581).
case "$SCRIPTPATH" in
  "$HOME"/Documents/*|"$HOME"/Desktop/*|"$HOME"/Downloads/*)
    echo "Clone dotfiles outside ~/Documents, ~/Desktop and ~/Downloads (e.g. ~/personal-coding/dotfiles)" >&2
    exit 1 ;;
esac

# Terminal environment
ln -sf $SCRIPTPATH/bashrc.bash ~/.bashrc
ln -sf $SCRIPTPATH/bash_profile.bash ~/.bash_profile
ln -sf $SCRIPTPATH/zshrc.zsh ~/.zshrc
ln -sf $SCRIPTPATH/zprofile.zsh ~/.zprofile
ln -sf $SCRIPTPATH/tmuxconfig.conf ~/.tmux.conf
mkdir -p ~/.tmuxinator
ln -sf $SCRIPTPATH/tmuxinator-multi.yml ~/.tmuxinator/multi.yml
ln -sf $SCRIPTPATH/tmuxinator-personal.yml ~/.tmuxinator/mux-personal.yml
# Note on pure prompt: I had to manually install

# Text editors
mkdir -p ~/Library/Application\ Support/Code/User/
ln -sf $SCRIPTPATH/vscode-settings.json ~/Library/Application\ Support/Code/User/settings.json
mkdir -p ~/.config
ln -sf $SCRIPTPATH/nvim ~/.config/nvim

# Other
ln -sf $SCRIPTPATH/dotgithelpers.bash ~/.githelpers
mkdir -p ~/.config/git
ln -sf $SCRIPTPATH/gitignore-global ~/.config/git/ignore
# You'll need to copy the git config yourself to edit your email in

# bb app themes. Each theme needs a real folder under ~/.bb/theme: bb resolves a
# symlinked folder but leaves it out of `bb theme list` and Settings, so link the
# theme.css file instead. Activate with `bb theme set oxfordshire`.
for theme in $SCRIPTPATH/bb-theme/*/; do
  mkdir -p ~/.bb/theme/"$(basename "$theme")"
  ln -sf "${theme}theme.css" ~/.bb/theme/"$(basename "$theme")"/theme.css
done

# Passwordless sudo for my user. Drop-in (not /etc/sudoers directly) so a bad edit
# can't lock sudo out; visudo -cf validates before we trust it. Tradeoff: any process
# running as me can reach root with no friction — accepted on a personal machine.
# Caveat: a macOS major upgrade can wipe /etc/sudoers.d/ — re-run this block if sudo
# starts prompting again. Needs your password the first time (the one and only sudo
# prompt in this script).
echo "$(whoami) ALL=(ALL) NOPASSWD: ALL" | sudo tee /etc/sudoers.d/$(whoami)-nopasswd
sudo chmod 440 /etc/sudoers.d/$(whoami)-nopasswd
sudo visudo -cf /etc/sudoers.d/$(whoami)-nopasswd

# Claude configuration
mkdir -p ~/.claude
mkdir -p ~/.claude/skills
ln -sf $SCRIPTPATH/root-claude-md.md ~/.claude/CLAUDE.md
# bb-wide agent instructions, appended to every bb thread for all providers
mkdir -p ~/.bb
ln -sf $SCRIPTPATH/bb-agents.md ~/.bb/AGENTS.md
if ! "$SCRIPTPATH/install-bb-chrome.sh"; then
  echo "BB Chrome skill was skipped. Re-run make install-bb-chrome after addressing the error above." >&2
fi
# Every skill in claude-skills/ is installed for Claude (-n so a re-run replaces the
# link instead of creating one inside the linked directory)
for skill in $SCRIPTPATH/claude-skills/*/; do
  ln -sfn "${skill%/}" ~/.claude/skills/"$(basename "$skill")"
done
for claude_config_dir in ~/.claude ~/.claude-gmail ~/.claude-team; do
  if [ -d "$claude_config_dir" ]; then
    ln -sf $SCRIPTPATH/statusline-command.sh "$claude_config_dir/statusline-command.sh"
  fi
done
# Alt config dirs share ~/.claude/skills (-n so an existing link is replaced, not descended into)
for claude_config_dir in ~/.claude-gmail ~/.claude-team; do
  if [ -d "$claude_config_dir" ]; then
    ln -sfn ~/.claude/skills "$claude_config_dir/skills"
  fi
done
mkdir -p ~/.claude/hooks
ln -sf $SCRIPTPATH/claude-hooks/block-gdoc-cat-devnull.py ~/.claude/hooks/block-gdoc-cat-devnull.py
ln -sf $SCRIPTPATH/claude-hooks/stderr-to-logfile.py ~/.claude/hooks/stderr-to-logfile.py
ln -sf $SCRIPTPATH/claude-hooks/logfile-sink.py ~/.claude/hooks/logfile-sink.py
# Hook registration itself lives in ~/.claude/settings.json, which is untracked
# (not version-controlled) -- see claude-hooks/README.md.

# codex-shim: mirror Claude Code's /fast onto Codex's service_tier. The shim has to
# win the `codex` lookup, so zshrc.zsh slots ~/.local/codex-shim in just before
# nvm's node bin. See codex-shim/README.md.
mkdir -p ~/.local/codex-shim
ln -sf $SCRIPTPATH/codex-shim/codex-mirror ~/.local/codex-shim/codex
# orca-open-guard: keep `orca open` from raising the Orca window when it is already running.
ln -sf $SCRIPTPATH/codex-shim/orca-open-guard ~/.local/codex-shim/orca
# claude-account: per-repo Claude account (CLAUDE_CONFIG_DIR) as a `claude` PATH shim, so
# launchers that skip interactive zsh get the mapping too. Reads ~/.config/claude-accounts.
ln -sf $SCRIPTPATH/codex-shim/claude-account ~/.local/codex-shim/claude
# vercel-refresh-guard: stop a sandboxed `vercel` from refreshing a login it can't save.
ln -sf $SCRIPTPATH/codex-shim/vercel-refresh-guard ~/.local/codex-shim/vercel
ln -sf $SCRIPTPATH/codex-shim/vercel-refresh-guard ~/.local/codex-shim/vc
mkdir -p ~/.config
ln -sf $SCRIPTPATH/claude-accounts ~/.config/claude-accounts

# Native LM Studio idle timers for API/JIT, GUI and manual CLI loads.
if [ -x "$HOME/.lmstudio/bin/lms" ]; then
  bash "$SCRIPTPATH/lmstudio-policy/install.sh"
fi

# Codex skills
mkdir -p ~/.codex/skills
# Not for Codex: `codex` drives the Codex CLI from Claude. review-claude and review-codex
# stay out because Codex agents told to review would pick them up unasked and spawn
# nested reviews (CS-3566); review-multi still reaches them by relative path.
for skill in $SCRIPTPATH/claude-skills/*/; do
  case "$(basename "$skill")" in
    codex|review-claude|review-codex) continue ;;
  esac
  ln -sfn "${skill%/}" ~/.codex/skills/"$(basename "$skill")"
done
# The Gmail Codex profile (see codex-shim/codex-mirror) and Gemini in Antigravity have
# their own skill folders. Both get gdoc (CS-7378). Only Gemini gets the Google CLI skills.
mkdir -p ~/.gemini/config/skills
ln -sfn $SCRIPTPATH/claude-skills/gdoc ~/.gemini/config/skills/gdoc
if [ -d ~/.codex-gmail ]; then
  mkdir -p ~/.codex-gmail/skills
  ln -sfn $SCRIPTPATH/claude-skills/gdoc ~/.codex-gmail/skills/gdoc
fi
if ! "$SCRIPTPATH/install-google-tools.sh"; then
  echo "Google tools setup incomplete. Re-run make install-google-tools after addressing the error above." >&2
fi
# Drop links to skills that have since been deleted from claude-skills/
for link in ~/.claude/skills/* ~/.codex/skills/* ~/.codex-gmail/skills/* ~/.gemini/config/skills/*; do
  if [ -L "$link" ] && [ ! -e "$link" ] && [[ "$(readlink "$link")" == "$SCRIPTPATH"/claude-skills/* ]]; then
    rm "$link"
  fi
done

# Codex sandbox access for agent scratch files (also add to ~/.codex/config.toml):
# [sandbox_workspace_write]
# writable_roots = ["/Users/jpaddison/.cache/agent-tmp"]

# launchd-invoked scripts can't live inside ~/Documents — macOS's App
# Management sandbox blocks bash from exec'ing files there, and symlinks
# resolve back to Documents and hit the same wall. Hard links work: TCC
# checks the access-time path, and both paths share an inode, so edits via
# in-place writes propagate automatically.
#
# Caveat: editors that save via "write temp + rename" (VSCode default, vim
# with `set backupcopy=no`, Write tool atomic replace) break the link —
# dotfiles gets a new inode and ~/.local/bin/ keeps the old one. Same for
# `git checkout` replacing the file. Re-run this block after such changes.
mkdir -p ~/.local/bin
ln -f $SCRIPTPATH/pull-granola.py ~/.local/bin/pull-granola.py
ln -f $SCRIPTPATH/pull-granola-launchd.sh ~/.local/bin/pull-granola-launchd.sh

# keep-awake is interactive-only (never launchd-invoked), so the App Management
# sandbox wall above doesn't apply — a plain symlink is fine and, unlike the
# hard links, survives atomic-save / `git checkout` without re-linking.
ln -sf $SCRIPTPATH/keep-awake.sh ~/.local/bin/keep-awake

# launchd agent. The plist must be a real file (or hard link) in
# ~/Library/LaunchAgents — macOS Background Tasks Management doesn't follow
# symlinks, so a symlinked plist is invisible to BTM, never appears in
# System Settings → Login Items, and gets silently lost on reboot.
mkdir -p ~/Library/LaunchAgents
ln -f $SCRIPTPATH/com.jpaddison.pull-granola.plist ~/Library/LaunchAgents/com.jpaddison.pull-granola.plist
launchctl bootout gui/$(id -u)/com.jpaddison.pull-granola 2>/dev/null || true
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.jpaddison.pull-granola.plist

# Nightly Codex session expiry (Codex has no retention setting; Claude Code's
# is cleanupPeriodDays in each profile's settings.json). Same hard-link rules.
mkdir -p ~/.local/share/codex-expire-sessions
ln -f $SCRIPTPATH/codex-expire-sessions.sh ~/.local/bin/codex-expire-sessions.sh
ln -f $SCRIPTPATH/com.jpaddison.codex-expire-sessions.plist ~/Library/LaunchAgents/com.jpaddison.codex-expire-sessions.plist
launchctl bootout gui/$(id -u)/com.jpaddison.codex-expire-sessions 2>/dev/null || true
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.jpaddison.codex-expire-sessions.plist

# Match the 120-day window for local Antigravity CLI conversations.
bash "$SCRIPTPATH/install-agy-expire-sessions.sh"

# Daily latest-channel updates for the shared standalone Codex CLI.
bash "$SCRIPTPATH/install-codex-auto-update.sh"

# Daily updates for the shared native Claude Code CLI (channel from ~/.claude/settings.json).
bash "$SCRIPTPATH/install-claude-auto-update.sh"

# Daily cleanup of Claude/Codex agent scratch files after 30 idle days.
mkdir -p ~/.local/share/agent-tmp-cleanup
ln -f $SCRIPTPATH/agent-tmp-cleanup.sh ~/.local/bin/agent-tmp-cleanup.sh
ln -f $SCRIPTPATH/com.jpaddison.agent-tmp-cleanup.plist ~/Library/LaunchAgents/com.jpaddison.agent-tmp-cleanup.plist
launchctl bootout gui/$(id -u)/com.jpaddison.agent-tmp-cleanup 2>/dev/null || true
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.jpaddison.agent-tmp-cleanup.plist

# Todoist Quick Add (~/personal-coding/todoist-quick-add) at login, relaunched
# on crash. Build and copy the app into ~/Applications first.
ln -f $SCRIPTPATH/com.jpaddison.todoist-quick-add.plist ~/Library/LaunchAgents/com.jpaddison.todoist-quick-add.plist
launchctl bootout gui/$(id -u)/com.jpaddison.todoist-quick-add 2>/dev/null || true
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.jpaddison.todoist-quick-add.plist

# Software installation:
# Manual install: pure prompt (brew failed), ohmyzsh, cargo, nvm, yarn
brew install tmux tmuxinator reattach-to-user-namespace neovim coreutils
# Nerd Font glyphs (git branch / diagnostic icons in nvim). Symbols-only so it can
# act as a non-ASCII fallback while a normal font (Monaco) renders text. In iTerm:
# Profiles > Text > "Use a different font for non-ASCII text" > Symbols Nerd Font.
brew install --cask font-symbols-only-nerd-font

# Python venv for ad-hoc scripting. Homebrew python is externally-managed (PEP 668),
# so a venv is the sane place for global-ish packages. ~/venvs/py3 is a version-proof
# symlink pointing at the real versioned dir; bump PYVER on the next upgrade and re-run.
# py-requirements.txt is the source of truth; shell alias/VSCode/CLAUDE.md all use py3.
brew install python@3.14
PYVER=3.14
mkdir -p ~/venvs
[ -d ~/venvs/py${PYVER//.} ] || python${PYVER} -m venv ~/venvs/py${PYVER//.}
~/venvs/py${PYVER//.}/bin/pip install --upgrade pip
~/venvs/py${PYVER//.}/bin/pip install -r "$SCRIPTPATH/py-requirements.txt"
ln -sfn ~/venvs/py${PYVER//.} ~/venvs/py3

# TODO: Generate ssh keys for github
# TODO: VSCode extensions
