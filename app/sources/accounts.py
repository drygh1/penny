"""Accounts as SimpleFIN sends them: banks that fell behind, accounts it stopped sending, and merging one into its replacement."""
import json
from datetime import date, timedelta

from ..money.transfers import match_transfers
from ..storage import db
from .sync import DAY, STALE_DAYS


def behind_accounts(conn) -> list[dict]:
    """Banks SimpleFIN still lists that haven't updated in STALE_DAYS.

    `reconnect` is whether that needs fixing: SimpleFIN reported a problem, or
    the account has transactions, so some may be missing. Without either, it's
    an account that only has a balance (Coinbase wallets) at an institution
    SimpleFIN rarely refreshes, and asking to reconnect it would never end.
    """
    last = db.get_setting(conn, "last_sync")
    if not last or db.get_setting(conn, "mode") != "simplefin":
        return []
    problems = set(json.loads(db.get_setting(conn, "sync_problem_accounts") or "[]"))
    return [dict(r) | {"reconnect": r["id"] in problems or bool(r["has_tx"])} for r in conn.execute(
        "SELECT id, COALESCE(nickname, name) AS name, org_name, synced_through, "
        "EXISTS (SELECT 1 FROM transactions t WHERE t.account_id = accounts.id) AS has_tx FROM accounts "
        "WHERE hidden = 0 AND last_seen = ? AND (synced_through IS NULL OR synced_through < ?) "
        "ORDER BY org_name, name", (int(last), int(last) - STALE_DAYS * DAY))]


def dropped_accounts(conn) -> list[dict]:
    """Accounts SimpleFIN stopped sending, with the accounts that may have replaced them.

    When a bank is reconnected at SimpleFIN Bridge, its accounts usually come
    back under new IDs. The old ones keep their last balance, so without this
    the same money counts twice in net worth.
    """
    last = db.get_setting(conn, "last_sync")
    if not last or db.get_setting(conn, "mode") != "simplefin":
        return []
    dropped = [dict(r) for r in conn.execute(
        "SELECT id, COALESCE(nickname, name) AS name, name AS bank_name, org_name, balance, last_seen FROM accounts "
        "WHERE hidden = 0 AND last_seen IS NOT NULL AND last_seen < ? ORDER BY org_name, name", (int(last),))]
    gone = {d["id"] for d in dropped}
    for d in dropped:
        # The same institution's current accounts, the one with the bank's same name first.
        others = [dict(r) for r in conn.execute(
            "SELECT id, COALESCE(nickname, name) AS name, name AS bank_name FROM accounts "
            "WHERE hidden = 0 AND org_name IS ? AND id != ? ORDER BY name != ?, COALESCE(nickname, name)",
            (d["org_name"], d["id"], d["bank_name"]))]
        d["replacements"] = [{"id": o["id"], "name": o["name"]} for o in others if o["id"] not in gone]
        d["suggested"] = next((o["id"] for o in others if o["id"] not in gone and o["bank_name"] == d["bank_name"]), None)
    return dropped


def merge_accounts(conn, old_id: str, new_id: str) -> dict:
    """Fold an account SimpleFIN stopped sending into the one that replaced it.

    Its transactions move over, except ones the new account already has (both
    connections can send the same days); those keep the new copy, which future
    syncs send again, and take over your checkmarks, categories, splits and descriptions.
    Its balance history moves over up to the last day it was right; from there
    to the new account's first recorded balance, the days are rebuilt from the
    new account's transactions. Your name for it carries over, and it's removed.
    """
    old = conn.execute("SELECT * FROM accounts WHERE id = ?", (old_id,)).fetchone()
    new = conn.execute("SELECT * FROM accounts WHERE id = ?", (new_id,)).fetchone()
    if not old or not new:
        raise ValueError("That account no longer exists.")
    if old_id == new_id:
        raise ValueError("Pick a different account to merge into.")
    day_of = lambda ts: date.fromtimestamp(ts).isoformat()
    mark_tables = ("reviewed", "transaction_categories", "transaction_splits", "transaction_notes")

    def move_marks(src: str, dest: str):
        for table in mark_tables:
            # The row being kept wins: its own marks stay, and splits are never mixed.
            if table == "transaction_splits" and conn.execute(
                    "SELECT 1 FROM transaction_splits WHERE tx_id = ?", (dest,)).fetchone():
                continue
            conn.execute(f"UPDATE OR IGNORE {table} SET tx_id = ? WHERE tx_id = ?", (dest, src))

    with conn:
        # Pending charges on the old account will never post there.
        conn.execute("DELETE FROM transactions WHERE account_id = ? AND pending = 1", (old_id,))
        copies: dict[tuple, list[str]] = {}
        for r in conn.execute("SELECT id, posted, amount, description FROM transactions "
                              "WHERE account_id = ? AND pending = 0 ORDER BY posted", (new_id,)):
            copies.setdefault((day_of(r["posted"]), round(r["amount"], 2), r["description"]), []).append(r["id"])
        duplicates = moved = 0
        for r in conn.execute("SELECT id, posted, amount, description FROM transactions WHERE account_id = ? "
                              "ORDER BY posted", (old_id,)).fetchall():
            suffix = r["id"][len(old_id):] if r["id"].startswith(f"{old_id}:") else f":{r['id']}"
            same = copies.get((day_of(r["posted"]), round(r["amount"], 2), r["description"]))
            if same:
                target, duplicate = same.pop(0), True
            else:
                target = f"{new_id}{suffix}"
                # The very same transaction, already under the new account.
                duplicate = conn.execute("SELECT 1 FROM transactions WHERE id = ?", (target,)).fetchone() is not None
            if duplicate:
                duplicates += 1
            else:
                cols = ("posted, amount, description, payee, merchant, category, pending, affects_balance")
                conn.execute(f"INSERT INTO transactions (id, account_id, {cols}) "
                             f"SELECT ?, ?, {cols} FROM transactions WHERE id = ?", (target, new_id, r["id"]))
                moved += 1
            move_marks(r["id"], target)
            conn.execute("DELETE FROM transactions WHERE id = ?", (r["id"],))

        # Balance history: the old account's, up to the last day it was right.
        first = conn.execute("SELECT day, balance FROM balance_snapshots WHERE account_id = ? ORDER BY day LIMIT 1",
                             (new_id,)).fetchone()
        right_until = old["synced_through"] or old["balance_date"]
        cutoff = day_of(right_until) if right_until else "9999-12-31"
        if first:
            cutoff = min(cutoff, (date.fromisoformat(first["day"]) - timedelta(days=1)).isoformat())
        conn.execute("UPDATE OR IGNORE balance_snapshots SET account_id = ? WHERE account_id = ? AND day <= ?",
                     (new_id, old_id, cutoff))
        conn.execute("DELETE FROM balance_snapshots WHERE account_id = ?", (old_id,))
        if first and right_until:
            # A recorded balance includes what posted before that day, so the
            # balance on day d is the first one less everything from d on.
            txs = [(day_of(t["posted"]), t["amount"]) for t in conn.execute(
                "SELECT posted, amount FROM transactions WHERE account_id = ? AND pending = 0 AND affects_balance = 1",
                (new_id,))]
            d = date.fromisoformat(cutoff) + timedelta(days=1)
            while d.isoformat() < first["day"]:
                day = d.isoformat()
                balance = first["balance"] - sum(a for t, a in txs if day <= t < first["day"])
                conn.execute("INSERT OR IGNORE INTO balance_snapshots (account_id, day, balance) VALUES (?, ?, ?)",
                             (new_id, day, round(balance, 2)))
                d += timedelta(days=1)

        if old["nickname"] and not new["nickname"]:
            conn.execute("UPDATE accounts SET nickname = ? WHERE id = ?", (old["nickname"], new_id))
        conn.execute("DELETE FROM accounts WHERE id = ?", (old_id,))
        match_transfers(conn)
    return {"moved": moved, "duplicates": duplicates}

