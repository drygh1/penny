"""Pull accounts and transactions from SimpleFIN into the local database."""
import json
import re
import time
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from datetime import time as dtime

from ..money.categorize import categorize, normalize_merchant
from ..storage import db
from . import importer, simplefin

DAY = 86400
WINDOW_DAYS = 45       # SimpleFIN Bridge recommends at most 45 days per request
FIRST_SYNC_DAYS = 365  # how far back to look the first time
OVERLAP_DAYS = 14      # re-fetch recent days so late-posting transactions are caught
CATCH_UP_DAYS = 90     # SimpleFIN keeps about this much history for a bank that fell behind
STALE_DAYS = 3         # a bank that hasn't updated in this long needs reconnecting


def upsert_account(conn, acct: dict):
    org = acct.get("org") or {}
    conn.execute(
        """INSERT INTO accounts (id, org_name, name, currency, balance, available_balance, balance_date)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             org_name = excluded.org_name, name = excluded.name, currency = excluded.currency,
             balance = excluded.balance, available_balance = excluded.available_balance,
             balance_date = excluded.balance_date""",
        (
            acct["id"],
            org.get("name") or org.get("domain"),
            acct.get("name") or "Account",
            acct.get("currency") or "USD",
            float(acct.get("balance") or 0),
            float(acct["available-balance"]) if acct.get("available-balance") else None,
            acct.get("balance-date"),
        ),
    )


PURCHASE_DATE_MAX_DAYS = 10
_DESCRIPTION_DATE = re.compile(r"date:?\s*(\d{1,2})/(\d{1,2})/(\d{2}(?:\d{2})?)\b", re.I)


def purchase_date(posted: int, description: str, transacted_at: int | None = None) -> int:
    """The day you made the purchase, which can be days before the bank posted it.

    SimpleFIN sends this as transacted_at. Bank CSVs only have the posted
    date, but some write the purchase date into the description
    ("...JUNEAU AKDate 10/24/26 PURCH..."). Only earlier dates within a few
    days count, so a stray date in a description can't move a transaction far.
    """
    candidates = [transacted_at] if transacted_at else []
    for m, d, y in _DESCRIPTION_DATE.findall(description):
        try:
            day = date(int(y) + 2000 if len(y) == 2 else int(y), int(m), int(d))
        except ValueError:
            continue
        candidates.append(int(datetime.combine(day, dtime(12, 0)).timestamp()))
    earlier = [c for c in candidates if 0 < posted - c <= PURCHASE_DATE_MAX_DAYS * DAY]
    return min(earlier, default=posted)


def fix_purchase_dates(conn) -> int:
    """Move already-saved transactions to the purchase date in their description."""
    updates = []
    for r in conn.execute("SELECT id, posted, description FROM transactions WHERE description LIKE '%date%'"):
        day = purchase_date(r["posted"], r["description"])
        if day != r["posted"]:
            updates.append((day, r["id"]))
    with conn:
        conn.executemany("UPDATE transactions SET posted = ? WHERE id = ?", updates)
    return len(updates)


def upsert_transaction(conn, account_id: str, tx: dict):
    amount = float(tx["amount"])
    description = " ".join((tx.get("description") or tx.get("memo") or "").split()) or "Unknown"
    payee = tx.get("payee")
    transacted = int(tx.get("transacted_at") or 0)
    posted = int(tx.get("posted") or 0) or transacted or int(time.time())
    posted = purchase_date(posted, description, transacted)
    conn.execute(
        """INSERT INTO transactions (id, account_id, posted, amount, description, payee, merchant, category, pending,
                                     affects_balance)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             posted = excluded.posted, amount = excluded.amount, description = excluded.description,
             payee = excluded.payee, pending = excluded.pending""",
        (
            f"{account_id}:{tx['id']}",
            account_id,
            posted,
            amount,
            description,
            payee,
            normalize_merchant(description, payee),
            db.resolve_category(conn, categorize(description, amount)),
            1 if tx.get("pending") else 0,
            0 if tx.get("affects_balance") is False else 1,
        ),
    )


def recategorize_all(conn) -> int:
    """Re-run automatic categories on every transaction.

    Auto categories depend only on the description and amount, so this is
    safe to repeat. It lets keyword improvements reach transactions synced
    earlier. Merchant rules are stored separately and still win.
    """
    names = set(db.category_names(conn))
    aliases = dict(conn.execute("SELECT old_name, new_name FROM category_aliases").fetchall())
    updates = []
    for r in conn.execute("SELECT id, description, amount, category FROM transactions"):
        new = aliases.get(categorize(r["description"], r["amount"]), categorize(r["description"], r["amount"]))
        new = new if new in names else "Other"
        if new != r["category"]:
            updates.append((new, r["id"]))
    with conn:
        conn.executemany("UPDATE transactions SET category = ? WHERE id = ?", updates)
    return len(updates)


TRANSFER_WINDOW_DAYS = 4
# Only transactions Penny couldn't otherwise place are paired, so a $20 dinner
# never pairs with a $20 payment from a friend.
_PAIRABLE = {"Other", "Income", "Reimbursements", "Transfers", "Credit Card Payments"}


def match_transfers(conn) -> int:
    """Mark money moving between your own accounts as Transfers.

    A withdrawal from one account and a deposit of the same amount into a
    different account within a few days are the two sides of one transfer
    (savings to checking, or checking paying off a credit card), whatever
    words the bank uses. Both sides become Transfers, so the move counts as
    neither spending nor income. When either side reads as a card payment, both
    become Credit Card Payments instead.
    """
    rows = conn.execute(
        "SELECT id, account_id, posted, amount, category FROM transactions WHERE amount != 0 ORDER BY posted"
    ).fetchall()
    paired = []
    for w, d in transfer_pairs([r for r in rows if r["category"] in _PAIRABLE]):
        card = "Credit Card Payments" in (w["category"], d["category"])
        paired += [(i, "Credit Card Payments" if card else "Transfers") for i in (w["id"], d["id"])]
    conn.executemany("UPDATE transactions SET category = ? WHERE id = ? AND category != ?",
                     [(cat, i, cat) for i, cat in paired])
    return len(paired) // 2


def transfer_pairs(rows):
    """(withdrawal, deposit) pairs: the same amount out of one account and into
    another within TRANSFER_WINDOW_DAYS. `rows` need account_id, posted and
    amount, sorted by posted; each deposit pairs with the nearest withdrawal."""
    deposits: dict[int, list] = {}
    for r in rows:
        if r["amount"] > 0:
            deposits.setdefault(round(r["amount"] * 100), []).append(r)
    window = TRANSFER_WINDOW_DAYS * 86400
    for w in rows:
        if w["amount"] >= 0:
            continue
        candidates = [d for d in deposits.get(round(-w["amount"] * 100), [])
                      if d["account_id"] != w["account_id"] and abs(d["posted"] - w["posted"]) <= window]
        if not candidates:
            continue
        d = min(candidates, key=lambda d: abs(d["posted"] - w["posted"]))
        deposits[round(d["amount"] * 100)].remove(d)
        yield w, d


MARK_MATCH_DAYS = 7
TIP_RANGE = 0.3  # a pending restaurant charge can post up to 30% higher once the tip is added


@contextmanager
def keeping_marks(conn):
    """Keep your checkmarks (Review), one-purchase categories, splits and descriptions when rows are replaced.

    Syncing drops pending rows and re-adds what's still pending, a pending
    charge posts under a new ID (sometimes with a tip added), and imported
    rows give way to the same transaction from SimpleFIN. Deleting a row
    deletes its marks, so they're noted first and put back: on the same ID
    if it returns, otherwise on the new row that replaced it.
    """
    saved = conn.execute("""
        SELECT t.id, t.account_id, t.posted, t.amount, t.merchant, r.reviewed, r.reviewed_at, o.category, n.note
        FROM transactions t
        LEFT JOIN reviewed r ON r.tx_id = t.id
        LEFT JOIN transaction_categories o ON o.tx_id = t.id
        LEFT JOIN transaction_notes n ON n.tx_id = t.id
        WHERE r.tx_id IS NOT NULL OR o.tx_id IS NOT NULL OR n.tx_id IS NOT NULL
           OR t.id IN (SELECT tx_id FROM transaction_splits)""").fetchall()
    splits: dict[str, list] = {}
    for r in conn.execute("SELECT tx_id, part, amount, category FROM transaction_splits ORDER BY tx_id, part"):
        splits.setdefault(r["tx_id"], []).append((r["part"], r["amount"], r["category"]))
    before = {r[0] for r in conn.execute("SELECT id FROM transactions")}
    yield
    now_rows = {r["id"]: r for r in conn.execute(
        "SELECT id, account_id, posted, amount, merchant FROM transactions")}
    claimed = set()

    marked = {s["id"] for s in saved}

    def replacement(s):
        # Rows new in this sync come first. An older row can take the marks only
        # on an exact amount and if it has none of its own: that's an imported row
        # giving way to the same transaction from SimpleFIN.
        def score(t):
            if t["account_id"] != s["account_id"] or abs(t["posted"] - s["posted"]) > MARK_MATCH_DAYS * DAY:
                return None
            new = t["id"] not in before
            if round(t["amount"], 2) == round(s["amount"], 2):
                return (0 if new else 2, abs(t["posted"] - s["posted"]))
            same_sign = (t["amount"] < 0) == (s["amount"] < 0)
            close = abs(t["amount"] - s["amount"]) <= abs(s["amount"]) * TIP_RANGE
            if new and t["merchant"] == s["merchant"] and same_sign and close:
                return (1, abs(t["amount"] - s["amount"]), abs(t["posted"] - s["posted"]))
            return None
        options = [(sc, t["id"]) for t in now_rows.values()
                   if t["id"] not in claimed and t["id"] not in marked and (sc := score(t)) is not None]
        return min(options)[1] if options else None

    for s in saved:
        target = s["id"] if s["id"] in now_rows else replacement(s)
        if target is None:
            continue
        claimed.add(target)
        if s["reviewed"] is not None:
            conn.execute("INSERT OR IGNORE INTO reviewed (tx_id, reviewed, reviewed_at) VALUES (?, ?, ?)",
                         (target, s["reviewed"], s["reviewed_at"]))
        if s["category"] is not None:
            conn.execute("INSERT OR IGNORE INTO transaction_categories (tx_id, category) VALUES (?, ?)",
                         (target, s["category"]))
        if s["note"] is not None:
            conn.execute("INSERT OR IGNORE INTO transaction_notes (tx_id, note) VALUES (?, ?)", (target, s["note"]))
        # A split moves only to the same amount; with a tip added, its parts wouldn't add up.
        if s["id"] in splits and round(now_rows[target]["amount"], 2) == round(s["amount"], 2):
            conn.executemany("INSERT OR IGNORE INTO transaction_splits (tx_id, part, amount, category) VALUES (?, ?, ?, ?)",
                             [(target, *part) for part in splits[s["id"]]])


_PAYMENT_WORDS = re.compile(r"(?<![a-z])(payment|pmt|pymt|autopay)", re.I)


def card_money_in(conn) -> int:
    """Money arriving on a credit card is never income.

    It's a payment toward the card (Bank of America's pending ones say only
    "PENDING PAYMENT") or a refund. On accounts that owe money (a negative
    balance), anything that was going to count as income becomes a Credit Card
    Payment if it mentions a payment. Otherwise it's a refund: it takes the
    category the merchant's purchases usually have (a ferry refund goes under
    Travel), or Other, so it offsets that spending. Categories you chose still win.
    """
    rows = conn.execute("""
        SELECT t.id, t.description, t.merchant FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE a.balance < 0 AND t.amount > 0 AND t.category = 'Income'""").fetchall()
    usual = {}
    for r in conn.execute("""
            SELECT merchant, category, COUNT(*) AS n FROM transactions
            WHERE amount < 0 AND category NOT IN ('Income', 'Transfers', 'Credit Card Payments', 'Investments')
            GROUP BY merchant, category ORDER BY n"""):
        usual[r["merchant"]] = r["category"]  # ordered by count, so the most common one ends up last
    updates = [("Credit Card Payments" if _PAYMENT_WORDS.search(r["description"]) else usual.get(r["merchant"], "Other"),
                r["id"]) for r in rows]
    conn.executemany("UPDATE transactions SET category = ? WHERE id = ?", updates)
    return len(updates)


# Merchant keys that older versions of Penny gave to more than one merchant.
# Their transactions get their key worked out again, once per start.
_SHARED_KEYS = ("transfer from", "transfer to")


def rekey_shared_merchants(conn) -> int:
    """Split merchants like "transfer from", which once held both "Transfer from
    Venmo" and "Transfer from Account 10", into the merchants they really are."""
    rows = conn.execute(f"SELECT id, description, payee, merchant FROM transactions "
                        f"WHERE merchant IN ({','.join('?' * len(_SHARED_KEYS))})", _SHARED_KEYS).fetchall()
    updates = [(new, r["id"]) for r in rows
               if (new := normalize_merchant(r["description"], r["payee"])) != r["merchant"]]
    with conn:
        conn.executemany("UPDATE transactions SET merchant = ? WHERE id = ?", updates)
    return len(updates)


def refresh_categories(conn):
    """Fix purchase dates and shared merchant keys, drop overlapping imports,
    re-run keyword categories, then pair transfers between accounts."""
    fix_purchase_dates(conn)
    rekey_shared_merchants(conn)
    with conn, keeping_marks(conn):
        for (account_id,) in conn.execute("SELECT id FROM accounts").fetchall():
            importer.drop_overlap(conn, account_id)
    recategorize_all(conn)
    with conn:
        card_money_in(conn)
        match_transfers(conn)


def snapshot_balances(conn, day: str | None = None):
    day = day or date.today().isoformat()
    conn.execute(
        """INSERT INTO balance_snapshots (account_id, day, balance)
           SELECT id, ?, balance FROM accounts
           -- Not an account SimpleFIN stopped sending: its balance is frozen, not real.
           WHERE last_seen IS NULL OR last_seen = (SELECT MAX(last_seen) FROM accounts)
           ON CONFLICT(account_id, day) DO UPDATE SET balance = excluded.balance""",
        (day,),
    )


def sync(conn) -> dict:
    access_url = db.get_setting(conn, "simplefin_access_url")
    if not access_url:
        raise simplefin.SimpleFINError("Not connected to SimpleFIN yet.")

    now = int(time.time())
    last = db.get_setting(conn, "last_sync")
    start = int(last) - OVERLAP_DAYS * DAY if last else now - FIRST_SYNC_DAYS * DAY
    # A bank that stopped updating missed transactions while the others kept
    # syncing. Reach back to where it left off so they come in once it's reconnected.
    behind = conn.execute(
        "SELECT MIN(synced_through) FROM accounts WHERE hidden = 0 AND last_seen = ?", (int(last or 0),)).fetchone()[0]
    if last and behind:
        start = min(start, max(behind - OVERLAP_DAYS * DAY, now - CATCH_UP_DAYS * DAY))

    # Download everything first, saving each response as soon as it arrives,
    # so what SimpleFIN sent is kept even if processing it fails.
    responses = []
    window_start = start
    while window_start < now:
        window_end = min(window_start + WINDOW_DAYS * DAY, now)
        data = simplefin.fetch_accounts(access_url, window_start, window_end)
        with conn:
            db.archive(conn, "simplefin", f"{date.fromtimestamp(window_start)} to {date.fromtimestamp(window_end)}",
                       json.dumps(data, sort_keys=True).encode())
        responses.append(data)
        window_start = window_end

    errors: list[str] = []
    named: set[str] = set()  # accounts and bank connections SimpleFIN says have a problem
    for data in responses:
        errors += data.get("errors") or []
        for e in data.get("errlist") or []:
            errors.append(e.get("msg", str(e)) if isinstance(e, dict) else str(e))
            if isinstance(e, dict):
                named |= {e[k] for k in ("account_id", "conn_id") if e.get(k)}
    errors = sorted(set(errors))
    latest = {acct["id"]: acct for data in responses for acct in data.get("accounts", [])}
    updated = {}  # account id -> when its bank last updated, for accounts with no problem
    for acct_id, acct in latest.items():
        if acct_id not in named and acct.get("conn_id") not in named:
            updated[acct_id] = int(acct.get("balance-date") or now)
    # The same, plus accounts whose bank is only named in an error's text.
    problems = [i for i, acct in latest.items() if i in named or acct.get("conn_id") in named
                or ((org := (acct.get("org") or {}).get("name")) and any(org.lower() in e.lower() for e in errors))]
    fresh = [a for a, when in updated.items() if when >= now - STALE_DAYS * DAY]

    tx_count = 0
    seen_accounts: set[str] = set()
    with conn:
        with keeping_marks(conn):
            # Pending transactions get new IDs once they post, so drop the old
            # pending rows and let this sync re-add whatever is still pending.
            # A bank that isn't updating keeps its pending rows until it is.
            conn.execute(f"DELETE FROM transactions WHERE pending = 1 AND account_id IN ({','.join('?' * len(fresh))})",
                         fresh)
            for data in responses:
                for acct in data.get("accounts", []):
                    upsert_account(conn, acct)
                    seen_accounts.add(acct["id"])
                    for tx in acct.get("transactions", []):
                        upsert_transaction(conn, acct["id"], tx)
                        tx_count += 1
            for acct_id in latest:
                conn.execute("UPDATE accounts SET last_seen = ? WHERE id = ?", (now, acct_id))
            for acct_id, when in updated.items():
                conn.execute("UPDATE accounts SET synced_through = MAX(COALESCE(synced_through, 0), ?) WHERE id = ?",
                             (when, acct_id))
            # Imported CSV history may overlap what SimpleFIN just returned.
            for account_id in seen_accounts:
                importer.drop_overlap(conn, account_id)
        card_money_in(conn)
        match_transfers(conn)
        snapshot_balances(conn)
        db.set_setting(conn, "last_sync", now)
        db.set_setting(conn, "sync_errors", json.dumps(errors) if errors else None)
        db.set_setting(conn, "sync_problem_accounts", json.dumps(problems) if problems else None)
        db.set_setting(conn, "mode", "simplefin")

    return {"accounts": len(seen_accounts), "transactions": tx_count, "errors": errors}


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
