"""Accounts SimpleFIN stops sending: flagged, then merged into their replacement."""
import time
from datetime import date, datetime

import pytest
from fastapi.testclient import TestClient

DAY = 86400


@pytest.fixture
def env(tmp_path, monkeypatch):
    from app.sources import simplefin, sync
    from app.storage import db
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "penny.db")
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


def account(id, balance, txs=(), name="Regular Savings"):
    return {"id": id, "name": name, "balance": str(balance), "balance-date": int(time.time()),
            "conn_id": "c", "org": {"name": "Credit Union"}, "transactions": list(txs)}


def test_reconnected_bank_is_flagged_and_merged(env):
    client, clock, run, db = env
    t0 = clock["now"]
    pay = {"id": "p1", "posted": t0, "amount": "1000", "description": "PAYROLL"}
    run([account("old", 5000, [pay, {"id": "o1", "posted": t0 - 3 * DAY, "amount": "-20", "description": "LUNCH"}])])
    client.put("/api/accounts/name", json={"id": "old", "name": "My savings"})
    [tx] = [t for t in client.get("/api/transactions").json() if t["description"] == "PAYROLL"]
    client.post("/api/review", json={"ids": [tx["id"]]})

    # Reconnected at SimpleFIN: the same account comes back under a new ID,
    # resending the payroll deposit, and the old one stops coming.
    clock["now"] += 2 * DAY
    run([account("new", 5000, [{"id": "n1", "posted": t0, "amount": "1000", "description": "PAYROLL"}])])

    status = client.get("/api/status").json()
    [d] = status["dropped"]
    assert (d["id"], d["name"], d["suggested"]) == ("old", "My savings", "new")
    assert client.get("/api/accounts").json()["net_worth"] == 10000  # counted twice

    r = client.post("/api/accounts/merge", json={"old_id": "old", "new_id": "new"}).json()
    assert r == {"moved": 1, "duplicates": 1}
    a = client.get("/api/accounts").json()
    assert a["net_worth"] == 5000
    assert [(x["id"], x["name"]) for x in a["accounts"]] == [("new", "My savings")]
    assert client.get("/api/status").json()["dropped"] == []
    txs = {t["description"]: t for t in client.get("/api/transactions").json()}
    assert set(txs) == {"PAYROLL", "LUNCH"}
    assert txs["PAYROLL"]["account_id"] == "new" and txs["LUNCH"]["id"] == "new:o1"
    review = client.get("/api/review", params={"show": "recent"}).json()["items"]
    assert [t["reviewed"] for t in review if t["description"] == "PAYROLL"] == [True]  # the check carried over


def test_merge_rebuilds_the_days_the_old_balance_was_frozen(env):
    from app.sources.accounts import merge_accounts
    _, _, _, db = env
    conn = db.connect()
    ts = lambda day: int(datetime.combine(date.fromisoformat(day), datetime.min.time()).timestamp()) + 12 * 3600
    with conn:
        conn.execute("INSERT INTO accounts (id, name, balance, synced_through) VALUES ('old', 'Savings', 8200.00, ?)",
                     (ts("2026-11-25"),))
        conn.execute("INSERT INTO accounts (id, name, balance) VALUES ('new', 'Savings', 6500.00)")
        snaps = [("old", "2026-11-20", 8200.00), ("old", "2026-11-25", 8200.00), ("old", "2026-11-30", 8200.00),
                 ("old", "2026-12-03", 8200.00), ("new", "2026-12-03", 6800.00)]
        conn.executemany("INSERT INTO balance_snapshots VALUES (?, ?, ?)", snaps)
        for i, (day, amount) in enumerate([("2026-11-25", 600.00), ("2026-11-25", -2000)]):
            conn.execute("INSERT INTO transactions (id, account_id, posted, amount, description, merchant, category) "
                         "VALUES (?, 'new', ?, ?, 'x', 'x', 'Transfers')", (f"new:{i}", ts(day), amount))
    merge_accounts(conn, "old", "new")
    got = dict(conn.execute("SELECT day, balance FROM balance_snapshots WHERE account_id = 'new'").fetchall())
    assert got["2026-11-20"] == got["2026-11-25"] == 8200.00  # right until the old connection stopped
    assert got["2026-11-26"] == got["2026-11-30"] == got["2026-12-02"] == 6800.00  # rebuilt, not frozen
    assert got["2026-12-03"] == 6800.00
    assert not conn.execute("SELECT 1 FROM balance_snapshots WHERE account_id = 'old'").fetchone()


def test_dropped_accounts_stop_recording_frozen_balances(env):
    client, clock, run, db = env
    run([account("a", 100), account("b", 50, name="Checking")])
    conn = db.connect()
    with conn:
        conn.execute("DELETE FROM balance_snapshots")
    clock["now"] += DAY
    run([account("a", 120)])
    assert [r[0] for r in conn.execute("SELECT account_id FROM balance_snapshots")] == ["a"]
    [d] = client.get("/api/status").json()["dropped"]
    assert d["id"] == "b" and d["suggested"] is None and [r["id"] for r in d["replacements"]] == ["a"]
    client.post("/api/accounts/hide", json={"id": "b"})
    assert client.get("/api/status").json()["dropped"] == []
    assert client.get("/api/accounts").json()["net_worth"] == 120
