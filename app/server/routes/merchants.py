"""Merchants: names, combining, rules, logos."""
import base64
import binascii
import time

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

from ...money import merchants, rules
from .common import fail, get_conn

router = APIRouter()


# ---------- merchants ----------

@router.get("/api/merchants")
def list_merchants(conn=Depends(get_conn)):
    return merchants.overview(conn)


class MerchantNameBody(BaseModel):
    merchant: str
    name: str  # blank goes back to the name from the bank's wording


@router.put("/api/merchants/name")
def rename_merchant(body: MerchantNameBody, conn=Depends(get_conn)):
    return merchants.rename(conn, body.merchant, body.name)


class CombineBody(BaseModel):
    merchant: str  # the one that stays
    others: list[str]


@router.post("/api/merchants/combine")
def combine_merchants(body: CombineBody, conn=Depends(get_conn)):
    return merchants.combine(conn, body.merchant, body.others)


@router.delete("/api/merchants/combine")
def split_merchant(alias: str, conn=Depends(get_conn)):
    """Undo combining: `alias` is its own merchant again (with no rules of its own)."""
    with conn:
        conn.execute("DELETE FROM merchant_aliases WHERE alias = ?", (alias,))
    return {"ok": True}


# ---------- rules ----------


@router.get("/api/rules")
def list_rules(conn=Depends(get_conn)):
    return rules.overview(conn)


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
