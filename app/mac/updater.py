"""Installing a new version of the Mac app from inside it ("Update now").

Penny downloads the release's .dmg itself, checks it against the SHA-256 that GitHub
lists for it, and copies the Penny.app inside next to the running one. A small script
then waits for Penny to quit, swaps the new app in, keeps the old one in
~/Library/Application Support/Penny/updates, and opens the new one.

A file Penny downloads itself isn't marked as coming from the internet (only browsers
and the like mark them), so macOS doesn't ask "are you sure you want to open it?" again.
If anything fails before the swap, the running app is left exactly as it was.
"""
import hashlib
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

import httpx

from ..errors import Invalid

WORK = Path.home() / "Library" / "Application Support" / "Penny" / "updates"
BUNDLE_ID = "local.penny.app"  # set by scripts/build_mac_app.sh
# Passed on to the reopened app, so a copy started with its own data folder keeps it.
KEEP_ENV = ("PENNY_DATA_DIR", "PENNY_BACKUP_DIR", "PENNY_UPDATE_FEED")

SWAP_SCRIPT = """#!/bin/sh
# Penny's updater: wait for Penny to quit, put the new app in place of the old, open it.
pid="$1"; app="$2"; staged="$3"; old="$4"; shift 4
for _ in $(seq 1 120); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
if kill -0 "$pid" 2>/dev/null; then
  echo "Penny didn't quit; update cancelled"; rm -rf "$staged"; exit 1
fi
rm -rf "$old"
if mv "$app" "$old" && mv "$staged" "$app"; then
  xattr -dr com.apple.quarantine "$app" 2>/dev/null
  touch "$app"  # so Finder and the Dock notice the new icon
  echo "Updated $app"
else
  echo "Couldn't swap in the new app; putting the old one back"
  [ -d "$app" ] || mv "$old" "$app"
  rm -rf "$staged"
fi
open "$@" "$app"
"""


def release_download(release: dict) -> dict | None:
    """A GitHub release's .dmg and its checksum, or None if it has no checked .dmg."""
    for asset in release.get("assets") or []:
        digest = asset.get("digest") or ""
        if asset.get("name", "").endswith(".dmg") and digest.startswith("sha256:"):
            return {"url": asset["browser_download_url"], "sha256": digest.removeprefix("sha256:")}
    return None


def running_app() -> Path | None:
    """The Penny.app this process runs from, if Penny can replace it."""
    if not getattr(sys, "frozen", False):  # running from source
        return None
    app = Path(sys.executable).resolve().parents[2]  # Penny.app/Contents/MacOS/Penny
    if app.suffix != ".app" or "AppTranslocation" in app.parts:
        return None  # macOS runs it from a read-only copy until it's moved out of Downloads
    return app if os.access(app.parent, os.W_OK) else None


CANNOT_REPLACE = ("This copy of Penny can't update itself. Move it to your Applications folder, "
                  "or use Download to install the new version by hand.")


def _run(args: list[str], failed: str):
    try:
        subprocess.run(args, check=True, capture_output=True, timeout=120)
    except (OSError, subprocess.SubprocessError) as e:
        raise Invalid(f"{failed}, so nothing was changed.") from e


def install(download: dict, version: str):
    """Get the new app ready beside the running one, then quit so the script can swap it in."""
    app = running_app()
    if not app:
        raise Invalid(CANNOT_REPLACE)
    WORK.mkdir(parents=True, exist_ok=True)
    staged = app.parent / ".Penny-update.app"  # on the same disk, so the swap is a quick rename
    shutil.rmtree(staged, ignore_errors=True)
    with tempfile.TemporaryDirectory(dir=WORK) as tmp:
        dmg, mount = Path(tmp) / "Penny.dmg", Path(tmp) / "mount"
        sha = hashlib.sha256()
        try:
            with httpx.stream("GET", download["url"], follow_redirects=True, timeout=60) as r:
                r.raise_for_status()
                with dmg.open("wb") as f:
                    for chunk in r.iter_bytes(1 << 20):
                        sha.update(chunk)
                        f.write(chunk)
        except (httpx.HTTPError, OSError) as e:
            raise Invalid("Couldn't download the update. Check your internet connection and try again.") from e
        if sha.hexdigest() != download["sha256"]:
            raise Invalid("The download didn't match the one published on GitHub, so nothing was changed.")
        _run(["hdiutil", "attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", str(mount), str(dmg)],
             "Couldn't open the downloaded update")
        try:
            new = mount / "Penny.app"
            try:
                info = plistlib.loads((new / "Contents" / "Info.plist").read_bytes())
            except (OSError, plistlib.InvalidFileException) as e:
                raise Invalid("The download doesn't contain Penny, so nothing was changed.") from e
            if info.get("CFBundleIdentifier") != BUNDLE_ID or info.get("CFBundleShortVersionString") != version:
                raise Invalid(f"The download isn't Penny {version}, so nothing was changed.")
            _run(["ditto", str(new), str(staged)], "Couldn't copy the new version into place")
        finally:
            subprocess.run(["hdiutil", "detach", "-quiet", str(mount)], capture_output=True)
    try:
        _run(["codesign", "--verify", "--deep", str(staged)], "The new version's signature didn't check out")
    except Invalid:
        shutil.rmtree(staged, ignore_errors=True)
        raise

    script = WORK / "swap.sh"
    script.write_text(SWAP_SCRIPT)
    env_args = [a for k in KEEP_ENV if k in os.environ for a in ("--env", f"{k}={os.environ[k]}")]
    with (WORK / "update.log").open("a") as log:
        subprocess.Popen(["/bin/sh", str(script), str(os.getpid()), str(app), str(staged),
                          str(WORK / "Penny-previous.app"), *env_args],
                         stdout=log, stderr=log, start_new_session=True)
    threading.Timer(1.0, _quit).start()  # after the page has its answer


def _quit():
    """Close Penny's window, which ends the app (see app/mac/desktop.py)."""
    import webview
    for window in list(webview.windows):
        window.destroy()
