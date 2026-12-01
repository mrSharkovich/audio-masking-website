"""Offline maintenance for the demo database and its dedicated temporary directory."""
import argparse
from pathlib import Path
import re
import shutil
from time import time

from .account_store import AccountStore
from .legal import cleanup


WORKSPACE = re.compile(r"audiomask-(?:(?:mask|quality)-)?[a-z0-9_]{8}")
TEMP_MAX_AGE = 24 * 60 * 60


def remove_stale_workspaces(root, *, current=None):
    if not root.is_dir() or root.is_symlink() or root.resolve() != root.absolute():
        raise ValueError("Provide the dedicated, resolved AudioMask temporary directory.")
    cutoff = (time() if current is None else current) - TEMP_MAX_AGE
    for entry in root.iterdir():
        if (WORKSPACE.fullmatch(entry.name) and not entry.is_symlink()
                and entry.resolve() == entry and entry.is_dir() and entry.stat().st_mtime <= cutoff):
            shutil.rmtree(entry)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", required=True, type=Path)
    parser.add_argument("--temp-directory", type=Path)
    parser.add_argument("--offline", required=True, action="store_true",
                        help="All AudioMask processes using these paths are stopped.")
    args = parser.parse_args()
    if not args.database.is_file():
        parser.error("Provide an existing account database.")
    with AccountStore(args.database).connect() as db:
        db.execute("BEGIN IMMEDIATE")
        cleanup(db)
    if args.temp_directory is not None:
        remove_stale_workspaces(args.temp_directory.absolute())


if __name__ == "__main__":
    main()
