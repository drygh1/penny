"""Transactions: categories, notes, review, splits, reimbursements, description rules."""
import time
from datetime import date
from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel

from ...money.categorize import description_key, display_name, is_payment_app
from ...money.ledger import SPENDING_FILTER, TX_SELECT, merchant_namer
from ...money.spending import period_filter
from ...storage import db
from .common import fail, get_conn

router = APIRouter()


# ---------- transactions ----------

@router.get("/api/transactions")
def transactions(month: str | None = None, category: str | None = None,
                 merchant: str | None = None, q: str | None = None,
                 id: list[str] | None = Query(None),
                 limit: int = 300, conn=Depends(get_conn)):
    where, params = [], []
    if id:  # these exact transactions, whatever their date or category
        where.append(f"id IN ({','.join('?' * len(id))})"); params += id
    if month:  # a month ("2026-10") or a whole year ("2026")
        clause, values = period_filter(month)
        where.append(clause); params += values
    if category:
        where.append("category = ?"); params.append(category)
    if merchant:
        where.append("merchant = ?"); params.append(merchant)
    if q:  # your own descriptions and merchant names count too
        where.append("(description LIKE ? OR note LIKE ? OR merchant LIKE ? OR merchant IN "
                     "(SELECT merchant FROM merchant_names WHERE name LIKE ?))"); params += [f"%{q}%"] * 4
    sql = f"SELECT * FROM ({TX_SELECT})"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY posted DESC LIMIT ?"
    rows = conn.execute(sql, (*params, limit)).fetchall()
    name = merchant_namer(conn)
    return [dict(r) | {"date": date.fromtimestamp(r["posted"]).isoformat(),
                       "name": name(r["merchant"]), "bank_name": display_name(r["merchant"]),
                       "description_key": description_key(r["description"])} for r in rows]


class RuleBody(BaseModel):
    merchant: str
    category: str


@router.put("/api/merchant-rules")
def set_rule(body: RuleBody, conn=Depends(get_conn)):
    if body.category not in db.category_names(conn):
        fail(Exception(f"Unknown category: {body.category}"))
    with conn:
        conn.execute(
            "INSERT INTO merchant_rules (merchant, category) VALUES (?, ?) "
            "ON CONFLICT(merchant) DO UPDATE SET category = excluded.category",
            (body.merchant, body.category))
    return {"ok": True}


@router.delete("/api/merchant-rules")
def delete_rule(merchant: str, conn=Depends(get_conn)):
    """Remove a rule so the merchant goes back to its automatic category."""
    with conn:
        conn.execute("DELETE FROM merchant_rules WHERE merchant = ?", (merchant,))
    return {"ok": True}


class TransactionCategoryBody(BaseModel):
    id: str
    category: str


@router.put("/api/transaction-category")
def set_transaction_category(body: TransactionCategoryBody, conn=Depends(get_conn)):
    """Put one transaction in a category, leaving the rest of its merchant alone."""
    if body.category not in db.category_names(conn):
        fail(Exception(f"Unknown category: {body.category}"))
    if not conn.execute("SELECT 1 FROM transactions WHERE id = ?", (body.id,)).fetchone():
        fail(Exception("That transaction no longer exists." if "#" not in body.id
                       else "That's part of a split. Use Edit split to change its parts."))
    with conn:
        conn.execute("DELETE FROM transaction_splits WHERE tx_id = ?", (body.id,))  # one category replaces a split
        conn.execute(
            "INSERT INTO transaction_categories (tx_id, category) VALUES (?, ?) "
            "ON CONFLICT(tx_id) DO UPDATE SET category = excluded.category",
            (body.id, body.category))
        mark_reviewed(conn, [body.id])  # choosing a category is checking it
    return {"ok": True}


class TransactionNoteBody(BaseModel):
    id: str
    note: str


@router.put("/api/transaction-note")
def set_transaction_note(body: TransactionNoteBody, conn=Depends(get_conn)):
    """Your own description of one transaction. A blank one removes it."""
    tx_id = body.id.split("#", 1)[0]  # a split's parts share their transaction's description
    if not conn.execute("SELECT 1 FROM transactions WHERE id = ?", (tx_id,)).fetchone():
        fail(Exception("That transaction no longer exists."))
    note = " ".join(body.note.split())
    if len(note) > 300:
        fail(Exception("Keep the description to 300 characters."))
    with conn:
        if note:
            conn.execute("INSERT INTO transaction_notes (tx_id, note) VALUES (?, ?) "
                         "ON CONFLICT(tx_id) DO UPDATE SET note = excluded.note", (tx_id, note))
        else:
            conn.execute("DELETE FROM transaction_notes WHERE tx_id = ?", (tx_id,))
    return {"ok": True}


# ---------- review ----------
# New transactions wait on the Review page until you've checked their category,
# by confirming it or changing it.

REVIEW_RECENT_DAYS = 60


def mark_reviewed(conn, ids: list[str], reviewed: bool = True):
    ids = list(dict.fromkeys(i.split("#", 1)[0] for i in ids))  # a split's part ("id#2") checks its transaction
    now = int(time.time())
    conn.executemany("INSERT INTO reviewed (tx_id, reviewed, reviewed_at) "
                     "SELECT id, ?, ? FROM transactions WHERE id = ? "
                     "ON CONFLICT(tx_id) DO UPDATE SET reviewed = excluded.reviewed, reviewed_at = excluded.reviewed_at",
                     [(int(reviewed), now, i) for i in ids])


@router.get("/api/review")
def review_list(show: Literal["unchecked", "recent"] = "unchecked", limit: int = 200, conn=Depends(get_conn)):
    """Unchecked transactions (oldest first, so you work forward in time), or
    everything from the last 60 days, checked or not (newest first)."""
    if show == "unchecked":
        sql = f"SELECT * FROM ({TX_SELECT}) WHERE NOT reviewed ORDER BY posted, id LIMIT ?"
        params = (limit,)
    else:
        since = int(time.time()) - REVIEW_RECENT_DAYS * 86400
        sql = f"SELECT * FROM ({TX_SELECT}) WHERE posted >= ? ORDER BY posted DESC, id LIMIT ?"
        params = (since, limit)
    rows = conn.execute(sql, params).fetchall()
    remaining = conn.execute(f"SELECT COUNT(*) FROM ({TX_SELECT}) WHERE NOT reviewed").fetchone()[0]
    name = merchant_namer(conn)
    return {
        "remaining": remaining,
        "items": [dict(r) | {"date": date.fromtimestamp(r["posted"]).isoformat(),
                             "name": name(r["merchant"]), "bank_name": display_name(r["merchant"]),
                             "reviewed": bool(r["reviewed"]),
                             "description_key": description_key(r["description"])} for r in rows],
    }


class ReviewBody(BaseModel):
    ids: list[str] = []
    reviewed: bool = True
    all_unchecked: bool = False  # "Mark all as checked"


@router.post("/api/review")
def review_mark(body: ReviewBody, conn=Depends(get_conn)):
    """Mark transactions as checked, or back to unchecked."""
    with conn:
        if body.all_unchecked:
            mark_reviewed(conn, [r[0] for r in conn.execute(f"SELECT id FROM ({TX_SELECT}) WHERE NOT reviewed")])
        else:
            mark_reviewed(conn, body.ids, body.reviewed)
    return {"ok": True}


@router.delete("/api/transaction-category")
def reset_transaction_category(id: str, conn=Depends(get_conn)):
    """Send one transaction back to its merchant's default category."""
    with conn:
        conn.execute("DELETE FROM transaction_categories WHERE tx_id = ?", (id,))
    return {"ok": True}


# ---------- splits ----------
# One transaction divided into parts with their own categories, like a Venmo
# cash-out that paid back rent and a dinner, with some of it pay.

class SplitPart(BaseModel):
    amount: float  # dollars, positive; it takes the transaction's sign
    category: str


class SplitBody(BaseModel):
    id: str
    parts: list[SplitPart]


@router.put("/api/transaction-split")
def split_transaction(body: SplitBody, conn=Depends(get_conn)):
    """Divide a transaction into parts. They must add up to its amount."""
    tx = conn.execute("SELECT amount FROM transactions WHERE id = ?", (body.id,)).fetchone()
    if not tx:
        fail(Exception("That transaction no longer exists."))
    names = db.category_names(conn)
    parts = [p for p in body.parts if round(p.amount, 2) != 0]
    if len(parts) < 2:
        fail(Exception("Split it into at least two parts."))
    if any(p.amount < 0 for p in parts):
        fail(Exception("Enter each part as a positive amount."))
    if bad := next((p.category for p in parts if p.category not in names), None):
        fail(Exception(f"Unknown category: {bad}"))
    whole = round(abs(tx["amount"]) * 100)
    total = sum(round(p.amount * 100) for p in parts)
    if total != whole:
        left = (whole - total) / 100
        fail(Exception(f"The parts add up to ${total / 100:,.2f}, not ${whole / 100:,.2f}. "
                       f"{'Add' if left > 0 else 'Take off'} ${abs(left):,.2f}."))
    sign = -1 if tx["amount"] < 0 else 1
    with conn:
        conn.execute("DELETE FROM transaction_splits WHERE tx_id = ?", (body.id,))
        conn.execute("DELETE FROM transaction_categories WHERE tx_id = ?", (body.id,))
        conn.executemany("INSERT INTO transaction_splits (tx_id, part, amount, category) VALUES (?, ?, ?, ?)",
                         [(body.id, i, sign * round(p.amount, 2), p.category) for i, p in enumerate(parts, 1)])
        mark_reviewed(conn, [body.id])
    return {"ok": True}


@router.delete("/api/transaction-split")
def unsplit_transaction(id: str, conn=Depends(get_conn)):
    """Put a split transaction back together, in its usual category."""
    with conn:
        conn.execute("DELETE FROM transaction_splits WHERE tx_id = ?", (id.split("#", 1)[0],))
    return {"ok": True}


@router.get("/api/transaction-split")
def get_split(id: str, conn=Depends(get_conn)):
    """A transaction and its parts, for the split form."""
    tx_id = id.split("#", 1)[0]
    rows = conn.execute(f"SELECT * FROM ({TX_SELECT}) WHERE tx_id = ? ORDER BY split_part", (tx_id,)).fetchall()
    if not rows:
        fail(Exception("That transaction no longer exists."))
    t = rows[0]
    name = merchant_namer(conn)
    return {"id": tx_id, "amount": t["whole_amount"], "description": t["description"], "name": name(t["merchant"]),
            "date": date.fromtimestamp(t["posted"]).isoformat(), "category": t["category"],
            "parts": [{"amount": abs(r["amount"]), "category": r["category"]} for r in rows if r["split_part"]]}


# ---------- reimbursements ----------

REIMBURSEMENT_HINT_DAYS = 14


@router.get("/api/reimbursements")
def reimbursements(conn=Depends(get_conn)):
    """Payment-app money in (Venmo, Zelle, Cash App) that you haven't sorted yet,
    newest first. It counts as income until you say it paid something back. Each
    comes with the biggest purchases from the two weeks before it, to help
    remember what it paid back."""
    rows = [r for r in conn.execute(f"""SELECT * FROM ({TX_SELECT})
        WHERE category = 'Income' AND NOT edited AND amount > 0 ORDER BY posted DESC""").fetchall()
            if is_payment_app(r["description"])]
    name = merchant_namer(conn)
    window = REIMBURSEMENT_HINT_DAYS * 86400
    items = []
    for r in rows:
        hints = conn.execute(f"""
            SELECT merchant, amount, category, posted FROM ({TX_SELECT})
            WHERE amount < 0 AND {SPENDING_FILTER} AND posted BETWEEN ? AND ?
            ORDER BY amount LIMIT 4""", (r["posted"] - window, r["posted"])).fetchall()
        items.append(dict(r) | {
            "date": date.fromtimestamp(r["posted"]).isoformat(), "name": name(r["merchant"]),
            "hints": [{"name": name(h["merchant"]), "amount": h["amount"], "category": h["category"],
                       "date": date.fromtimestamp(h["posted"]).isoformat()} for h in hints]})
    return {"items": items, "total": round(sum(r["amount"] for r in rows), 2)}


class DescriptionRuleBody(BaseModel):
    merchant: str
    pattern: str
    category: str


@router.put("/api/description-rules")
def set_description_rule(body: DescriptionRuleBody, conn=Depends(get_conn)):
    """Categorize a merchant's transactions whose description contains `pattern`."""
    pattern = description_key(body.pattern)
    if not pattern:
        fail(Exception("Type some words from the description (numbers are ignored)."))
    if body.category not in db.category_names(conn):
        fail(Exception(f"Unknown category: {body.category}"))
    with conn:
        conn.execute(
            "INSERT INTO description_rules (merchant, pattern, category) VALUES (?, ?, ?) "
            "ON CONFLICT(merchant, pattern) DO UPDATE SET category = excluded.category",
            (body.merchant, pattern, body.category))
    return {"ok": True, "pattern": pattern}


@router.delete("/api/description-rules")
def delete_description_rule(merchant: str, pattern: str, conn=Depends(get_conn)):
    with conn:
        conn.execute("DELETE FROM description_rules WHERE merchant = ? AND pattern = ?", (merchant, pattern))
    return {"ok": True}


class TransactionRuleBody(BaseModel):
    id: str
    pattern: str | None = None  # None: the whole merchant


@router.post("/api/transaction-rule")
def make_transaction_rule(body: TransactionRuleBody, conn=Depends(get_conn)):
    """Make a rule from a purchase's category. The purchase then follows the rule,
    unless the rule doesn't reach it (a stronger description rule, or a pattern
    that isn't in its description): then it keeps the category you gave it.
    Either way it's checked, so it leaves the Review page."""
    tx_sql = f"SELECT merchant, category, default_category FROM ({TX_SELECT}) WHERE id = ?"
    tx = conn.execute(tx_sql, (body.id,)).fetchone()
    if not tx:
        fail(Exception("That transaction no longer exists."))
    if body.pattern is None:
        set_rule(RuleBody(merchant=tx["merchant"], category=tx["category"]), conn)
    else:
        set_description_rule(DescriptionRuleBody(merchant=tx["merchant"], pattern=body.pattern,
                                                 category=tx["category"]), conn)
    if conn.execute(tx_sql, (body.id,)).fetchone()["default_category"] == tx["category"]:
        reset_transaction_category(body.id, conn)
    with conn:
        mark_reviewed(conn, [body.id])  # making a rule from it is checking it
    return {"ok": True}


@router.get("/api/merchant-descriptions")
def merchant_descriptions(merchant: str, conn=Depends(get_conn)):
    """A merchant's different descriptions (ignoring digits), and its description rules."""
    groups: dict[str, dict] = {}
    for t in conn.execute(f"SELECT * FROM ({TX_SELECT}) WHERE merchant = ? ORDER BY posted DESC", (merchant,)):
        key = description_key(t["description"])
        g = groups.setdefault(key, {
            "key": key, "example": t["description"], "count": 0, "total": 0.0,
            "last_date": date.fromtimestamp(t["posted"]).isoformat(),
            "category": t["default_category"], "rule": t["description_rule"],
        })
        g["count"] += 1
        g["total"] = round(g["total"] + t["amount"], 2)
    rules = [dict(r) for r in conn.execute(
        "SELECT pattern, category FROM description_rules WHERE merchant = ? ORDER BY pattern", (merchant,))]
    return {"descriptions": sorted(groups.values(), key=lambda g: -g["count"]), "rules": rules}
