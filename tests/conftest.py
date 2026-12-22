"""Setup every test file can use: Penny on a fresh, temporary database."""
import time

import pytest
from fastapi.testclient import TestClient

from tests.helpers import DAY


@pytest.fixture(autouse=True)
def isolated_backups(tmp_path, monkeypatch):
    """Keep every test's backups in a temp folder, never the real one."""
    from app.storage import backup
    monkeypatch.setattr(backup, "BACKUP_DIR", tmp_path / "backups")


@pytest.fixture(autouse=True)
def test_client_is_this_mac(monkeypatch):
    """Starlette's TestClient says requests come from "testclient"; count that as
    this Mac. (Real requests always carry an IP address.) test_remote.py sends
    requests as another device on purpose."""
    from app.server.routes import common
    monkeypatch.setattr(common, "LOCAL_CLIENTS", common.LOCAL_CLIENTS | {"testclient"})


@pytest.fixture
def penny_data(tmp_path, monkeypatch):
    """Penny's database in a temp folder, empty until something opens it."""
    from app.storage import db
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "penny.db")
    return db


@pytest.fixture
def client(penny_data):
    """The API, as the page on this Mac sees it, with no data yet."""
    from app.server.main import app
    return TestClient(app, base_url="http://127.0.0.1:8000")


@pytest.fixture
def demo_client(client):
    """The API with Penny's demo data loaded."""
    client.post("/api/demo")
    return client


@pytest.fixture
def env(penny_data, monkeypatch):
    """A fake SimpleFIN bank: `run(accounts)` syncs them, and `clock` sets what time it is."""
    from app.sources import simplefin, sync
    db = penny_data
    from app.server.main import app
    client = TestClient(app, base_url="http://127.0.0.1:8000")
    clock = {"now": int(time.time()) - 10 * DAY}
    monkeypatch.setattr(sync.time, "time", lambda: clock["now"])

    def run(accounts):
        monkeypatch.setattr(simplefin, "fetch_accounts", lambda url, start, end=None: {"accounts": accounts})
        conn = db.connect()
        with conn:
            db.set_setting(conn, "simplefin_access_url", "https://example.invalid")
        sync.sync(conn)
    return client, clock, run, db
