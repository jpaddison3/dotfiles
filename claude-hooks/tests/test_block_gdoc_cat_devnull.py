#!/usr/bin/env python3
"""Tests for block-gdoc-cat-devnull.py's two statement-aware denies."""
import importlib.util
import json
import os
import subprocess
import unittest

HOOK = os.path.join(
    os.path.dirname(__file__), "..", "block-gdoc-cat-devnull.py"
)
spec = importlib.util.spec_from_file_location("block_gdoc", HOOK)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
should_deny = mod.should_deny
unsafe_write = mod.unsafe_write


class ShouldDeny(unittest.TestCase):
    # --- the incident shapes: deny ---

    def test_stdout_discarded(self):
        self.assertTrue(should_deny("gdoc cat 1abc >/dev/null"))

    def test_stderr_discarded(self):
        self.assertTrue(should_deny("gdoc cat 1abc > baseline.md 2>/dev/null"))

    def test_merged_discard(self):
        self.assertTrue(should_deny("gdoc cat 1abc >/dev/null 2>&1"))
        self.assertTrue(should_deny("gdoc cat 1abc &>/dev/null"))

    def test_deny_survives_other_statements(self):
        self.assertTrue(
            should_deny("echo start; gdoc cat 1abc 2>/dev/null; echo done")
        )

    def test_unparseable_falls_back_to_text_grep(self):
        # Unbalanced quote: scanner refuses, old .sh behavior is the floor.
        self.assertTrue(should_deny("gdoc cat 1abc >/dev/null; echo 'oops"))

    def test_path_prefixed_gdoc(self):
        self.assertTrue(should_deny("~/bin/gdoc cat 1abc 2>/dev/null"))

    # --- the false-positive classes the .sh had: allow ---

    def test_recommended_pattern_allowed(self):
        self.assertFalse(should_deny("gdoc cat 1abc > baseline.md"))

    def test_mention_in_heredoc_body_allowed(self):
        # The PR-body edit this hook denied on 2026-08-29: the command only
        # *documented* the rule inside a heredoc.
        cmd = (
            "cat > pr-body.md <<'EOF'\n"
            "the motivating incident was `gdoc cat DOC >/dev/null`\n"
            "EOF\n"
            "gh pr edit 2 --body-file pr-body.md"
        )
        self.assertFalse(should_deny(cmd))

    def test_discard_in_unrelated_statement_allowed(self):
        self.assertFalse(
            should_deny("gdoc cat 1abc > baseline.md; pgrep -f x >/dev/null")
        )

    def test_pipe_downstream_discard_allowed(self):
        # gdoc cat's own stderr stays visible; the discard belongs to grep.
        self.assertFalse(should_deny("gdoc cat 1abc | grep -c foo 2>/dev/null"))

    def test_plain_gdoc_cat_allowed(self):
        self.assertFalse(should_deny("gdoc cat 1abc"))

    def test_unrelated_command_allowed(self):
        self.assertFalse(should_deny("ls /nonexistent 2>/dev/null"))


class UnsafeWrite(unittest.TestCase):
    def assert_denied(self, *cmds):
        for cmd in cmds:
            with self.subTest(cmd=cmd):
                self.assertTrue(unsafe_write(cmd))

    def assert_allowed(self, *cmds):
        for cmd in cmds:
            with self.subTest(cmd=cmd):
                self.assertFalse(unsafe_write(cmd))

    def test_the_incident(self):
        # 2026-12-30: how the edits were lost, flag first.
        self.assert_denied(
            "gdoc write --force 1abc /tmp/proposal-v2.md && gdoc info 1abc --json"
            ' && echo "===cat===" && gdoc cat 1abc'
        )

    def test_flags_and_subcommands(self):
        self.assert_denied(
            "gdoc write 1abc f.md --force",
            "gdoc write 1abc f.md --quiet",
            "gdoc push f.md --force",
            "gdoc push --quiet f.md",
            "gdoc write 1abc f.md --q",  # argparse takes the prefix
            "gdoc write 1abc f.md '--force'",
            "gdoc --json write 1abc f.md --force",
            "gdoc --allow-commands write write 1abc f.md --force",
        )

    def test_where_the_command_sits(self):
        self.assert_denied(
            "gdoc cat 1abc > a.md; gdoc write 1abc a.md --force",
            "cd x &&\ngdoc write 1abc a.md \\\n  --tab Notes \\\n  --force",
            "out=$(gdoc write 1abc a.md --force 2>&1); echo \"$out\"",
            'echo "result: $(gdoc write 1abc a.md --force)"',
            "echo `gdoc write 1abc a.md --force`",
            "(cd x; gdoc write 1abc a.md --force)",
            "gdoc write 1abc a.md 2>&1 --force | tail -3",
            "gdoc write 1abc a.md &>log --force",
            "gdoc write 1abc a.md >|log --force",
            "gdoc write 1abc a.md 2> >(tee log >&2) --force",
            "gdoc write 1abc <(cat a.md) --force",
            "cat <(gdoc write 1abc a.md --force)",
            "if ! gdoc write 1abc a.md --force; then echo no; fi",
            "for d in a b; do gdoc write $d a.md --force; done",
            "~/.local/bin/gdoc write 1abc a.md --force",
            "GDOC_ACCOUNT=work timeout 60 gdoc write 1abc a.md --force",
            "echo a.md | xargs gdoc write 1abc --force",
            "bash -c 'gdoc write 1abc a.md --force'",
            "zsh -lc \"cd x && gdoc push a.md --force\"",
            'eval "gdoc write 1abc a.md --force"',
            "cat > a.md <<'EOF'\nJP's text\nEOF\ngdoc write 1abc a.md --force",
        )

    def test_url_fragment_is_not_a_comment(self):
        self.assert_denied(
            "gdoc write https://docs.google.com/document/d/1abc/edit#heading=h.1 a.md --force"
        )

    def test_unparseable_falls_back_to_regex(self):
        self.assert_denied("gdoc write 1abc a.md --force; echo 'oops")
        self.assert_allowed("gdoc write 1abc a.md; echo 'oops")

    def test_ordinary_commands_allowed(self):
        self.assert_allowed(
            "gdoc write 1abc a.md",
            "gdoc write 1abc a.md --tab Notes --allow-lossy",
            "gdoc write 1abc a.md --force-collapse-tabs",
            "gdoc push a.md",
            "gdoc edit 1abc old new --quiet",
            "gdoc cat 1abc --quiet > a.md",
            "gdoc insert 1abc a.md --force",  # adds text, replaces none
            "gdoc delete-comment 1abc c1 --force",
            "gdoc write 1abc a.md && git push --force",
            "git -C ~/personal-coding/gdoc push --force",
            "gdoc write 1abc a.md | tee log --quiet",
            "gdoc find write --quiet",
        )

    def test_mentions_allowed(self):
        self.assert_allowed(
            'git commit -m "Block gdoc write --force"',
            "git commit -m 'Block `gdoc write --force`'",
            'git commit -m "Block \\`gdoc write --force\\`"',
            "rg 'gdoc (write|push) --force' .",
            "echo gdoc write --force",
            "# JP's rule: never gdoc write --force\ngdoc write 1abc a.md",
            "gdoc write 1abc a.md  # not gdoc write --force",
            "cat > body.md <<'EOF'\ndon't run gdoc write 1abc f --force\nEOF\n"
            "gh pr create --body-file body.md",
            "git commit -m \"$(cat <<'EOF'\nDon't gdoc push --force (it clobbers)\nEOF\n)\"",
            "cat <<-EOF\n\tgdoc write 1abc f --force\n\tEOF",
        )


class EndToEnd(unittest.TestCase):
    def run_hook(self, cmd):
        payload = json.dumps({"tool_input": {"command": cmd}})
        proc = subprocess.run(
            [HOOK], input=payload, capture_output=True, text=True, timeout=30
        )
        self.assertEqual(proc.returncode, 0)
        return proc.stdout.strip()

    def test_denies_with_reason(self):
        out = self.run_hook("gdoc cat 1abc >/dev/null")
        decision = json.loads(out)["hookSpecificOutput"]
        self.assertEqual(decision["permissionDecision"], "deny")
        self.assertIn("gdoc write", decision["permissionDecisionReason"])

    def test_denies_force_write_with_reason(self):
        out = self.run_hook("gdoc write 1abc a.md --force")
        decision = json.loads(out)["hookSpecificOutput"]
        self.assertEqual(decision["permissionDecision"], "deny")
        self.assertIn("gdoc cat DOC", decision["permissionDecisionReason"])

    def test_silent_on_allowed_command(self):
        self.assertEqual(self.run_hook("gdoc write 1abc a.md"), "")
        self.assertEqual(self.run_hook("gdoc cat 1abc > baseline.md"), "")

    def test_silent_on_non_json_stdin(self):
        proc = subprocess.run(
            [HOOK], input="not json", capture_output=True, text=True, timeout=30
        )
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout.strip(), "")


if __name__ == "__main__":
    unittest.main()
