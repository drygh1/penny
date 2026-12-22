"""Your marks on transactions (checkmarks, one-purchase categories, splits, descriptions) kept when rows are replaced."""
from contextlib import contextmanager

DAY = 86400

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

