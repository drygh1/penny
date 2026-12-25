"""Checking GitHub for a newer version of the Mac app."""
import json
import os
import re
import time

import httpx
from fastapi import APIRouter, Depends
from pydantic import BaseModel

from ...errors import Invalid
from ...mac import updater
from ...storage import backup, db
from .common import DESKTOP, get_conn

router = APIRouter()


# Once a day the app asks GitHub for the newest release. Nothing about you or your
# data is sent; it's a plain request for the release list. Turn it off in Settings.

UPDATE_FEED = os.environ.get("PENNY_UPDATE_FEED", "https://api.github.com/repos/drygh1/penny/releases/latest")
UPDATE_EVERY = 24 * 3600


def _version_tuple(v: str) -> tuple:
    return tuple(int(p) for p in re.findall(r"\d+", v)[:3])


@router.get("/api/update")
def check_update(force: bool = False, conn=Depends(get_conn)):
    from ... import __version__
    enabled = db.get_setting(conn, "updates_off") is None
    result = {"current": __version__, "enabled": enabled, "available": False}
    if not (DESKTOP and enabled and UPDATE_FEED):
        return result
    checked = int(db.get_setting(conn, "update_checked_at") or 0)
    if force or time.time() - checked > UPDATE_EVERY:
        try:
            r = httpx.get(UPDATE_FEED, timeout=5, headers={"Accept": "application/vnd.github+json"})
            r.raise_for_status()
            release = r.json()
            latest = {"version": release.get("tag_name", "").lstrip("v"), "url": release.get("html_url", ""),
                      "notes": (release.get("body") or "")[:600], "download": updater.release_download(release)}
        except Exception:
            latest = None  # offline, or no public releases yet: try again tomorrow
        with conn:
            db.set_setting(conn, "update_checked_at", int(time.time()))
            if latest and latest["version"]:
                db.set_setting(conn, "update_latest", json.dumps(latest))
    latest = json.loads(db.get_setting(conn, "update_latest") or "null")
    if latest and _version_tuple(latest["version"]) > _version_tuple(__version__) \
            and db.get_setting(conn, "update_dismissed") != latest["version"]:
        result |= {"available": True, "latest": latest["version"], "url": latest["url"], "notes": latest["notes"],
                   # "Update now" needs a checked download and an app Penny is allowed to replace.
                   "can_install": bool(latest.get("download") and updater.running_app())}
    return result


@router.post("/api/update/install")
def install_update(conn=Depends(get_conn)):
    """Download the newest version, check it, and restart into it (see app/mac/updater.py)."""
    from ... import __version__
    latest = json.loads(db.get_setting(conn, "update_latest") or "null")
    if not (DESKTOP and latest and _version_tuple(latest["version"]) > _version_tuple(__version__)):
        raise Invalid("There's no newer version to install.")
    if not latest.get("download"):
        raise Invalid("This release can't be installed from inside Penny. Use Download instead.")
    if not updater.running_app():
        raise Invalid(updater.CANNOT_REPLACE)
    backup.backup_if_real(conn, "before-update")
    updater.install(latest["download"], latest["version"])
    return {"ok": True}


class UpdateSettingsBody(BaseModel):
    enabled: bool | None = None
    dismiss: str | None = None  # hide the notice for this version


@router.post("/api/update")
def update_settings(body: UpdateSettingsBody, conn=Depends(get_conn)):
    with conn:
        if body.enabled is not None:
            db.set_setting(conn, "updates_off", None if body.enabled else 1)
        if body.dismiss:
            db.set_setting(conn, "update_dismissed", body.dismiss)
    return {"ok": True}
