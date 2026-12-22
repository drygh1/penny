"""Your own descriptions of transactions, and which quiet banks ask to be reconnected."""
from tests.test_accounts import DAY, account, env  # noqa: F401


def txs(client, **params):
    return client.get("/api/transactions", params=params).json()


def test_description_is_saved_searched_and_removed(env):
    client, clock, run, db = env
    run([account("a", 10, [{"id": "1", "posted": clock["now"], "amount": "-30", "description": "SQ *CAFE"}])])
    put = lambda note, id="a:1": client.put("/api/transaction-note", json={"id": id, "note": note})
    assert put("  Dinner   with Mom ").status_code == 200
    [t] = txs(client, q="with mom")
    assert t["note"] == "Dinner with Mom" and t["description"] == "SQ *CAFE"
    run([account("a", 10, [{"id": "1", "posted": clock["now"], "amount": "-30", "description": "SQ *CAFE"}])])
    assert txs(client)[0]["note"] == "Dinner with Mom"

    # Both parts of a split show it, and it can be changed from either.
    client.put("/api/transaction-split", json={"id": "a:1", "parts": [
        {"amount": 10, "category": "Other"}, {"amount": 20, "category": "Other"}]})
    assert put("Lunch", "a:1#2").status_code == 200
    assert [t["note"] for t in txs(client)] == ["Lunch", "Lunch"]

    assert put("x" * 301).status_code == 400
    assert put("hi", "gone").status_code == 400
    put(" ")
    assert {t["note"] for t in txs(client)} == {None}


def test_description_follows_a_pending_charge_when_it_posts(env):
    client, clock, run, db = env
    tx = {"id": "p", "posted": clock["now"], "amount": "-30", "description": "SQ *CAFE", "pending": True}
    run([account("a", 10, [tx])])
    client.put("/api/transaction-note", json={"id": "a:p", "note": "Dinner"})
    clock["now"] += DAY
    run([account("a", 10, [tx | {"id": "final", "amount": "-36", "pending": False}])])
    [t] = txs(client)
    assert (t["id"], t["amount"], t["note"]) == ("a:final", -36, "Dinner")


def test_description_follows_a_merged_account(env):
    client, clock, run, db = env
    tx = {"id": "1", "posted": clock["now"], "amount": "-30", "description": "SQ *CAFE"}
    run([account("old", 10, [tx])])
    client.put("/api/transaction-note", json={"id": "old:1", "note": "Dinner"})
    clock["now"] += DAY
    run([account("new", 10, [tx | {"id": "2"}])])
    from app.sources import accounts
    accounts.merge_accounts(db.connect(), "old", "new")
    [t] = txs(client)
    assert (t["id"], t["note"]) == ("new:2", "Dinner")


def test_balance_only_accounts_ask_to_reconnect_only_when_simplefin_reports_it(env, monkeypatch):
    from app.sources import simplefin, sync
    client, clock, run, db = env
    old = clock["now"] - 10 * DAY
    wallet = account("w", 5, name="BTC Wallet") | {"balance-date": old, "org": {"name": "Coinbase"}}
    checking = account("c", 5, [{"id": "1", "posted": old, "amount": "-3", "description": "CAFE"}]) | {"balance-date": old}
    run([wallet, checking])
    reconnect = lambda: {a["id"]: a["reconnect"] for a in client.get("/api/status").json()["behind"]}
    assert reconnect() == {"w": False, "c": True}
    monkeypatch.setattr(simplefin, "fetch_accounts", lambda *a, **k: {
        "accounts": [wallet, checking], "errors": ["Connection to Coinbase may need attention"]})
    sync.sync(db.connect())
    assert reconnect() == {"w": True, "c": True}
