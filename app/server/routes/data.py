"""Your data: where it's stored, backups, deleting it."""
import os
import subprocess
from pathlib import Path

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from ...storage import backup, db
from .common import backup_if_real, fail, get_conn, has_real_data

router = APIRouter()


# ---------- your data & backups ----------

@router.get("/api/data")
def data_summary(conn=Depends(get_conn)):
    tx = conn.execute("""SELECT COUNT(*) AS n, date(MIN(posted), 'unixepoch', 'localtime') AS first,
                                date(MAX(posted), 'unixepoch', 'localtime') AS last FROM transactions""").fetchone()
    originals = dict(conn.execute("SELECT kind, COUNT(*) FROM raw_archive GROUP BY kind").fetchall())
    backups = backup.list_backups()
    return {
        "places": data_places(),
        "transactions": tx["n"], "first_date": tx["first"], "last_date": tx["last"],
        "accounts": conn.execute("SELECT COUNT(*) FROM accounts").fetchone()[0],
        "originals": originals,
        "backup_dir": str(backup.BACKUP_DIR).replace(str(Path.home()), "~"),
        "backups": backups[:15],
        "backup_count": len(backups),
        "real_data": has_real_data(conn),
    }


@router.post("/api/backups")
def make_backup(conn=Depends(get_conn)):
    path = backup.create(conn, "manual")
    return {"ok": True, "name": path.name}


class RestoreBody(BaseModel):
    name: str


@router.post("/api/backups/restore")
def restore_backup(body: RestoreBody, conn=Depends(get_conn)):
    try:
        backup.restore(conn, body.name)
    except ValueError as e:
        fail(e)
    return {"ok": True}


def data_places() -> list[dict]:
    """Every place Penny keeps something on this Mac, for Settings → Your data."""
    home = Path.home()
    places = [("database", db.DB_PATH), ("log", db.DATA_DIR / "penny.log"), ("backups", backup.BACKUP_DIR)]
    if os.environ.get("PENNY_DESKTOP"):  # the app's window keeps its own browser storage
        places.append(("window", home / "Library" / "Application Support" / "Penny" / "webview"))
    short = lambda p: f"~/{p.relative_to(home)}" if p.is_relative_to(home) else str(p)
    return [{"kind": kind, "path": short(path)} for kind, path in places if kind != "log" or path.exists()]


@router.post("/api/data/reveal")
def reveal_data():
    """Show the database in Finder."""
    subprocess.run(["open", "-R", str(db.DB_PATH)], check=False)
    return {"ok": True}


@router.post("/api/backups/reveal")
def reveal_backups():
    """Open the backups folder in Finder."""
    backup.BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    subprocess.run(["open", str(backup.BACKUP_DIR)], check=False)
    return {"ok": True}


@router.post("/api/delete-all-data")
def delete_all_data(conn=Depends(get_conn)):
    """Delete accounts, transactions, originals and the SimpleFIN connection.

    A safety backup is taken first. Categories, rules and pictures are kept.
    """
    backup_if_real(conn, "before-delete")
    with conn:
        db.clear_financial_data(conn)
        conn.execute("DELETE FROM raw_archive")
        db.set_setting(conn, "simplefin_access_url", None)
    return {"ok": True, "backup_dir": str(backup.BACKUP_DIR)}
