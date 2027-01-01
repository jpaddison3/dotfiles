import importlib.util
import os
import plistlib
import shutil
import sqlite3
import subprocess
import tempfile
import time
import unittest
import uuid
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "agy-expire-sessions.py"
spec = importlib.util.spec_from_file_location("expiry", SCRIPT)
expiry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(expiry)


class Fixture(unittest.TestCase):
    def require_sandbox(self):
        # macOS can deny a second sandbox inside an agent's sandbox.
        try:
            subprocess.run(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"],
                           check=True, capture_output=True)
        except (OSError, subprocess.CalledProcessError):
            self.skipTest("sandbox-exec unavailable here")

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.home = Path(scratch.name).resolve()
        self.primary = self.home / ".gemini"
        self.other = self.home / ".gemini-gmail"
        self.thread = self.home / ".estra2/kimi/threads/thr_test/rw/home/.gemini"
        self.trash = self.home / "trash"
        self.trash.write_text('#!/bin/sh\nmv "$1" "$(dirname "$0")/recovery"\n')
        self.trash.chmod(0o755)
        config = patch.multiple(expiry, HOME=self.home, TRASH=str(self.trash))
        config.start()
        self.addCleanup(config.stop)

    def conversation(self, account, *, age=121, parent="", active=False, pinned=False, annotation=""):
        # Minimal agy 1.6.7 SQLite fixture. Never copy an actual user history.
        store = account / "antigravity-cli"
        cid = str(uuid.uuid4())
        path = store / "conversations" / (cid + ".db")
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as db:
            db.execute("CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, "
                       "cascade_id TEXT, trajectory_type INTEGER, source INTEGER)")
            db.execute("INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)", (cid, cid))
            db.commit()
        with closing(sqlite3.connect(store / "conversation_summaries.db")) as db:
            db.execute("""CREATE TABLE IF NOT EXISTS conversation_summaries (
                conversation_id TEXT PRIMARY KEY, title TEXT DEFAULT 'test', preview TEXT DEFAULT '',
                step_count INTEGER DEFAULT 1, status TEXT, not_fully_idle INTEGER,
                last_modified_time TEXT DEFAULT '0001-01-01 00:00:00+00:00',
                last_user_input_time TEXT DEFAULT '0001-01-01 00:00:00+00:00',
                agent_name TEXT DEFAULT '', killed INTEGER DEFAULT 0, pinned INTEGER,
                parent_conversation_id TEXT, spawner_conversation_id TEXT DEFAULT '')""")
            status = "CASCADE_RUN_STATUS_RUNNING" if active else "CASCADE_RUN_STATUS_IDLE"
            db.execute("""INSERT INTO conversation_summaries
                (conversation_id, status, not_fully_idle, pinned, parent_conversation_id)
                VALUES (?, ?, ?, ?, ?)""", (cid, status, active, pinned, parent))
            db.commit()
        stamp = time.time() - age * 86400
        os.utime(path, (stamp, stamp))
        if annotation:
            (store / "annotations").mkdir(exist_ok=True)
            (store / "annotations" / (cid + ".pbtxt")).write_text(annotation)
        return path


class ExpiryTest(Fixture):
    def test_installs_twice_without_starting_cleanup(self):
        label = "com.jpaddison.agy-expire-sessions"
        ctl = self.home / "launchctl"
        ctl.write_text("""#!/bin/bash
echo "$@" >> "$HOME/commands"
case "$1" in
  print) test -f "$HOME/loaded" ;;
  bootstrap) touch "$HOME/loaded" ;;
esac
""")
        ctl.chmod(0o755)
        for _ in range(2):
            subprocess.run([ROOT / "install-agy-expire-sessions.sh"], check=True,
                           env={"HOME": str(self.home), "PATH": f"{self.home}:/usr/bin:/bin"},
                           capture_output=True, text=True)
        calls = (self.home / "commands").read_text().splitlines()
        self.assertEqual([line.split()[0] for line in calls],
                         ["print", "enable", "bootstrap", "print", "bootout", "enable", "bootstrap"])
        self.assertTrue(all(label in line for line in calls))
        installed = self.home / ".local/bin" / SCRIPT.name
        plist = self.home / "Library/LaunchAgents" / (label + ".plist")
        self.assertTrue(installed.samefile(SCRIPT))
        self.assertTrue(plist.samefile(ROOT / plist.name))
        job = plistlib.loads(plist.read_bytes())
        self.assertFalse(job["RunAtLoad"])
        self.assertEqual(job["StartCalendarInterval"], {"Hour": 3, "Minute": 15})
        self.assertEqual(job["ProgramArguments"], [f"/Users/jpaddison/.local/bin/{SCRIPT.name}", "--apply"])

    def test_missing_and_unrecognized_stores(self):
        self.assertIsNone(expiry.check_store(self.other, True))
        self.assertFalse(self.other.exists())
        directory = self.other / "antigravity-cli/conversations"
        directory.mkdir(parents=True)
        (directory / (str(uuid.uuid4()) + ".db")).touch()
        with self.assertRaisesRegex(ValueError, "missing conversation_summaries"):
            expiry.check_store(self.other, True)
        self.assertFalse((directory.parent / "conversation_summaries.db").exists())
        with self.assertRaises(ValueError):
            expiry.plan("Matched 2 conversation(s) to delete (10 KB on disk):\n")
        with self.assertRaises(ValueError):
            expiry.plan("unknown output")

    def test_misdirected_listing_cannot_authorize_clean(self):
        old = self.conversation(self.primary)
        with patch.object(expiry, "preview", return_value=f"{uuid.uuid4()}  test") as preview:
            with self.assertRaisesRegex(ValueError, "does not match"):
                expiry.check_store(self.primary, True)
        preview.assert_called_once()
        self.assertTrue(old.exists())

    def test_missing_spawner_keeps_group_and_reports_why(self):
        old = self.conversation(self.primary)
        store = old.parents[1]
        with closing(sqlite3.connect(store / "conversation_summaries.db")) as db:
            db.execute("UPDATE conversation_summaries SET spawner_conversation_id=?", (str(uuid.uuid4()),))
            db.commit()
        with patch("builtins.print") as log:
            self.assertEqual(expiry.eligible(store, {old.stem: {old.stem}}, time.time()), {})
        self.assertIn("missing or unverifiable", log.call_args.args[0])

    def test_discovers_both_thread_and_discovery_homes(self):
        discovery = self.home / ".estra2/kimi/threads/gemini-discovery/rw/home/.gemini"
        self.conversation(discovery)
        self.conversation(self.thread)
        self.assertEqual(set(expiry.stores()), {self.primary, self.other, discovery, self.thread})

    def test_estra_process_can_write_only_in_its_store(self):
        self.require_sandbox()
        store = self.conversation(self.thread).parents[1]
        outside = self.conversation(self.primary).parents[1] / "outside"
        # Stand in for agy with a writer under the same sandbox profile.
        with patch.object(expiry, "AGY", Path("/usr/bin/touch")):
            command = expiry.conversations(store)
        subprocess.run([*command, "inside"], cwd=store, check=True)
        self.assertTrue((store / "inside").exists())
        result = subprocess.run([*command, outside], cwd=store, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(outside.exists())


@unittest.skipUnless(expiry.AGY.is_file(), "requires the Antigravity CLI")
class NativeTest(Fixture):
    def setUp(self):
        try:
            master, slave = os.openpty()
        except PermissionError:
            self.skipTest("agy confirmation requires permission to open a pty")
        os.close(master)
        os.close(slave)
        super().setUp()

    def test_store_selection_boundary_and_protected_trees(self):
        recent = self.conversation(self.primary, age=119)
        old = self.conversation(self.other, age=120.01,
                                annotation=r'title: "Use \"starred: true\"" starred: false')
        precompact = old.parents[1] / "conversations_precompact" / old.name
        precompact.parent.mkdir()
        shutil.copy2(old, precompact)
        worker = self.conversation(self.other, parent=old.stem)
        keep = [self.conversation(self.other, age=119.99),
                self.conversation(self.other, pinned=True),
                self.conversation(self.other, active=True),
                self.conversation(self.other, annotation="pinned: true")]
        for kwargs in ({"annotation": 'title: "test" starred: true'}, {"age": 1}, {"active": True}):
            root = self.conversation(self.other)
            keep.extend([root, self.conversation(self.other, parent=root.stem, **kwargs)])
        parent = self.conversation(self.other, annotation="pinned: true")
        keep.extend([parent, self.conversation(self.other, parent=parent.stem)])
        keep.append(self.conversation(self.other))
        with closing(sqlite3.connect(old.parents[1] / "conversation_summaries.db")) as db:
            db.execute("UPDATE conversation_summaries SET last_modified_time=datetime('now') "
                       "WHERE conversation_id=?", (keep[-1].stem,))
            db.commit()
        backup = self.home / "recovery"
        with patch.dict(os.environ, AGY_CONFIG_DIR=str(self.primary)):
            self.assertEqual(expiry.check_store(self.other, False), (len(keep) + 2, 2))
            self.assertTrue(old.exists() and worker.exists())
            self.assertFalse(backup.exists())
            self.assertEqual(expiry.check_store(self.other, True), (len(keep) + 2, 2))
        self.assertTrue(all(path.exists() for path in keep + [recent]))
        for path in (old, worker):
            self.assertFalse(path.exists())
            with closing(sqlite3.connect(backup / "conversations" / path.name)) as db:
                self.assertEqual(db.execute("SELECT cascade_id FROM trajectory_meta").fetchone()[0], path.stem)
        self.assertTrue((backup / "annotations" / (old.stem + ".pbtxt")).is_file())
        self.assertFalse(precompact.exists())
        self.assertTrue((backup / "conversations_precompact" / old.name).is_file())
        with closing(sqlite3.connect(old.parents[1] / "conversation_summaries.db")) as db:
            self.assertEqual({row[0] for row in db.execute("SELECT conversation_id FROM conversation_summaries")},
                             {path.stem for path in keep})

        # Restore only the saved batch, leaving new activity in the index.
        later = self.conversation(self.other)
        shutil.copytree(backup / "conversations", old.parent, dirs_exist_ok=True)
        shutil.copytree(backup / "annotations", old.parents[1] / "annotations", dirs_exist_ok=True)
        old.touch()
        worker.touch()
        with closing(sqlite3.connect(old.parents[1] / "conversation_summaries.db")) as db:
            db.execute("ATTACH ? AS saved", (str(backup / "rows.db"),))
            self.assertEqual(set(db.execute("SELECT conversation_id FROM saved.conversation_summaries")),
                             {(old.stem,), (worker.stem,)})
            db.execute("INSERT OR IGNORE INTO main.conversation_summaries SELECT * FROM saved.conversation_summaries")
            db.commit()
            self.assertIn((later.stem,), db.execute("SELECT conversation_id FROM main.conversation_summaries"))
        self.assertEqual(expiry.check_store(self.other, False), (len(keep) + 3, 1))
        # A window later, agy can check the restored group's activity again.
        stamp = time.time() - 121 * 86400
        for path in (old, worker):
            os.utime(path, (stamp, stamp))
        self.assertEqual(expiry.check_store(self.other, False), (len(keep) + 3, 3))

    def test_failed_index_does_not_block_thread_store(self):
        self.require_sandbox()
        broken = self.conversation(self.primary)
        (broken.parents[1] / "conversation_summaries.db").write_bytes(b"unreadable")
        old = self.conversation(self.thread)
        with patch("sys.argv", [str(SCRIPT), "--apply"]):
            self.assertEqual(expiry.main(), 1)
        self.assertTrue(broken.exists())
        self.assertFalse(old.exists())
        self.assertFalse(self.other.exists())
        self.assertTrue(self.thread.exists())

    def test_failed_trash_and_activity_during_backup_cancel_deletion(self):
        old = self.conversation(self.primary)
        self.trash.write_text("#!/bin/sh\nexit 1\n")
        with self.assertRaises(subprocess.CalledProcessError):
            expiry.check_store(self.primary, True)
        self.assertTrue(old.exists())
        with patch.object(expiry, "recoverable_copy", side_effect=lambda *_: old.touch()):
            with self.assertRaisesRegex(ValueError, "changed during backup"):
                expiry.check_store(self.primary, True)
        self.assertTrue(old.exists())

    def test_new_subagent_after_preview_cancels_confirmation(self):
        old = self.conversation(self.primary)
        original = expiry.apply

        def add_child_then_apply(*args):
            self.conversation(self.primary, parent=old.stem, age=1)
            original(*args)

        with patch.object(expiry, "apply", side_effect=add_child_then_apply):
            with self.assertRaisesRegex(ValueError, "deletion list changed"):
                expiry.check_store(self.primary, True)
        self.assertEqual(len(list(old.parent.glob("*.db"))), 2)
        self.assertFalse((self.home / "recovery").exists())
