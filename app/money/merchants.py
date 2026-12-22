"""Merchants: your names for them, and combining several into one."""
from datetime import date

from ..errors import Invalid
from .categorize import display_name
from .ledger import SPENDING_FILTER, TX_SELECT, merchant_namer


def overview(conn):
    rows = conn.execute(f"""
        SELECT t.merchant, COUNT(*) AS count,
               ROUND(-SUM(CASE WHEN t.amount < 0 AND t.{SPENDING_FILTER} THEN t.amount ELSE 0 END), 2) AS spent,
               MAX(t.posted) AS last_posted, MAX(t.description) AS example,
               COUNT(DISTINCT desc_key(t.description)) AS variants,
               (SELECT COUNT(*) FROM description_rules d WHERE d.merchant = t.merchant) AS description_rules,
               r.category AS rule_category, l.version AS logo_version
        FROM ({TX_SELECT}) t
        LEFT JOIN merchant_rules r ON r.merchant = t.merchant
        LEFT JOIN merchant_logos l ON l.merchant = t.merchant
        GROUP BY t.merchant ORDER BY count DESC, spent DESC""").fetchall()
    # The automatic category is whichever one most of the merchant's transactions got.
    auto: dict[str, tuple[str, int]] = {}
    for r in conn.execute(
            "SELECT COALESCE(ma.merchant, t.merchant) AS merchant, t.category, COUNT(*) AS n "
            "FROM transactions t LEFT JOIN merchant_aliases ma ON ma.alias = t.merchant GROUP BY 1, 2"):
        if r["merchant"] not in auto or r["n"] > auto[r["merchant"]][1]:
            auto[r["merchant"]] = (r["category"], r["n"])
    name = merchant_namer(conn)
    combined: dict[str, list] = {}
    for r in conn.execute("SELECT alias, merchant FROM merchant_aliases ORDER BY alias"):
        combined.setdefault(r["merchant"], []).append({"merchant": r["alias"], "name": name(r["alias"])})
    return [dict(r) | {
        "name": name(r["merchant"]),
        "bank_name": display_name(r["merchant"]),  # what Penny would call it on its own
        "auto_category": auto[r["merchant"]][0],
        "last_date": date.fromtimestamp(r["last_posted"]).isoformat(),
        "combined": combined.get(r["merchant"], []),
    } for r in rows]


def rename(conn, merchant: str, name: str):
    """Give a merchant your own name, shown everywhere it appears. Syncs keep it."""
    name = " ".join(name.split())
    if len(name) > 60:
        raise Invalid("Keep merchant names to 60 characters or fewer.")
    with conn:
        if not name or name == display_name(merchant):
            conn.execute("DELETE FROM merchant_names WHERE merchant = ?", (merchant,))
        else:
            conn.execute("INSERT INTO merchant_names (merchant, name) VALUES (?, ?) "
                         "ON CONFLICT(merchant) DO UPDATE SET name = excluded.name", (merchant, name))
    return {"ok": True}


def combine(conn, merchant: str, others: list[str]):
    """Count other merchants' transactions as `merchant` from now on.

    Rules, pictures and names the others had move over when `merchant` has none of
    its own. Merchants already combined into one of the others come along.
    """
    keep = conn.execute("SELECT merchant FROM merchant_aliases WHERE alias = ?", (merchant,)).fetchone()
    target = keep["merchant"] if keep else merchant
    others = {o for o in others if o != target}
    if not others:
        raise Invalid("Choose at least one other merchant to combine.")
    with conn:
        for other in others:
            conn.execute("INSERT INTO merchant_aliases (alias, merchant) VALUES (?, ?) "
                         "ON CONFLICT(alias) DO UPDATE SET merchant = excluded.merchant", (other, target))
            conn.execute("UPDATE merchant_aliases SET merchant = ? WHERE merchant = ?", (target, other))
            conn.execute("INSERT OR IGNORE INTO merchant_rules (merchant, category) "
                         "SELECT ?, category FROM merchant_rules WHERE merchant = ?", (target, other))
            conn.execute("INSERT OR IGNORE INTO description_rules (merchant, pattern, category) "
                         "SELECT ?, pattern, category FROM description_rules WHERE merchant = ?", (target, other))
            conn.execute("INSERT OR IGNORE INTO merchant_logos (merchant, mime, image, version) "
                         "SELECT ?, mime, image, version FROM merchant_logos WHERE merchant = ?", (target, other))
            conn.execute("INSERT OR IGNORE INTO merchant_names (merchant, name) "
                         "SELECT ?, name FROM merchant_names WHERE merchant = ?", (target, other))
            for table in ("merchant_rules", "description_rules", "merchant_logos", "merchant_names"):
                conn.execute(f"DELETE FROM {table} WHERE merchant = ?", (other,))
    return {"ok": True, "merchant": target}
