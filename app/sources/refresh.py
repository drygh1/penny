"""Bringing saved transactions up to date with Penny's current rules, each time it starts."""
from ..money.categorize import categorize, normalize_merchant
from ..money.transfers import card_money_in, match_transfers
from ..storage import db
from . import importer
from .marks import keeping_marks
from .sync import purchase_date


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

