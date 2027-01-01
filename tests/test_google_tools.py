import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]


class GoogleToolsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.bin = self.home / ".local/bin"
        self.bin.mkdir(parents=True)
        self.config = self.home / ".config/jp-google"
        self.config.mkdir(parents=True)
        self.env = dict(HOME=str(self.home), PATH=f"{self.bin}:/usr/bin:/bin",
                        GOG_ACCOUNT="wrong", GOG_ACCESS_TOKEN="wrong", GOG_AUTH_MODE="adc",
                        GWSCLI_OAUTH_TOKEN="wrong", PYTHONPATH=str(self.home))
        for name in ("gwscli", "gog", "uv"):
            file = self.bin / name
            file.write_text('#!/bin/sh\necho "$*|$GOG_ACCESS_TOKEN|$GWSCLI_OAUTH_TOKEN|$GOG_AUTH_MODE"\n')
            file.chmod(0o755)
        for account in ("work", "personal"):
            email = f"{account}@example.invalid"
            (self.config / f"{account}.email").write_text(email)
            (self.config / f"{account}.token.json").write_text(json.dumps(
                {"email": email, "credentials": {"token": account, "valid": False}}))

        # Exercise the actual lock, atomic save, identity check and exec across processes.
        (self.home / "sitecustomize.py").write_text("""
import json, sys, time
from types import SimpleNamespace
from pathlib import Path
class RefreshError(Exception):
    pass
class Credentials:
    @staticmethod
    def from_authorized_user_info(info):
        c = Credentials()
        c.__dict__.update(info)
        return c
    def refresh(self, request):
        if self.token == "revoked":
            raise RefreshError("sensitive response", {"error": "invalid_grant"})
        with (Path.home() / "refreshed").open("a") as log:
            print(self.token, file=log)
        time.sleep(0.05)
        self.token += "-fresh"
        self.valid = True
    def to_json(self):
        return json.dumps(vars(self))
def get(url, headers, timeout):
    account = headers["Authorization"].split()[1].split("-")[0]
    return SimpleNamespace(raise_for_status=lambda: None, json=lambda: {
        "email_verified": True, "email": account + "@example.invalid"})
sys.modules["google.auth.exceptions"] = SimpleNamespace(RefreshError=RefreshError)
sys.modules["google.oauth2.credentials"] = SimpleNamespace(Credentials=Credentials)
sys.modules["google.auth.transport.requests"] = SimpleNamespace(Request=object)
sys.modules["requests"] = SimpleNamespace(get=get)
""")

    def call(self, *args):
        return subprocess.run([sys.executable, ROOT / "jp-google", *args], env=self.env,
                              capture_output=True, text=True, timeout=15)

    def test_simultaneous_refresh_and_writes(self):
        commands = [
            ("work", "gmail", "drafts", "create"),
            ("personal", "calendar", "create_event"),
            ("work", "calendar", "update_event"),
            ("personal", "gmail", "thread", "modify"),
        ] * 2
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            results = list(pool.map(lambda command: self.call(*command), commands))
        for (account, service, *args), result in zip(commands, results):
            self.assertEqual(result.returncode, 0, result.stderr)
            command = " ".join([service, *args])
            expected = (f"--account {account}@example.invalid {command}|{account}-fresh||"
                        if service == "gmail" else f"{command}||{account}-fresh|")
            self.assertEqual(result.stdout.strip(), expected)
            self.assertEqual((self.config / f"{account}.token.json").stat().st_mode & 0o777, 0o600)
        self.assertCountEqual((self.home / "refreshed").read_text().splitlines(), ["work", "personal"])

    def test_no_fallback_or_override(self):
        (self.config / "personal.token.json").rename(self.home / "saved")
        for service in ("gmail", "calendar"):
            result = self.call("personal", service, "read")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("personal: missing sign-in", result.stderr)
            self.assertFalse(result.stdout)
        for flag in ("--account=personal", "-apersonal", "--oauth_token", "--access-token"):
            self.assertIn("select identity", self.call("work", "gmail", flag).stderr)

    def test_query_after_option_terminator(self):
        query = "-after:2026/12/01 in:inbox"
        result = self.call("work", "gmail", "search", "--compact", "--", query)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"search --compact -- {query}|work-fresh", result.stdout)
        result = self.call("work", "calendar", "create_event", "--summary", "--", "--oauth_token=x")
        self.assertIn("select identity", result.stderr)

    def test_revocation_names_account_and_hides_response(self):
        path = self.config / "personal.token.json"
        data = json.loads(path.read_text())
        data["credentials"]["token"] = "revoked"
        path.write_text(json.dumps(data))
        result = self.call("personal", "calendar", "list_calendars")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("expired or revoked. Run jp-google personal login", result.stderr)
        self.assertNotIn("sensitive response", result.stderr)
        self.assertFalse(result.stdout)

    def test_missing_cli_is_distinct_from_missing_authorization(self):
        (self.bin / "gwscli").rename(self.home / "disabled")
        result = self.call("personal", "calendar", "list_events")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("personal: gwscli missing from PATH", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_wrong_refresh_does_not_replace_grant_or_run_cli(self):
        path = self.config / "work.token.json"
        wrong = path.read_text().replace('"token": "work"', '"token": "personal"')
        path.write_text(wrong)
        result = self.call("work", "gmail", "send")
        self.assertIn("work: wrong Google identity", result.stderr)
        self.assertFalse(result.stdout)
        self.assertEqual(path.read_text(), wrong)

    def checkout(self):
        clone = self.home / "dotfiles"
        clone.mkdir()
        for name in ("install-google-tools.sh", "jp-google"):
            shutil.copy(ROOT / name, clone)
        for directory in ("claude-skills", "gemini-skills"):
            shutil.copytree(ROOT / directory, clone / directory, symlinks=True)
        return clone

    def assert_gemini_skills(self, clone):
        self.assertTrue((self.bin / "jp-google").samefile(clone / "jp-google"))
        root = self.home / ".gemini/config/skills"
        for name in ("gmail", "google-calendar"):
            skill = root / name / "SKILL.md"
            self.assertTrue(skill.read_text().startswith(f"---\nname: {name}\ndescription: "))
        self.assertTrue((root / "google-calendar/render.py").samefile(
            clone / "claude-skills/meeting-options/render.py"))
        self.assertFalse((self.home / "refreshed").exists())

    def test_install_only_touches_gemini_skills(self):
        clone = self.checkout()
        install = [clone / "install-google-tools.sh"]
        subprocess.run(install, check=True, env=self.env, stdout=subprocess.PIPE)
        for provider in (".claude", ".codex", ".codex-gmail"):
            self.assertFalse((self.home / provider).exists())
            (self.home / provider / "skills").mkdir(parents=True)
        subprocess.run(install, check=True, env=self.env, stdout=subprocess.PIPE)
        self.assert_gemini_skills(clone)
        for provider in (".claude", ".codex", ".codex-gmail"):
            self.assertEqual(list((self.home / provider / "skills").iterdir()), [])

    def test_newcomputer_preserves_connector_instructions(self):
        clone = self.checkout()
        profiles = [self.home / name / "skills" for name in (".claude", ".codex", ".codex-gmail")]
        for root in profiles:
            root.mkdir(parents=True)
            for name in ("gmail", "google-calendar"):
                (root / name).symlink_to(self.home / "existing-connector")
        (self.home / "existing-connector").mkdir()

        # Exercise both automatic skill loops and the per-profile setup, skipping
        # unrelated machine provisioning (sudo, launch agents, shell settings).
        script = (ROOT / "newcomputer.bash").read_text()
        claude = script[script.index("for skill in "):script.index("for claude_config_dir in ")]
        codex = script[script.index("# Codex skills"):script.index("# Drop links to skills")]
        subprocess.run(["/bin/bash", "-eu", "-c", claude + codex],
                       env=dict(self.env, SCRIPTPATH=str(clone)), check=True, stdout=subprocess.PIPE)
        self.assert_gemini_skills(clone)
        for root in profiles:
            for name in ("gmail", "google-calendar"):
                self.assertTrue((root / name).samefile(self.home / "existing-connector"))
        for root in profiles[:2]:
            guidance = (root / "meeting-options/SKILL.md").read_text()
            self.assertIn("Google Calendar connector", guidance)
            self.assertNotIn("jp-google", guidance)
        self.assertFalse((profiles[2] / "meeting-options").is_symlink())
