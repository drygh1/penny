"""What the route modules share: the database connection, errors, and the transaction query."""
import os
import sys
from pathlib import Path

from fastapi import HTTPException, Request

from ...money.categorize import NON_SPENDING, display_name
from ...storage import backup, db

# Inside the Mac app (PyInstaller), bundled files sit under sys._MEIPASS.
STATIC = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[3])) / "static"
DESKTOP = os.environ.get("PENNY_DESKTOP") == "1"  # running as the Mac app (app/mac/desktop.py)
NO_CACHE = {"Cache-Control": "no-cache"}  # browsers must check for a newer version each time
LOCAL_CLIENTS = {"127.0.0.1", "::1"}


def is_local(request: Request) -> bool:
    return (request.client.host if request.client else "") in LOCAL_CLIENTS


# `merchant` is the combined merchant (see merchant_aliases); rules, logos and
# everything shown use it. `own_merchant` is what the bank's wording gave.
# A split transaction (transaction_splits) comes out as one row per part, with
# id "<transaction id>#<part>", its part's amount and category; `tx_id` is
# always the whole transaction's id, and `whole_amount` its full amount.
_TX_COLUMNS = ("t.account_id, t.posted, t.description, t.payee, t.pending, t.category, t.affects_balance, "
               "t.merchant AS own_merchant, COALESCE(ma.merchant, t.merchant) AS merchant, t.amount AS whole_amount")
TX_SELECT = f"""
    SELECT t.id, t.tx_id, t.split_part, t.account_id, t.posted, t.amount, t.whole_amount, t.description,
           t.merchant, t.own_merchant, t.pending,
           COALESCE(t.split_category, o.category, d.category, r.category, t.category) AS category,
           COALESCE(d.category, r.category, t.category) AS default_category,
           (t.split_category IS NOT NULL OR o.category IS NOT NULL) AS edited,
           COALESCE(rv.reviewed, t.posted < COALESCE(
               (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'review_since'), 0)) AS reviewed,
           d.pattern AS description_rule, n.note,
           strftime('%Y-%m', t.posted, 'unixepoch', 'localtime') AS month,
           COALESCE(a.nickname, a.name) AS account_name
    FROM (SELECT t.id, t.id AS tx_id, NULL AS split_part, NULL AS split_category, t.amount, {_TX_COLUMNS}
          FROM transactions t LEFT JOIN merchant_aliases ma ON ma.alias = t.merchant
          WHERE t.id NOT IN (SELECT tx_id FROM transaction_splits)
          UNION ALL
          SELECT t.id || '#' || s.part, t.id, s.part, s.category, s.amount, {_TX_COLUMNS}
          FROM transaction_splits s JOIN transactions t ON t.id = s.tx_id
          LEFT JOIN merchant_aliases ma ON ma.alias = t.merchant) t
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN transaction_categories o ON o.tx_id = t.id
    LEFT JOIN reviewed rv ON rv.tx_id = t.tx_id
    LEFT JOIN transaction_notes n ON n.tx_id = t.tx_id
    LEFT JOIN merchant_rules r ON r.merchant = t.merchant
    LEFT JOIN description_rules d ON d.merchant = t.merchant AND d.pattern = (
        SELECT d2.pattern FROM description_rules d2
        WHERE d2.merchant = t.merchant AND instr(desc_key(t.description), d2.pattern) > 0
        ORDER BY length(d2.pattern) DESC LIMIT 1)
"""
SPENDING_FILTER = "category NOT IN ({})".format(",".join(f"'{c}'" for c in NON_SPENDING))
# Income sources colored on the dashboard, using the color slots in their
# colorblind-checked order. One per palette color, so in practice every source
# gets its own and only past the 20th do they share the gray slice.
INCOME_COLORS = 20


def merchant_namer(conn):
    """Each merchant's name: yours if you renamed it, else made from the bank's wording."""
    custom = dict(conn.execute("SELECT merchant, name FROM merchant_names").fetchall())
    return lambda merchant: custom.get(merchant) or display_name(merchant)


def get_conn():
    conn = db.connect()
    try:
        yield conn
    finally:
        conn.close()


def fail(e: Exception):
    raise HTTPException(status_code=400, detail=str(e))


def has_real_data(conn) -> bool:
    return db.get_setting(conn, "mode") in ("simplefin", "manual")


def backup_if_real(conn, reason: str | None = None):
    """Daily backup (or a safety backup before something destructive). Skipped for demo data."""
    if not has_real_data(conn):
        return
    try:
        backup.create(conn, reason) if reason else backup.daily_if_needed(conn)
    except OSError as e:
        print(f"Backup failed: {e}")
        if reason:  # never do something destructive without its safety backup
            fail(Exception(f"Couldn't make a safety backup first ({e}), so nothing was changed."))
