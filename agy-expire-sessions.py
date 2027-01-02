#!/opt/homebrew/bin/python3
"""Nightly local agy retention. Run without --apply for a dry run.

For recovery see README.org. Each agy-expired-* folder in Trash includes
the store path, files and selected summary rows. Restore the rows too and
touch the restored databases to restart their 120-day window.
"""
import argparse
import os
import re
import select
import shutil
import sqlite3
import subprocess
import tempfile
import time
from collections import defaultdict
from contextlib import closing
from pathlib import Path

HOME = Path.home().resolve()
AGY = HOME / ".local/bin/agy"
TRASH = "/opt/homebrew/bin/trash"
DAYS = 120
UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"

# Estra's sandboxed agents can write their stores. Keep native cleanup
# confined even if a store references a worktree elsewhere on the Mac.
ESTRA_PROFILE = """
(version 1)
(allow default)
(deny network* file-write* process-exec)
(allow process-exec (literal (param "AGY")))
(deny file-read-data (subpath "/Users") (subpath "/private/var/folders") (subpath "/private/tmp"))
(allow file-read-data (literal (param "AGY")) (subpath (param "STORE")))
(allow file-write* (subpath (param "STORE")) (literal "/dev/null"))
"""


def stores():
    yield HOME / ".gemini"
    yield HOME / ".gemini-gmail"
    threads = HOME / ".estra2/kimi/threads"
    try:
        entries = os.listdir(threads)
    except FileNotFoundError:
        return
    # Discovery homes share this layout but have no thr_ prefix.
    for name in sorted(entries):
        if (threads / name).is_dir():
            yield threads / name / "rw/home/.gemini"


def conversations(store):
    command = [AGY, "conversations"]
    if store.is_relative_to(HOME / ".estra2"):
        return ["/usr/bin/sandbox-exec", "-D", f"STORE={store}", "-D", f"AGY={AGY.resolve()}",
                "-p", ESTRA_PROFILE, *command]
    return command


def preview(store, env, *args):
    result = subprocess.run([*conversations(store), *args], env=env, cwd=env["HOME"],
                            capture_output=True, text=True, timeout=120)
    if result.returncode:
        raise ValueError(result.stderr.strip() or f"agy {args[0]} failed")
    return result.stdout


def plan(output):
    """Read agy's tree, ignoring titles. Refuse partial or unfamiliar tables."""
    if output.startswith("No conversations matched."):
        return {}
    header = re.match(r"Matched (\d+) (?:main )?conversation\(s\)"
                      r"(?: and (\d+) subagent\(s\))? to delete ", output)
    if not header:
        raise ValueError("unrecognized agy clean output")
    roots = {}
    for line in output.splitlines():
        row = re.match(rf"^  ([ │└├─]*)({UUID})\s", line)
        if row:
            prefix, cid = row.groups()
            if not prefix:
                roots[cid] = {cid}
            elif roots:
                roots[next(reversed(roots))].add(cid)
    if (len(roots) != int(header[1]) or
            sum(len(group) - 1 for group in roots.values()) != int(header[2] or 0)):
        raise ValueError("incomplete agy clean table")
    return roots


def eligible(store, groups, cutoff):
    # In 1.6.7 --older-than alone includes pinned and starred conversations.
    # Join the CLI's trees with summary links (including side questions and
    # spawners). A single protected or unmatched member keeps the whole group.
    links = defaultdict(set)

    def link(a, b):
        if b:
            links[a].add(b)
            links[b].add(a)

    candidates = set().union(*groups.values())
    for root, members in groups.items():
        for cid in members:
            link(root, cid)
    idle = set()
    verified = set()
    index = store / "conversation_summaries.db"
    with closing(sqlite3.connect(index.as_uri() + "?mode=ro", uri=True)) as db:
        for cid, parent, spawner, safe in db.execute("""
            SELECT conversation_id, parent_conversation_id, spawner_conversation_id,
                   status = 'CASCADE_RUN_STATUS_IDLE' AND NOT not_fully_idle AND NOT pinned
                   AND unixepoch(last_modified_time) < ? AND unixepoch(last_user_input_time) < ?
            FROM conversation_summaries""", (cutoff, cutoff)):
            link(cid, parent)
            link(cid, spawner)
            if safe is not None:
                verified.add(cid)
            if safe:
                idle.add(cid)
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='conversation_parents'").fetchone():
            for child, parent in db.execute("SELECT conversation_id, parent_id FROM conversation_parents"):
                link(child, parent)

    if candidates - verified:
        raise ValueError(f"{len(candidates - verified)} candidate(s) without verifiable activity")
    missing = {other for cid in candidates for other in links[cid] if other not in verified}
    if missing:
        print(f"{store}: keeping linked groups with {len(missing)} missing or unverifiable summaries")
    keep = set(links) - (candidates & idle)
    for cid in candidates:
        annotation = store / "annotations" / (cid + ".pbtxt")
        try:
            text = annotation.read_text()
        except FileNotFoundError:
            text = ""
        if "\x00" in text:
            raise ValueError(f"corrupt annotation {cid}")
        # Ignore quoted pbtxt strings and comments, including titles that
        # describe the fields themselves. Fields can share a line.
        fields = re.sub(r'''"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#[^\n]*''', " ", text)
        if re.search(r"\b(?:pinned|starred)\s*:\s*(?!false\b|0\b)\S", fields):
            keep.add(cid)
        path = store / "conversations" / (cid + ".db")
        if path.stat().st_mtime >= cutoff:
            keep.add(cid)
        try:
            wal = Path(str(path) + "-wal").stat()
            if wal.st_size and wal.st_mtime >= cutoff:
                keep.add(cid)
        except FileNotFoundError:
            pass
    pending = list(keep)
    while pending:
        for other in links[pending.pop()] - keep:
            pending.append(other)
            keep.add(other)
    return {root: members for root, members in groups.items() if root not in keep}


def snapshot(store, ids):
    # Keep WAL data and any pre-compaction copies alongside each database.
    files = {}
    for folder in ("conversations", "annotations", "conversations_precompact"):
        if (store / folder).is_symlink():
            raise ValueError(f"unexpected symlink in {store / folder}")
        try:
            names = os.listdir(store / folder)
        except FileNotFoundError:
            if folder != "conversations":
                continue
            raise
        for name in names:
            if name.partition(".")[0] in ids and not name.endswith("-shm"):
                path = store / folder / name
                if path.is_symlink() or not path.is_file():
                    raise ValueError(f"unexpected file {path}")
                stat = path.stat()
                files[path] = (stat.st_ino, stat.st_size, stat.st_mtime_ns)
    for cid in ids:
        if store / "conversations" / (cid + ".db") not in files:
            raise ValueError(f"missing conversation {cid}")
    return files


def save_summaries(store, dest, ids):
    # Native cleanup removes these rows. Simply copying the files back leaves
    # agy list working but the next expiry unable to verify activity or links.
    index = store / "conversation_summaries.db"
    with closing(sqlite3.connect(dest / "rows.db", uri=True)) as backup:
        backup.execute("ATTACH ? AS live", (index.as_uri() + "?mode=ro",))
        backup.execute("BEGIN")
        placeholders = ",".join("?" for _ in ids)
        for table in ("conversation_summaries", "conversation_parents"):
            if table == "conversation_parents" and not backup.execute(
                "SELECT 1 FROM live.sqlite_master WHERE name='conversation_parents'"
            ).fetchone():
                continue
            backup.execute(f"CREATE TABLE {table} AS SELECT * FROM live.{table} "
                           f"WHERE conversation_id IN ({placeholders})", tuple(ids))
        if backup.execute("SELECT count(*) FROM conversation_summaries").fetchone()[0] != len(ids):
            raise ValueError("missing recovery summaries")
        backup.commit()


def recoverable_copy(store, files, ids):
    # Keep originals in place for agy's lock, link and modification checks.
    with tempfile.TemporaryDirectory(prefix="agy-expired-") as folder:
        dest = Path(folder)
        (dest / "store.txt").write_text(str(store) + "\n")
        save_summaries(store, dest, ids)
        for source in files:
            target = dest / source.relative_to(store)
            target.parent.mkdir(exist_ok=True)
            shutil.copy2(source, target)
        subprocess.run([TRASH, dest], check=True, timeout=120)
        if dest.exists():
            raise ValueError("Trash did not take the recovery copy")
        print(f"{store}: copied to Trash as {dest.name} before confirming deletion", flush=True)


def apply(store, env, groups, cutoff):
    # --yes would accept a newly expanded tree, and explicit IDs bypass the
    # age filter. Inspect the exact pending deletion before answering agy.
    ids = set().union(*groups.values())
    master, slave = os.openpty()
    with os.fdopen(master, "wb", buffering=0) as terminal, os.fdopen(slave, "rb") as stdin:
        with subprocess.Popen([*conversations(store), "clean", *groups], env=env,
                              cwd=env["HOME"], stdin=stdin, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT) as proc:
            try:
                output = bytearray()
                while not output.endswith(b"[y/N]: "):
                    if not select.select([proc.stdout], [], [], 60)[0]:
                        raise ValueError("timed out waiting for agy confirmation")
                    chunk = os.read(proc.stdout.fileno(), 65536)
                    if not chunk:
                        raise ValueError("agy declined or changed its confirmation prompt")
                    output.extend(chunk)
                if b"\nProceed to delete " not in output or plan(output.decode()) != groups:
                    raise ValueError("agy deletion list changed")
                files = snapshot(store, ids)
                recoverable_copy(store, files, ids)
                if eligible(store, groups, cutoff) != groups or snapshot(store, ids) != files:
                    raise ValueError("activity, protection or files changed during backup")
                terminal.write(b"y\n")
                proc.communicate(timeout=300)
            finally:
                if proc.poll() is None:
                    proc.kill()
    remaining = ids & {p.stem for p in (store / "conversations").iterdir()}
    if proc.returncode or remaining:
        raise ValueError(f"agy clean exited {proc.returncode}, {len(remaining)} databases retained")


def check_store(account, execute):
    store = account / "antigravity-cli"
    directory = store / "conversations"
    try:
        names = os.listdir(directory)
    except FileNotFoundError:
        return None
    index = store / "conversation_summaries.db"
    if directory.resolve() != directory or any((store / name).is_symlink() for name in
            ("conversation_summaries.db", "annotations", "conversations_precompact")):
        raise ValueError("unexpected symlink in store")
    ids = {name[:-3] for name in names if name.endswith(".db")}
    if not names:
        return 0, 0
    if not ids:
        raise ValueError("no recognizable databases in nonempty store")
    if not index.is_file():
        raise ValueError("missing conversation_summaries.db")
    # HOME selects the actual store. AGY_CONFIG_DIR alone still uses the
    # default account. Don't inherit account overrides from the calling shell.
    with tempfile.TemporaryDirectory() as home:
        (Path(home) / ".gemini").symlink_to(account)
        env = {"HOME": home, "PATH": "/usr/bin:/bin"}
        cutoff = time.time() - DAYS * 86400
        listing = preview(store, env, "list", "--limit", "0")
        if set(re.findall(rf"^({UUID})\s", listing, re.M)) != ids:
            raise ValueError("agy list does not match the local databases")
        groups = plan(preview(store, env, "clean", "--older-than", f"{DAYS}d", "--dry-run"))
        if not set().union(*groups.values()) <= ids:
            raise ValueError("agy clean returned unexpected conversations")
        selected = eligible(store, groups, cutoff)
        count = sum(map(len, selected.values()))
        if selected and execute:
            apply(store, env, selected, cutoff)
        return len(ids), count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="preview only (default)")
    mode.add_argument("--apply", action="store_true", help="back up and expire eligible conversations")
    execute = parser.parse_args().apply
    action = "expired" if execute else "would_expire"
    print(time.strftime("--- %Y-%m-%d %I:%M:%S %p %Z"), f"days={DAYS} dry_run={not execute}", flush=True)
    checked = missing = failed = total = expired = 0
    for account in stores():
        label = account.relative_to(HOME)
        try:
            result = check_store(account, execute)
            if result is None:
                missing += 1
                if account.parent == HOME:
                    print(f"{label}: no conversation store")
                continue
            saved, count = result
            checked += 1
            total += saved
            expired += count
            print(f"{label}: saved={saved} {action}={count}")
        except (OSError, sqlite3.Error, ValueError, subprocess.SubprocessError) as error:
            print(f"SKIP {label}: {error}", flush=True)
            failed += 1
    print(f"checked={checked} absent={missing} failed={failed} saved={total} {action}={expired}")
    return int(failed > 0)


if __name__ == "__main__":
    raise SystemExit(main())
