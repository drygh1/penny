"""Your bank connection: status, connecting SimpleFIN, syncing, demo data."""
import json
from datetime import datetime

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel

from ...money.ledger import TX_SELECT
from ...sources import simplefin
from ...sources.accounts import behind_accounts, dropped_accounts
from ...sources.sync import sync
from ...storage import db, demo
from ...storage.backup import backup_if_real, has_real_data
from .common import DESKTOP, fail, get_conn, is_local

router = APIRouter()


class ConnectBody(BaseModel):
    setup_token: str


@router.get("/api/status")
def status(request: Request, conn=Depends(get_conn)):
    last = db.get_setting(conn, "last_sync")
    return {
        "mode": db.get_setting(conn, "mode"),  # None, "demo", or "simplefin"
        "connected": db.get_setting(conn, "simplefin_access_url") is not None,
        "last_sync": datetime.fromtimestamp(int(last)).isoformat() if last else None,
        "desktop": DESKTOP,  # the Mac app stops when you quit it, so it has no Stop button
        "remote": not is_local(request),  # on a phone over Meshnet: Mac-only controls are hidden
        "to_review": conn.execute(f"SELECT COUNT(*) FROM ({TX_SELECT}) WHERE NOT reviewed").fetchone()[0],
        # What went wrong in the last sync, kept until a sync goes cleanly.
        "sync_errors": json.loads(db.get_setting(conn, "sync_errors") or "[]"),
        "behind": behind_accounts(conn) if db.get_setting(conn, "simplefin_access_url") else [],
        # Accounts SimpleFIN stopped sending, usually replaced when the bank was reconnected.
        "dropped": dropped_accounts(conn),
    }


@router.post("/api/simplefin/connect")
def connect_simplefin(body: ConnectBody, conn=Depends(get_conn)):
    try:
        access_url = simplefin.claim_setup_token(body.setup_token)
    except Exception as e:
        fail(e)
    with conn:
        if db.get_setting(conn, "mode") == "demo":
            db.clear_financial_data(conn)
        db.set_setting(conn, "simplefin_access_url", access_url)
    return run_sync(conn)


@router.post("/api/sync")
def run_sync(conn=Depends(get_conn)):
    try:
        result = sync(conn)
    except Exception as e:
        fail(e)
    backup_if_real(conn)
    return result


@router.post("/api/demo")
def load_demo(conn=Depends(get_conn)):
    if db.get_setting(conn, "simplefin_access_url"):
        fail(Exception("Disconnect SimpleFIN before loading demo data."))
    if has_real_data(conn):
        fail(Exception("Loading demo data would replace your real transactions. Delete your data first."))
    demo.load(conn)
    with conn:
        db.set_setting(conn, "guide:demo", 1)
    return {"ok": True}


@router.post("/api/disconnect")
def disconnect(conn=Depends(get_conn)):
    """Forget the SimpleFIN connection. Everything already downloaded is kept."""
    with conn:
        db.set_setting(conn, "simplefin_access_url", None)
        db.set_setting(conn, "sync_errors", None)
    return {"ok": True}
