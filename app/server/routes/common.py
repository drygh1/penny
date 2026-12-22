"""What the route modules share: the database connection, errors, and the transaction query."""
import os
import sys
from pathlib import Path

from fastapi import HTTPException, Request

from ...storage import db

# Inside the Mac app (PyInstaller), bundled files sit under sys._MEIPASS.
STATIC = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[3])) / "static"
DESKTOP = os.environ.get("PENNY_DESKTOP") == "1"  # running as the Mac app (app/mac/desktop.py)
NO_CACHE = {"Cache-Control": "no-cache"}  # browsers must check for a newer version each time
LOCAL_CLIENTS = {"127.0.0.1", "::1"}


def is_local(request: Request) -> bool:
    return (request.client.host if request.client else "") in LOCAL_CLIENTS


def get_conn():
    conn = db.connect()
    try:
        yield conn
    finally:
        conn.close()


def fail(e: Exception):
    raise HTTPException(status_code=400, detail=str(e))


