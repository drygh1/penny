from datetime import date, timedelta

import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def client(tmp_path, monkeypatch):
    from app.storage import db
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "penny.db")
    from app.server.main import app
    c = TestClient(app, base_url="http://127.0.0.1:8000")
    days = [3, 10, 25, 45, 200]  # three in the last 30 days, two before
    text = "Date,Description,Amount\n" + "".join(
        f"{date.today() - timedelta(days=d):%m/%d/%Y},PINECREST GROCERY {d},-{d}.00\n" for d in days)
    mapping = c.post("/api/import/preview", json={"csv": text}).json()["mapping"]
    c.post("/api/import", json={"csv": text, "mapping": mapping, "new_account": {"name": "Checking", "balance": 500}})
    return c


def unchecked(client):
    return client.get("/api/review").json()


def test_starts_with_the_last_30_days(client):
    r = unchecked(client)
    assert r["remaining"] == 3 and len(r["items"]) == 3
    assert [t["amount"] for t in r["items"]] == [-25, -10, -3]  # oldest first, to work forward
    assert client.get("/api/status").json()["to_review"] == 3
    recent = client.get("/api/review", params={"show": "recent"}).json()["items"]
    assert {t["amount"]: t["reviewed"] for t in recent} == {-3: False, -10: False, -25: False, -45: True}


def test_check_uncheck_and_change(client):
    first, second, third = unchecked(client)["items"]
    client.post("/api/review", json={"ids": [first["id"]]})
    assert unchecked(client)["remaining"] == 2

    # Choosing a category checks it, and changes only that purchase.
    client.put("/api/transaction-category", json={"id": second["id"], "category": "Dining"})
    r = unchecked(client)
    assert [t["id"] for t in r["items"]] == [third["id"]]
    cats = {t["id"]: t["category"] for t in client.get("/api/transactions").json()}
    assert cats[second["id"]] == "Dining" and cats[third["id"]] == "Groceries"

    # Undo, even for something older than the starting line.
    old = [t for t in client.get("/api/review", params={"show": "recent"}).json()["items"] if t["amount"] == -45][0]
    client.post("/api/review", json={"ids": [first["id"], old["id"]], "reviewed": False})
    assert {t["id"] for t in unchecked(client)["items"]} == {first["id"], third["id"], old["id"]}

    client.post("/api/review", json={"all_unchecked": True})
    assert unchecked(client) == {"remaining": 0, "items": []}


def test_checks_survive_syncs_and_pending_charges_posting(tmp_path, monkeypatch):
    """Each sync drops pending rows and re-adds them, and a pending charge posts
    under a new ID, sometimes with a tip added. Checks and one-purchase
    categories must follow the transaction, not the row."""
    import time

    from app.sources import simplefin, sync
    from app.storage import db
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "penny.db")
    from app.server.main import app
    client = TestClient(app, base_url="http://127.0.0.1:8000")
    now = int(time.time())
    day = 86400

    def bank(*txs):
        account = {"id": "card", "name": "Card", "currency": "USD", "balance": "-100", "balance-date": now,
                   "org": {"name": "Bank"}, "transactions": [
                       {"id": i, "posted": p, "amount": a, "description": d, "pending": pend}
                       for i, p, a, d, pend in txs]}
        monkeypatch.setattr(simplefin, "fetch_accounts", lambda *args: {"accounts": [account], "errors": []})
        conn = db.connect()
        with conn:
            db.set_setting(conn, "simplefin_access_url", "https://example.invalid")
        sync.sync(conn)

    bank(("p1", now - 2 * day, -18.40, "PINECREST BISTRO", True),       # dinner, tip not in yet
         ("p2", now - 1 * day, -31.20, "MEADOWBROOK GROCERY", True),
         ("p3", now - 1 * day, -40.00, "VALERO", True))
    ids = {t["description"]: t["id"] for t in client.get("/api/review").json()["items"]}
    client.post("/api/review", json={"ids": [ids["PINECREST BISTRO"], ids["MEADOWBROOK GROCERY"]]})
    client.put("/api/transaction-category", json={"id": ids["VALERO"], "category": "Travel"})
    assert client.get("/api/review").json()["remaining"] == 0

    # Same pending charges again: nothing comes back unchecked.
    bank(("p1", now - 2 * day, -18.40, "PINECREST BISTRO", True),
         ("p2", now - 1 * day, -31.20, "MEADOWBROOK GROCERY", True),
         ("p3", now - 1 * day, -40.00, "VALERO", True))
    assert client.get("/api/review").json()["remaining"] == 0

    # They post under new IDs; the dinner with a tip added. A new purchase arrives too.
    bank(("t1", now - 2 * day, -22.08, "PINECREST BISTRO", False),
         ("t2", now - 1 * day, -31.20, "MEADOWBROOK GROCERY", False),
         ("t3", now - 1 * day, -40.00, "VALERO", False),
         ("t4", now, -5.25, "COFFEE CART", True))
    r = client.get("/api/review").json()
    assert [t["description"] for t in r["items"]] == ["COFFEE CART"]
    gas = [t for t in client.get("/api/transactions").json() if t["description"] == "VALERO"]
    assert len(gas) == 1 and gas[0]["category"] == "Travel" and gas[0]["edited"]


def only(client, amount):
    return [t for t in client.get("/api/transactions").json() if t["amount"] == amount][0]


def test_rule_from_an_edited_purchase_covers_the_merchant(client):
    tx = only(client, -10)
    client.put("/api/transaction-category", json={"id": tx["id"], "category": "Dining"})
    assert client.post("/api/transaction-rule", json={"id": tx["id"]}).json()["ok"]

    assert {t["category"] for t in client.get("/api/transactions").json()} == {"Dining"}
    assert not only(client, -10)["edited"]  # it follows the rule now


def test_rule_from_an_edited_purchase_can_cover_just_its_description(client):
    tx = only(client, -10)
    assert tx["description_key"] == "pinecrest grocery"
    client.put("/api/transaction-category", json={"id": tx["id"], "category": "Dining"})
    client.post("/api/transaction-rule", json={"id": tx["id"], "pattern": tx["description_key"]})
    rules = client.get("/api/merchant-descriptions", params={"merchant": tx["merchant"]}).json()["rules"]
    assert rules == [{"pattern": "pinecrest grocery", "category": "Dining"}]
    assert not only(client, -10)["edited"] and only(client, -10)["category"] == "Dining"


def test_purchase_keeps_its_category_when_the_rule_does_not_reach_it(client):
    tx = only(client, -10)
    client.put("/api/description-rules", json={"merchant": tx["merchant"], "pattern": "pinecrest", "category": "Travel"})
    client.put("/api/transaction-category", json={"id": tx["id"], "category": "Dining"})

    # The merchant's rule loses to the description rule, and a pattern can miss.
    client.post("/api/transaction-rule", json={"id": tx["id"]})
    client.post("/api/transaction-rule", json={"id": tx["id"], "pattern": "nothing like it"})
    assert only(client, -10)["edited"] and only(client, -10)["category"] == "Dining"
    assert only(client, -3)["category"] == "Travel"


def test_making_a_rule_checks_the_purchase(client):
    tx = only(client, -10)
    client.put("/api/transaction-category", json={"id": tx["id"], "category": "Dining"})
    client.post("/api/review", json={"ids": [tx["id"]], "reviewed": False})
    before = client.get("/api/review").json()
    assert tx["id"] in [t["id"] for t in before["items"]]

    # A rule that doesn't reach it still checks it, and nothing else is checked.
    client.post("/api/transaction-rule", json={"id": tx["id"], "pattern": "nothing like it"})
    after = client.get("/api/review").json()
    assert [t["id"] for t in after["items"]] == [t["id"] for t in before["items"] if t["id"] != tx["id"]]

    client.post("/api/review", json={"ids": [tx["id"]], "reviewed": False})
    client.post("/api/transaction-rule", json={"id": tx["id"]})
    assert tx["id"] not in [t["id"] for t in client.get("/api/review").json()["items"]]


def test_rule_needs_words_and_a_real_transaction(client):
    tx = only(client, -10)
    assert client.post("/api/transaction-rule", json={"id": tx["id"], "pattern": "123"}).status_code == 400
    assert client.post("/api/transaction-rule", json={"id": "gone"}).status_code == 400


def test_transactions_can_be_fetched_by_id_past_any_filter(client):
    """Review and Transactions keep a row you just changed, so its rule link stays."""
    old = only(client, -200)
    client.put("/api/transaction-category", json={"id": old["id"], "category": "Dining"})
    assert client.get("/api/review", params={"show": "recent"}).json()["items"][-1]["id"] != old["id"]
    rows = client.get("/api/transactions", params={"id": [old["id"]]}).json()
    assert [t["id"] for t in rows] == [old["id"]] and rows[0]["edited"]


def test_disconnected_bank_is_flagged_and_caught_up(tmp_path, monkeypatch):
    """A bank that stops updating keeps its pending charges, shows up as behind,
    and once reconnected the sync reaches back far enough to fill the gap."""
    import time

    from app.sources import simplefin, sync
    from app.storage import db
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "penny.db")
    from app.server.main import app
    client = TestClient(app, base_url="http://127.0.0.1:8000")
    day = 86400
    clock = {"now": int(time.time()) - 40 * day}
    monkeypatch.setattr(sync.time, "time", lambda: clock["now"])
    requested = []

    def run(chase_date, chase_txs, errlist=()):
        accounts = [
            {"id": "chk", "name": "Checking", "balance": "500", "balance-date": chase_date, "conn_id": "c1",
             "org": {"name": "Chase"}, "transactions": chase_txs},
            {"id": "card", "name": "Card", "balance": "-50", "balance-date": clock["now"], "conn_id": "c2",
             "org": {"name": "Amex"}, "transactions": []},
        ]

        def fetch(url, start, end=None):
            requested.append(start)
            return {"accounts": accounts, "errlist": list(errlist)}
        monkeypatch.setattr(simplefin, "fetch_accounts", fetch)
        conn = db.connect()
        with conn:
            db.set_setting(conn, "simplefin_access_url", "https://example.invalid")
        sync.sync(conn)

    t0 = clock["now"]
    run(t0, [{"id": "p", "posted": t0, "amount": "-9", "description": "COFFEE", "pending": True}])

    # Chase breaks: its data stops at t0 while syncs continue for 30 days.
    for _ in range(3):
        clock["now"] += 10 * day
        run(t0, [], errlist=[{"code": "gen.auth", "msg": "Chase needs attention", "conn_id": "c1"}])
    status = client.get("/api/status").json()
    assert [a["name"] for a in status["behind"]] == ["Checking"]
    assert status["sync_errors"] == ["Chase needs attention"]
    assert [a["behind"] for a in client.get("/api/accounts").json()["accounts"] if a["id"] == "chk"] == [True]
    assert db.connect().execute("SELECT pending FROM transactions WHERE description = 'COFFEE'").fetchone()[0] == 1

    # Reconnected: the sync reaches back to where Chase left off, not just 14 days.
    requested.clear()
    clock["now"] += 1 * day
    run(clock["now"], [{"id": "gap", "posted": t0 + 5 * day, "amount": "-20", "description": "LUNCH"}])
    assert min(requested) <= t0 - sync.OVERLAP_DAYS * day + 1
    status = client.get("/api/status").json()
    assert status["behind"] == [] and status["sync_errors"] == []
    assert db.connect().execute("SELECT COUNT(*) FROM transactions WHERE description = 'LUNCH'").fetchone()[0] == 1
