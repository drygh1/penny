"""The getting-started checklist and page tips."""

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from ...storage import db
from .common import fail, get_conn, has_real_data

router = APIRouter()


# ---------- getting started ----------
# A checklist on the dashboard and a tip on each page, for someone new to Penny.
# Steps tick themselves off from what you've done; visits count only once real
# data is in, so poking around the demo doesn't check anything off.

GUIDE_VIEWS = ("dashboard", "budget", "review", "subscriptions", "transactions", "merchants", "accounts")


@router.get("/api/guide")
def guide(conn=Depends(get_conn)):
    real = has_real_data(conn)
    seen = lambda view: bool(db.get_setting(conn, f"guide:seen:{view}"))
    any_rows = lambda table: conn.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone() is not None
    edited = real and any(any_rows(t) for t in ("merchant_rules", "description_rules",
                                               "transaction_categories", "merchant_aliases", "merchant_names"))
    imported = conn.execute("SELECT 1 FROM raw_archive WHERE kind IN ('csv', 'pdf') LIMIT 1").fetchone()
    steps = [
        {"id": "demo", "optional": True, "done": bool(db.get_setting(conn, "guide:demo")) or real},
        {"id": "connect", "optional": False, "done": real},
        {"id": "import", "optional": True, "done": imported is not None},
        {"id": "categories", "optional": False, "done": edited or seen("merchants")},
        {"id": "subscriptions", "optional": False, "done": seen("subscriptions")},
        {"id": "review", "optional": False,
         "done": real and (seen("review") or any_rows("reviewed"))},
        {"id": "phone", "optional": True,
         "done": any_rows("remote_sessions") or db.get_setting(conn, "remote_enabled") == "1"},
    ]
    return {
        "steps": steps,
        "dismissed": bool(db.get_setting(conn, "guide:dismissed")),
        "tips_dismissed": [v for v in GUIDE_VIEWS if db.get_setting(conn, f"guide:tip:{v}")],
    }


class GuideBody(BaseModel):
    view: str | None = None


@router.post("/api/guide/seen")
def guide_seen(body: GuideBody, conn=Depends(get_conn)):
    """Note a page visit, for the checklist. Ignored until real data is in."""
    if body.view in GUIDE_VIEWS and has_real_data(conn):
        with conn:
            db.set_setting(conn, f"guide:seen:{body.view}", 1)
    return {"ok": True}


@router.post("/api/guide/dismiss")
def guide_dismiss(body: GuideBody, conn=Depends(get_conn)):
    """Hide the checklist (no view) or one page's tip, for good."""
    if body.view is not None and body.view not in GUIDE_VIEWS:
        fail(Exception(f"Unknown page: {body.view}"))
    with conn:
        db.set_setting(conn, f"guide:tip:{body.view}" if body.view else "guide:dismissed", 1)
    return {"ok": True}
