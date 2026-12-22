"""Merchants: names, combining, rules, logos."""
import base64
import binascii
import time
from datetime import date

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

from ...money.categorize import NON_SPENDING, description_key, display_name
from .common import SPENDING_FILTER, TX_SELECT, fail, get_conn, merchant_namer

router = APIRouter()


# ---------- merchants ----------

@router.get("/api/merchants")
def merchants(conn=Depends(get_conn)):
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


class MerchantNameBody(BaseModel):
    merchant: str
    name: str  # blank goes back to the name from the bank's wording


@router.put("/api/merchants/name")
def rename_merchant(body: MerchantNameBody, conn=Depends(get_conn)):
    """Give a merchant your own name, shown everywhere it appears. Syncs keep it."""
    name = " ".join(body.name.split())
    if len(name) > 60:
        fail(Exception("Keep merchant names to 60 characters or fewer."))
    with conn:
        if not name or name == display_name(body.merchant):
            conn.execute("DELETE FROM merchant_names WHERE merchant = ?", (body.merchant,))
        else:
            conn.execute("INSERT INTO merchant_names (merchant, name) VALUES (?, ?) "
                         "ON CONFLICT(merchant) DO UPDATE SET name = excluded.name", (body.merchant, name))
    return {"ok": True}


class CombineBody(BaseModel):
    merchant: str  # the one that stays
    others: list[str]


@router.post("/api/merchants/combine")
def combine_merchants(body: CombineBody, conn=Depends(get_conn)):
    """Count other merchants' transactions as `merchant` from now on.

    Rules, pictures and names the others had move over when `merchant` has none of
    its own. Merchants already combined into one of the others come along.
    """
    keep = conn.execute("SELECT merchant FROM merchant_aliases WHERE alias = ?", (body.merchant,)).fetchone()
    target = keep["merchant"] if keep else body.merchant
    others = {o for o in body.others if o != target}
    if not others:
        fail(Exception("Choose at least one other merchant to combine."))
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


@router.delete("/api/merchants/combine")
def split_merchant(alias: str, conn=Depends(get_conn)):
    """Undo combining: `alias` is its own merchant again (with no rules of its own)."""
    with conn:
        conn.execute("DELETE FROM merchant_aliases WHERE alias = ?", (alias,))
    return {"ok": True}


# ---------- rules ----------

# Kinds of money that aren't purchases. A merchant with two of these among its
# own transactions is probably two merchants sharing one name.
_NOT_PURCHASES = NON_SPENDING


@router.get("/api/rules")
def rules(conn=Depends(get_conn)):
    """Every rule you've made, in one place, with what each one reaches."""
    name = merchant_namer(conn)
    # What each merchant's transactions look like, to show what a rule reaches.
    reach: dict[str, dict] = {}
    for t in conn.execute(f"SELECT * FROM ({TX_SELECT}) ORDER BY posted DESC"):
        m = reach.setdefault(t["merchant"], {"count": 0, "categories": {}, "auto": {}, "examples": {}})
        m["count"] += 1
        m["categories"][t["category"]] = m["categories"].get(t["category"], 0) + 1
        key = description_key(t["description"])
        m["examples"].setdefault(key, t["description"])
    for r in conn.execute("SELECT COALESCE(ma.merchant, t.merchant) AS merchant, t.category, COUNT(*) AS n "
                          "FROM transactions t LEFT JOIN merchant_aliases ma ON ma.alias = t.merchant GROUP BY 1, 2"):
        if r["merchant"] in reach:
            reach[r["merchant"]]["auto"][r["category"]] = r["n"]

    def about(merchant):
        m = reach.get(merchant, {"count": 0, "categories": {}, "auto": {}, "examples": {}})
        auto = m["auto"]
        # Purchases and pay from one merchant is normal (an employer that also bills
        # you). Two kinds of money that aren't purchases, like Transfers and
        # Reimbursements, usually means two merchants got grouped as one.
        mixed = len([c for c in auto if c in _NOT_PURCHASES]) > 1
        return {
            "merchant": merchant, "name": name(merchant), "bank_name": display_name(merchant),
            "count": m["count"],
            "categories": sorted(({"category": c, "count": n} for c, n in m["categories"].items()),
                                 key=lambda c: -c["count"]),
            "auto_categories": sorted(({"category": c, "count": n} for c, n in auto.items()), key=lambda c: -c["count"]),
            "descriptions": len(m["examples"]),
            "examples": list(m["examples"].values())[:3],
            "mixed": mixed,
        }

    def recurring_label(key):
        # Keys are a merchant, or "merchant|amount" when one merchant bills for several things.
        merchant, _, amount = key.partition("|")
        try:
            amount = f"${float(amount):,.2f}" if amount else ""
        except ValueError:
            pass
        return name(merchant) + (f" ({amount})" if amount else "")

    def pattern_count(merchant, pattern):
        return conn.execute(f"SELECT COUNT(*) FROM ({TX_SELECT}) WHERE merchant = ? AND description_rule = ?",
                            (merchant, pattern)).fetchone()[0]

    one_offs = conn.execute(f"""
        SELECT id, posted, amount, description, merchant, category, default_category, account_name
        FROM ({TX_SELECT}) WHERE edited AND split_part IS NULL ORDER BY posted DESC""").fetchall()
    splits = {}
    for r in conn.execute(f"SELECT * FROM ({TX_SELECT}) WHERE split_part IS NOT NULL ORDER BY posted DESC, split_part"):
        sp = splits.setdefault(r["tx_id"], {"id": r["tx_id"], "date": date.fromtimestamp(r["posted"]).isoformat(),
                                            "name": name(r["merchant"]), "amount": r["whole_amount"],
                                            "description": r["description"], "account_name": r["account_name"],
                                            "parts": []})
        sp["parts"].append({"amount": r["amount"], "category": r["category"]})
    manual = conn.execute("SELECT id, name FROM manual_recurring ORDER BY name").fetchall()
    return {
        "names": [about(r["merchant"]) | {"rule_name": r["name"]}
                  for r in conn.execute("SELECT merchant, name FROM merchant_names ORDER BY name COLLATE NOCASE")],
        "merchant_categories": sorted((about(r["merchant"]) | {"rule_category": r["category"]}
                                       for r in conn.execute("SELECT merchant, category FROM merchant_rules")),
                                      key=lambda r: r["name"].lower()),
        "description_categories": [
            {"merchant": r["merchant"], "name": name(r["merchant"]), "pattern": r["pattern"],
             "rule_category": r["category"], "count": pattern_count(r["merchant"], r["pattern"])}
            for r in conn.execute("SELECT merchant, pattern, category FROM description_rules ORDER BY merchant, pattern")],
        "combined": [about(r["merchant"]) | {"alias": r["alias"], "alias_name": display_name(r["alias"]),
                                          "into": r["merchant"], "into_name": name(r["merchant"]),
                                          "count": conn.execute("SELECT COUNT(*) FROM transactions WHERE merchant = ?",
                                                                (r["alias"],)).fetchone()[0]}
                     for r in conn.execute("SELECT alias, merchant FROM merchant_aliases ORDER BY merchant, alias")],
        "transaction_categories": [dict(r) | {"date": date.fromtimestamp(r["posted"]).isoformat(), "name": name(r["merchant"])}
                                   for r in one_offs],
        "splits": list(splits.values()),
        "subscriptions": {
            "hidden": [dict(r) | {"label": recurring_label(r["key"])} for r in conn.execute(
                "SELECT merchant AS key, status FROM subscription_overrides ORDER BY merchant")],
            "names": [dict(r) | {"label": recurring_label(r["key"])} for r in conn.execute(
                "SELECT key, name FROM recurring_names ORDER BY name COLLATE NOCASE")],
            "kinds": [dict(r) | {"label": recurring_label(r["key"])} for r in conn.execute(
                "SELECT key, kind FROM recurring_kinds ORDER BY key")],
            "added": [dict(r) for r in manual],
        },
        "category_renames": [dict(r) for r in conn.execute(
            "SELECT old_name, new_name FROM category_aliases ORDER BY old_name")],
    }


@router.get("/api/merchant-logos")
def merchant_logos(conn=Depends(get_conn)):
    """Map of merchant -> logo version, so the UI knows which merchants have a picture."""
    return {r["merchant"]: r["version"] for r in conn.execute("SELECT merchant, version FROM merchant_logos")}


@router.get("/api/merchant-logo")
def get_merchant_logo(merchant: str, conn=Depends(get_conn)):
    row = conn.execute("SELECT mime, image FROM merchant_logos WHERE merchant = ?", (merchant,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="No picture for this merchant.")
    # The URL includes ?v=<version>, so the browser can cache it indefinitely.
    return Response(row["image"], media_type=row["mime"], headers={
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
    })


LOGO_TYPES = {"image/png", "image/jpeg", "image/webp"}
MAX_LOGO_BYTES = 512 * 1024


class LogoBody(BaseModel):
    merchant: str
    image: str  # data URL, e.g. "data:image/png;base64,..."


@router.put("/api/merchant-logo")
def set_merchant_logo(body: LogoBody, conn=Depends(get_conn)):
    header, _, payload = body.image.partition(",")
    mime = header.removeprefix("data:").removesuffix(";base64")
    if mime not in LOGO_TYPES or not header.endswith(";base64"):
        fail(Exception("Pictures must be PNG, JPEG or WebP."))
    try:
        image = base64.b64decode(payload, validate=True)
    except binascii.Error:
        fail(Exception("That picture couldn't be read."))
    if len(image) > MAX_LOGO_BYTES:
        fail(Exception("That picture is too large."))
    with conn:
        conn.execute(
            "INSERT INTO merchant_logos (merchant, mime, image, version) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(merchant) DO UPDATE SET mime = excluded.mime, image = excluded.image, version = excluded.version",
            (body.merchant, mime, image, int(time.time() * 1000)))
    return {"ok": True}


@router.delete("/api/merchant-logo")
def delete_merchant_logo(merchant: str, conn=Depends(get_conn)):
    with conn:
        conn.execute("DELETE FROM merchant_logos WHERE merchant = ?", (merchant,))
    return {"ok": True}
