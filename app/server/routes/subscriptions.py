"""Subscriptions and bills."""
from datetime import date
from typing import Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from ...money import subscriptions
from ...storage import db
from .categories import bill_categories
from .common import TX_SELECT, fail, get_conn, merchant_namer

router = APIRouter()


# ---------- subscriptions ----------

@router.get("/api/subscriptions")
def get_subscriptions(conn=Depends(get_conn)):
    txs = conn.execute(f"SELECT merchant, posted, amount, category, description_rule FROM ({TX_SELECT})").fetchall()
    overrides = {r["merchant"]: r["status"] for r in conn.execute("SELECT * FROM subscription_overrides")}
    name = merchant_namer(conn)
    kinds = {r["key"]: r["kind"] for r in conn.execute("SELECT * FROM recurring_kinds")}
    found = subscriptions.detect(
        [dict(t) for t in txs], date.today(),
        names={m: name(m) for m in {t["merchant"] for t in txs}},
        overrides=overrides, kinds=kinds, bill_categories=bill_categories(conn))
    # A subscription's own name wins over its merchant's; `merchant_name` stays for showing both.
    custom = dict(conn.execute("SELECT key, name FROM recurring_names").fetchall())
    merchant_names = {s.key: s.name for s in found}
    for s in found:
        s.name = custom.get(s.key, s.name)
    # Ones you deleted stay off the page, even when new charges come in.
    found = [s for s in found if overrides.get(s.key) != "deleted"]
    found += [subscriptions.manual(dict(r), date.today()) for r in conn.execute("SELECT * FROM manual_recurring")]
    found.sort(key=lambda r: (not r.active, -r.monthly_cost))
    active = [s for s in found if s.active and not s.ignored]
    total = lambda items, field: round(sum(getattr(s, field) for s in items), 2)
    subs = [s for s in active if s.kind == "subscription"]
    bills = [s for s in active if s.kind == "bill"]
    return {
        "monthly_total": total(active, "monthly_cost"),
        "yearly_total": total(active, "yearly_cost"),
        "subscriptions_monthly": total(subs, "monthly_cost"),
        "bills_monthly": total(bills, "monthly_cost"),
        "items": [s.to_dict() | {"merchant_name": merchant_names.get(s.key)} for s in found],
    }


class ManualRecurringBody(BaseModel):
    name: str
    amount: float
    cadence: str
    next_date: date
    category: str
    kind: Literal["bill", "subscription"]


def _manual_values(body: ManualRecurringBody, conn) -> tuple:
    name = " ".join(body.name.split())
    if not 1 <= len(name) <= 60:
        fail(Exception("Give it a name of 1 to 60 characters."))
    if not 0 < body.amount < 1_000_000:
        fail(Exception("Enter the price of each charge, like 9.99."))
    if body.cadence not in subscriptions.CADENCE_NAMES:
        fail(Exception(f"Unknown schedule: {body.cadence}"))
    if body.category not in db.category_names(conn):
        fail(Exception(f"Unknown category: {body.category}"))
    if body.next_date.year < 1990:
        fail(Exception("Check the date of the next charge."))
    return name, round(body.amount, 2), body.cadence, body.next_date.isoformat(), body.category, body.kind


@router.post("/api/subscriptions/manual")
def add_manual_recurring(body: ManualRecurringBody, conn=Depends(get_conn)):
    """Add a subscription or bill yourself, for one Penny can't find on its own."""
    values = _manual_values(body, conn)
    with conn:
        cur = conn.execute("INSERT INTO manual_recurring (name, amount, cadence, start_date, category, kind) "
                           "VALUES (?, ?, ?, ?, ?, ?)", values)
    return {"ok": True, "id": cur.lastrowid}


@router.put("/api/subscriptions/manual/{id}")
def edit_manual_recurring(id: int, body: ManualRecurringBody, conn=Depends(get_conn)):
    values = _manual_values(body, conn)
    with conn:
        cur = conn.execute("UPDATE manual_recurring SET name = ?, amount = ?, cadence = ?, start_date = ?, "
                           "category = ?, kind = ? WHERE id = ?", (*values, id))
    if not cur.rowcount:
        fail(Exception("That one was already deleted."))
    return {"ok": True}


@router.delete("/api/subscriptions/manual/{id}")
def delete_manual_recurring(id: int, conn=Depends(get_conn)):
    with conn:
        conn.execute("DELETE FROM manual_recurring WHERE id = ?", (id,))
    return {"ok": True}


class RecurringNameBody(BaseModel):
    key: str
    name: str  # blank goes back to the merchant's name


@router.put("/api/subscriptions/name")
def rename_recurring(body: RecurringNameBody, conn=Depends(get_conn)):
    """Name one subscription or bill Penny found, without renaming its merchant
    (Apple can bill for several things)."""
    if body.key.startswith("manual:"):
        fail(Exception("Use Edit to rename one you added yourself."))
    name = " ".join(body.name.split())
    if len(name) > 60:
        fail(Exception("Keep names to 60 characters or fewer."))
    with conn:
        if name:
            conn.execute("INSERT INTO recurring_names (key, name) VALUES (?, ?) "
                         "ON CONFLICT(key) DO UPDATE SET name = excluded.name", (body.key, name))
        else:
            conn.execute("DELETE FROM recurring_names WHERE key = ?", (body.key,))
    return {"ok": True}


class KindBody(BaseModel):
    key: str
    kind: Literal["bill", "subscription"]


@router.put("/api/subscriptions/kind")
def set_subscription_kind(body: KindBody, conn=Depends(get_conn)):
    with conn:
        conn.execute(
            "INSERT INTO recurring_kinds (key, kind) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET kind = excluded.kind",
            (body.key, body.kind))
    return {"ok": True}


class OverrideBody(BaseModel):
    merchant: str  # the subscription's key
    # "ignored" hides it (it stays in the Hidden list), "deleted" leaves it off
    # the page entirely, and null puts it back.
    status: Literal["ignored", "deleted"] | None


@router.post("/api/subscriptions/override")
def subscription_override(body: OverrideBody, conn=Depends(get_conn)):
    with conn:
        if body.status is None:
            conn.execute("DELETE FROM subscription_overrides WHERE merchant = ?", (body.merchant,))
        else:
            conn.execute(
                "INSERT INTO subscription_overrides (merchant, status) VALUES (?, ?) "
                "ON CONFLICT(merchant) DO UPDATE SET status = excluded.status",
                (body.merchant, body.status))
    return {"ok": True}


@router.post("/api/subscriptions/delete-hidden")
def delete_hidden_subscriptions(conn=Depends(get_conn)):
    """Delete everything in the Hidden list at once."""
    with conn:
        n = conn.execute("UPDATE subscription_overrides SET status = 'deleted' WHERE status = 'ignored'").rowcount
    return {"ok": True, "deleted": n}
