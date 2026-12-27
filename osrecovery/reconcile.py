"""Publish reconciliation, read-only: did a publish that timed out reach the environment?

Compares the module's version list, as the module reader reports it, with a snapshot taken before the publish.
The only reader command ever run is `studio versions`. Anything short of proof is UNKNOWN.
"""

import json
import os
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path

COMMANDS = ("publish-snapshot", "publish-check")
READER_ENV = "OSRECOVERY_READER"
# An older snapshot could count an earlier publish of yours as the one that timed out.
MAX_AGE = timedelta(minutes=60)


def unknown(reason: str) -> dict:
    return {"status": "UNKNOWN", "reason": reason}


def read_versions(reader: str, module: str, run) -> tuple[str, int | None, list[dict]]:
    """(environment, published version or None, rows newest first). Raises ValueError with the reason."""
    command = [reader, "studio", "versions", module, "--limit", "5", "--refresh"]
    try:
        done = run(command, capture_output=True, text=True, encoding="utf-8", timeout=120)
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError(f"The module reader did not run: {type(error).__name__}.") from error
    if done.returncode != 0:
        raise ValueError(f"The module reader failed (exit {done.returncode}).")
    try:
        data = json.loads(done.stdout)
    except ValueError as error:
        raise ValueError("The module reader's output is not JSON.") from error
    try:
        rows = [{**row, "version": int(row["version"])} for row in data["versions"]]
        if not rows or not data["environment"]:
            raise ValueError
        published = data["publishedVersion"]  # null is read as "never published" (shape unverified)
        return data["environment"], None if published is None else int(published), rows
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError("The module reader's output has an unexpected shape.") from error


def snapshot(reader: str, module: str, run=None, now=lambda: datetime.now(UTC)) -> dict:
    try:
        environment, published, rows = read_versions(reader, module, run or subprocess.run)
    except ValueError as error:
        return unknown(str(error))
    return {"status": "SNAPSHOT", "module": module, "environment": environment, "publishedVersion": published,
            "topVersion": max(row["version"] for row in rows), "time": now().isoformat()}


def check(reader: str, before: dict, uploader: str, run=None, now=lambda: datetime.now(UTC)) -> dict:
    try:
        environment, published, rows = read_versions(reader, before["module"], run or subprocess.run)
        top, taken = int(before["topVersion"]), datetime.fromisoformat(before["time"])
        if environment != before["environment"]:
            return unknown("The environment changed since the snapshot.")
        if not timedelta(0) <= now() - taken <= MAX_AGE:
            return unknown("The snapshot is too old (or dated in the future) to judge this publish.")
    except (KeyError, TypeError) as error:
        return unknown(f"The snapshot is incomplete ({type(error).__name__}).")
    except ValueError as error:
        return unknown(str(error))
    newer = [row for row in rows if row["version"] > top]
    if not newer:
        return unknown("There is no new row. The publish may have failed or still be in progress.")
    if len(newer) > 1:
        return unknown("There are several new rows.")
    new = newer[0]
    if published != new["version"]:
        return unknown("The new version was uploaded but is not published.")
    if str(new.get("uploadedBy", "")).casefold() != uploader.casefold():
        return unknown("The new version was uploaded by someone else.")
    try:
        uploaded = datetime.fromisoformat(new["uploadedDate"])
        if uploaded <= taken:
            return unknown("The new version's date is not after the snapshot.")
    except (KeyError, ValueError, TypeError):  # TypeError: a time without zone cannot be compared
        return unknown("The new version's date is missing, unreadable or has no time zone.")
    return {"status": "PUBLISHED", "module": before["module"], "environment": environment,
            "publishedVersion": published, "uploadedDate": new["uploadedDate"], "snapshotTime": before["time"],
            "reason": "One new published version, by this uploader, after the snapshot."}


def add_commands(commands) -> None:
    take = commands.add_parser("publish-snapshot", help="record the published version before a publish (read-only)")
    take.add_argument("--module", required=True)
    take.add_argument("--out", required=True, help="new file for the snapshot; an existing file is not overwritten")
    verify = commands.add_parser("publish-check", help="after a publish timeout, compare with a snapshot (read-only)")
    verify.add_argument("--snapshot", required=True)
    verify.add_argument("--uploader", required=True, help="user name the version list shows for your uploads")
    for command in (take, verify):
        command.add_argument("--reader", help=f"path of the module reader; default: {READER_ENV}")


def run_command(args) -> dict:
    reader = args.reader or os.environ.get(READER_ENV)
    if not reader:
        return unknown(f"No module reader: pass --reader or set {READER_ENV}.")
    try:
        if args.command == "publish-check":
            before = json.loads(Path(args.snapshot).read_text(encoding="utf-8"))
            return check(reader, before, args.uploader)
        if Path(args.out).exists():
            return unknown("The snapshot file already exists; use a new name.")
        result = snapshot(reader, args.module)
        if result["status"] == "SNAPSHOT":
            with open(args.out, "x", encoding="utf-8") as file:
                json.dump(result, file)
        return result
    except (OSError, ValueError) as error:
        return unknown(f"Snapshot file: {type(error).__name__}.")
