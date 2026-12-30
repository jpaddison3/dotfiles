---
name: gdoc
description: Interact with Google Docs & Drive — read, edit, search, comment, share, create docs, list/pull/push content. Use whenever JP wants to read or modify a Google Doc or Drive file (fetch a doc's text, leave a comment, find a file, etc.).
---

# gdoc

Use the `gdoc` CLI — a CLI for Google Docs & Drive.

Run `gdoc -h` for the top-level commands, then `gdoc <command> --help` to drill in. Add `--json` for machine-readable output.

## Editing an existing doc

JP edits docs in the browser while you work on them, and `gdoc write` and `gdoc push` replace a tab's whole text. So work from what the doc says now, not from the file you last wrote:

1. **Read first.** `gdoc cat DOC > latest.md`, every time you're about to change a doc, including one you wrote minutes ago. Leave stderr visible and leave out `--quiet`: stderr is where gdoc reports other people's edits.
2. **Diff and merge.** Diff `latest.md` against the text you last wrote, and carry every change you didn't make into your new version. Reading also tells gdoc you've seen the doc, so it will then accept a write of your old file; the merge is what keeps JP's edits.
3. **Change as little as you can.** To change part of a doc, use `gdoc edit DOC 'old text' 'new text'`, which leaves the rest alone. Use `gdoc write` when you're really replacing the whole tab.

**Don't pass `--force` or `--quiet` to `gdoc write` or `gdoc push`.** `--force` skips the check that refuses a write when the doc has changed since you read it, and `--quiet` hides the notice that it changed. If gdoc refuses a write, go back to step 1: after a fresh read and merge, it accepts the write without `--force`. For a file from `gdoc pull`, pull again to a new path (pulling onto your file overwrites it) and carry your edits into that. If gdoc refuses the file itself, change the file: remove the frontmatter from an old revision you're restoring, or reword a line that starts with `gdoc:`.

**`✎ doc edited by JP Addison (v6 → v9)` means the doc changed since your last gdoc command.** Treat it as JP's edit, and read and merge before you write. gdoc runs under JP's Google account, so it's easy to take this for a trace of your own commands, but gdoc already records the version after each of its own writes. A missing version in `gdoc revisions` doesn't show otherwise, since Drive prunes old ones.

If you find you've overwritten an edit, tell JP. `gdoc revisions DOC` and `gdoc cat DOC --revision REV` can often recover the text.

## Gotcha: multi-tab docs

Google Docs can have multiple tabs (left-sidebar), each effectively its own document body, and **`gdoc cat` can silently miss tabs** — it sometimes prints `# Tab 1` markers and sometimes drops whole tabs with no indication (observed on v0.7.6, where it returned an old "(ignore)" tab and never showed the "Final Copy" tab the user's link pointed at).

- A doc URL with a `?tab=t.XXXX` param pins a specific tab — that tab is the one that matters. Don't ignore the param.
- Before trusting `gdoc cat` on a doc that has (or might have) tabs, enumerate them via the Docs API using gdoc's own stored OAuth creds (`~/.config/gdoc/token.json`, venv python `/Users/jpaddison/.local/share/uv/tools/gdoc/bin/python3`):
  `documents().get(documentId=…, includeTabsContent=True)` → walk `tabs[].tabProperties` (`tabId`, `title`, nested `childTabs`), match the URL's tab id, and extract that tab's `documentTab.body.content`.
- Never print the token file's contents.
