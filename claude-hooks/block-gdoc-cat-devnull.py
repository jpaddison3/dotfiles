#!/usr/bin/env python3
"""PreToolUse (Bash) hook: deny gdoc commands that would clobber JP's edits.

Two rules: a `gdoc cat` whose output is sent to /dev/null, and a
`gdoc write` or `gdoc push` with --force or --quiet.

== gdoc cat to /dev/null ==

`gdoc cat` is gdoc's read-baseline step; its stderr carries the "doc edited by
JP Addison (vN -> vM)" guard. Silencing it makes the next `gdoc write` clobber
JP's edits (happened 2026-08-20). Read to a file and diff instead.

Statement-aware since 2026-08-29, replacing a whole-text grep (.sh) that
denied any command merely *mentioning* both `gdoc cat` and `/dev/null` -- a
heredoc body documenting this very rule, or a discard in an unrelated
statement of the same command, tripped it. Now the deny fires only when a
statement actually headed by `gdoc cat` carries a real, top-level /dev/null
redirect, as judged by stderr-to-logfile.py's quote/heredoc/subshell-aware
scanner. A command that scanner can't parse falls back to the old
conservative whole-text grep, so nothing the .sh would have caught slips
through unparsed.

== gdoc write/push with --force or --quiet ==

--force skips the check that refuses a write when the doc has changed since
it was last read, and --quiet hides the "doc edited by" notice. An agent
passed --force twice on 2026-12-30 and overwrote JP's browser edits both
times (CS-7378). After a fresh `gdoc cat` (or `gdoc pull`, for a pulled file)
gdoc accepts the write without --force. It also suggests --force for a file
whose text has a `gdoc:` line or that came from an old revision; changing the
file gets those through.

This rule looks at the words of each command that would run, including in
$(...), subshells and `bash -c`, so the flags can be mentioned in quoted
text, comments and heredoc bodies. It's there to stop a reflex, so it doesn't
look inside heredocs, even one fed to a shell. Text it can't parse falls back
to a regex.
"""
import importlib.util
import json
import os
import re
import sys

GDOC_CAT = re.compile(r"(?:^|[\s;|&({])(?:\S*/)?gdoc\s+cat(?=\s|$)")
# Discard kinds whose target is literally /dev/null; a redirect on some other
# fd (3>/dev/null) doesn't silence anything gdoc prints.
DEVNULL_KINDS = {"stderr_null", "stdout_null_only", "combined_null", "stdout_null_dup"}
CAT_REASON = (
    "BLOCKED: `gdoc cat` with output sent to /dev/null. That silences gdoc's "
    '"doc edited by JP" baseline guard, and the next `gdoc write` then '
    "clobbers JP's edits (it happened 2026-08-20). Instead: "
    "`gdoc cat DOC > some-file.md` (keep stderr visible), diff against your "
    "last-written file, merge JP's edits, then write."
)
WRITE_REASON = (
    "BLOCKED: `gdoc write`/`gdoc push` with --force or --quiet. --force "
    "overwrites whatever JP changed since your last read, and --quiet hides "
    'the "doc edited by" notice (JP\'s edits were lost this way 2026-12-30). '
    "Instead: `gdoc cat DOC > latest.md`, diff it against the text you last "
    "wrote, carry every change you didn't make into your new version, then "
    "run `gdoc write` without these flags. For a pulled file, `gdoc pull` to "
    "a new path and carry your edits into that. To change part of a doc, use "
    "`gdoc edit`. If gdoc refuses the file itself, change the file: remove an "
    "old revision's frontmatter, or reword a line starting `gdoc:`."
)
# The fallback for text simple_commands can't parse.
UNSAFE_WRITE = re.compile(
    r"\bgdoc\s[^\n;|&]*\b(?:write|push)\s[^\n;|&]*--(?:force(?![\w-])|q)"
)
SHELLS = {"bash", "sh", "zsh"}


def _scan(cmd):
    here = os.path.dirname(os.path.realpath(__file__))
    path = os.path.join(here, "stderr-to-logfile.py")
    spec = importlib.util.spec_from_file_location("stderr_to_logfile", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.scan(cmd)


def should_deny(cmd):
    # The old .sh's two conditions, kept as a fast path and as the floor the
    # unparseable fallback preserves.
    if "/dev/null" not in cmd or not GDOC_CAT.search(cmd):
        return False
    try:
        scanned = _scan(cmd)
    except Exception:
        scanned = None
    if scanned is None:
        return True
    matches, statement_start = scanned
    for m in matches:
        if m.kind not in DEVNULL_KINDS:
            continue
        start = statement_start.get(m.statement_id, 0)
        end = statement_start.get(m.statement_id + 1, len(cmd))
        if GDOC_CAT.search(cmd[start:end]):
            return True
    return False


def _heredoc_delimiter(cmd, i):
    """Read the delimiter after `<<`; return (delimiter, strips_tabs, index)."""
    m = re.compile(r"""(-?)[ \t]*((?:'[^']*'|"[^"]*"|\\.|[^\s;|&<>()'"\\])+)""").match(cmd, i)
    if not m:
        raise ValueError("heredoc without a delimiter")
    return re.sub(r"""['"\\]""", "", m[2]), bool(m[1]), m.end()


def simple_commands(cmd):
    """Return each simple command in cmd as a list of words, quotes removed.

    Commands inside $(...), backticks and subshells are listed on their own.
    Raises ValueError when quotes, substitutions or heredocs don't close.
    """
    found = []

    def parse(i, closer):
        """Parse from i to closer (None for the end of cmd); return the index after it."""
        words, word, heredocs = [], None, []

        def end_word():
            nonlocal word
            if word is not None:
                words.append(word)
                word = None

        def end_command():
            nonlocal words
            end_word()
            if words:
                found.append(words)
                words = []

        quoted = False  # inside double quotes
        while i < len(cmd):
            c = cmd[i]
            if c == "\\":
                if cmd[i + 1 : i + 2] != "\n":
                    word = (word or "") + cmd[i + 1 : i + 2]
                i += 2
            elif c == '"':
                quoted = not quoted
                word = word or ""
                i += 1
            elif cmd.startswith("$(", i):
                word = (word or "") + "$()"
                i = parse(i + 2, ")")
            elif c == "`":
                end = re.compile(r"(?:[^`\\]|\\.)*`", re.S).match(cmd, i + 1)
                if not end:
                    raise ValueError("unclosed backtick")
                inner = re.sub(r"\\([`\\$])", r"\1", end[0][:-1])
                found.extend(simple_commands(inner))
                word = (word or "") + "$()"
                i = end.end()
            elif quoted:
                word += c
                i += 1
            elif c == "'":
                end = cmd.index("'", i + 1)  # ValueError when unclosed
                word = (word or "") + cmd[i + 1 : end]
                i = end + 1
            elif c == "#" and word is None:
                end = cmd.find("\n", i)
                i = len(cmd) if end == -1 else end
            elif c == "\n":
                end_command()
                i += 1
                for delimiter, strips_tabs in heredocs:
                    while True:
                        if i >= len(cmd):
                            raise ValueError("unclosed heredoc")
                        end = cmd.find("\n", i)
                        end = len(cmd) if end == -1 else end
                        line = cmd[i:end]
                        i = end + 1
                        if (line.lstrip("\t") if strips_tabs else line) == delimiter:
                            break
                heredocs = []
            elif cmd.startswith("<<<", i):
                end_word()
                i += 3
            elif cmd.startswith("<<", i):
                end_word()
                delimiter, strips_tabs, i = _heredoc_delimiter(cmd, i + 2)
                heredocs.append((delimiter, strips_tabs))
            elif (c in "&|" and cmd[i - 1 : i] in (">", "<")) or cmd.startswith("&>", i):
                end_word()  # part of a redirect: 2>&1, >|file, &>file
                i += 1
            elif c == "(" and cmd[i - 1 : i] in (">", "<"):
                i = parse(i + 1, ")")  # <(...) is one argument of this command
            elif c in ";|&":
                end_command()
                i += 1
            elif c == "(":
                end_command()
                i = parse(i + 1, ")")
            elif c == ")":
                end_command()
                i += 1
                if closer:
                    return i
            elif c in " \t<>":
                end_word()
                i += 1
            else:
                word = (word or "") + c
                i += 1
        if quoted or closer or heredocs:
            raise ValueError("unclosed quote, parenthesis or heredoc")
        end_command()
        return i

    parse(0, None)
    return found


def _is_unsafe_write(words):
    # gdoc can be any word, to see past `timeout 60`, `xargs`, `if !` and so on.
    # git is out because of `git -C ~/personal-coding/gdoc push --force`.
    if words[0] in ("echo", "printf", "git"):
        return False
    for i, word in enumerate(words):
        name = os.path.basename(word)
        rest = words[i + 1 :]
        if name == "eval" and unsafe_write(" ".join(rest)):
            return True
        if name in SHELLS:
            for flag, script in zip(rest, rest[1:]):
                if re.fullmatch(r"-\w*c", flag) and unsafe_write(script):
                    return True
        if name != "gdoc":
            continue
        while rest and rest[0].startswith("-"):  # gdoc's own options
            rest = rest[2 if rest[0] == "--allow-commands" else 1 :]
        if not rest or rest[0] not in ("write", "push"):
            continue
        for arg in rest[1:]:
            if arg == "--":
                break
            # gdoc takes any unambiguous prefix of an option: --q is --quiet.
            if arg == "--force" or (arg.startswith("--q") and "--quiet".startswith(arg)):
                return True
    return False


def unsafe_write(cmd):
    """Whether cmd runs `gdoc write` or `gdoc push` with --force or --quiet."""
    if "gdoc" not in cmd:
        return False
    try:
        commands = simple_commands(cmd)
    except (ValueError, RecursionError):
        return bool(UNSAFE_WRITE.search(cmd))
    return any(_is_unsafe_write(words) for words in commands)


def deny_reason(cmd):
    if should_deny(cmd):
        return CAT_REASON
    if unsafe_write(cmd):
        return WRITE_REASON
    return None


def main():
    try:
        payload = json.loads(sys.stdin.read())
    except (json.JSONDecodeError, UnicodeDecodeError):
        return
    tool_input = payload.get("tool_input")
    cmd = tool_input.get("command") if isinstance(tool_input, dict) else None
    if not isinstance(cmd, str) or not cmd.strip():
        return
    reason = deny_reason(cmd)
    if reason:
        print(
            json.dumps(
                {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": reason,
                    }
                }
            )
        )


if __name__ == "__main__":
    main()
    sys.exit(0)
