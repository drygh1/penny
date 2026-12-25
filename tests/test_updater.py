"""Update now: finding the checked download, refusing when Penny can't update, and the swap."""
import json
import os
import subprocess
import threading
import time

import pytest

from app.errors import Invalid
from app.mac import updater

DMG = {"name": "Penny-1.7.dmg", "browser_download_url": "https://example.com/Penny-1.7.dmg",
       "digest": "sha256:" + "ab" * 32}


def test_release_download_needs_a_dmg_with_a_checksum():
    assert updater.release_download({"assets": [DMG]}) == {"url": DMG["browser_download_url"], "sha256": "ab" * 32}
    assert updater.release_download({"assets": [{**DMG, "digest": None}]}) is None  # nothing to check it against
    assert updater.release_download({"assets": [{**DMG, "name": "notes.txt"}]}) is None
    assert updater.release_download({}) is None


def test_running_from_source_cannot_update_itself():
    assert updater.running_app() is None


@pytest.fixture
def newer_release(client, monkeypatch):
    """The Mac app on 1.6, with 1.7 out and its download listed."""
    import app
    from app.server.routes import updates
    from app.storage import db
    monkeypatch.setattr(app, "__version__", "1.6")
    monkeypatch.setattr(updates, "DESKTOP", True)
    latest = {"version": "1.7", "url": "https://example.com/1.7", "notes": "",
              "download": updater.release_download({"assets": [DMG]})}
    with db.connect() as conn:
        db.set_setting(conn, "update_latest", json.dumps(latest))
        db.set_setting(conn, "update_checked_at", int(time.time()))
    return latest


def test_install_refuses_when_this_copy_cant_be_replaced(client, newer_release):
    from app.storage import backup
    u = client.get("/api/update").json()
    assert u["available"] and u["can_install"] is False  # running from source: no Update now button
    r = client.post("/api/update/install")
    assert r.status_code == 400 and "can't update itself" in r.json()["detail"]
    assert backup.list_backups() == []  # refused before making a safety backup


def test_install_refuses_without_a_newer_version(client):
    r = client.post("/api/update/install")
    assert r.status_code == 400 and "no newer version" in r.json()["detail"]


def test_a_download_that_doesnt_match_changes_nothing(tmp_path, monkeypatch):
    app_dir = tmp_path / "Applications" / "Penny.app"
    app_dir.mkdir(parents=True)
    monkeypatch.setattr(updater, "running_app", lambda: app_dir)
    monkeypatch.setattr(updater, "WORK", tmp_path / "updates")

    class FakeStream:
        def __enter__(self): return self
        def __exit__(self, *a): pass
        def raise_for_status(self): pass
        def iter_bytes(self, n): yield b"not the real dmg"
    monkeypatch.setattr(updater.httpx, "stream", lambda *a, **k: FakeStream())

    with pytest.raises(Invalid, match="didn't match"):
        updater.install({"url": "https://example.com/x.dmg", "sha256": "ab" * 32}, "1.7")
    assert sorted(p.name for p in app_dir.parent.iterdir()) == ["Penny.app"]  # nothing staged beside it


def test_swap_script_waits_then_swaps_and_reopens(tmp_path):
    apps = tmp_path / "Applications"
    (apps / "Penny.app").mkdir(parents=True)
    (apps / "Penny.app" / "old").write_text("1.6")
    (apps / ".Penny-update.app").mkdir()
    (apps / ".Penny-update.app" / "new").write_text("1.7")
    # A stand-in for `open` that only records what it was asked to open.
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "open").write_text(f'#!/bin/sh\necho "$@" > "{tmp_path}/opened"\n')
    (bin_dir / "open").chmod(0o755)
    script = tmp_path / "swap.sh"
    script.write_text(updater.SWAP_SCRIPT)

    penny = subprocess.Popen(["sleep", "1"])  # stands in for Penny, still quitting
    threading.Thread(target=penny.wait).start()  # collect it when it ends, as launchd does for Penny
    env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}"}
    subprocess.run(["/bin/sh", str(script), str(penny.pid), str(apps / "Penny.app"), str(apps / ".Penny-update.app"),
                    str(tmp_path / "Penny-previous.app")], env=env, check=True, timeout=30)

    assert (apps / "Penny.app" / "new").read_text() == "1.7"
    assert (tmp_path / "Penny-previous.app" / "old").read_text() == "1.6"  # the old one is kept
    assert not (apps / ".Penny-update.app").exists()
    assert (tmp_path / "opened").read_text().strip() == str(apps / "Penny.app")
