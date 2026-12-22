"""Importing CSV files and PDF statements."""
import base64
import binascii
import csv
import io
import time
import uuid
from datetime import date, datetime

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from ...money.categorize import categorize, description_key, normalize_merchant
from ...money.ledger import merchant_namer
from ...money.transfers import card_money_in, match_transfers
from ...sources import importer, pdf_statements
from ...sources.sync import purchase_date, upsert_account, upsert_transaction
from ...storage import db
from ...storage.backup import backup_if_real
from .common import fail, get_conn

router = APIRouter()


MAX_CSV_CHARS = 20_000_000


class ImportPreviewBody(BaseModel):
    csv: str
    mapping: dict | None = None
    file_name: str | None = None


def _parse_csv(body) -> tuple[list[str], list[list[str]], dict]:
    if len(body.csv) > MAX_CSV_CHARS:
        fail(Exception("That file is too large."))
    try:
        headers, rows = importer.parse_table(body.csv)
    except ValueError as e:
        fail(e)
    if not rows:
        fail(Exception("That file has no transactions in it."))
    return headers, rows, body.mapping or importer.guess_mapping(headers, rows)


@router.post("/api/import/preview")
def import_preview(body: ImportPreviewBody, conn=Depends(get_conn)):
    """Guess (or apply) a column mapping and show how the first rows will import."""
    headers, rows, mapping = _parse_csv(body)
    result = {"headers": headers, "mapping": mapping, "rows": len(rows), "sample_rows": rows[:3]}
    try:
        txs, errors, _ = importer.interpret(headers, rows, mapping)
    except ValueError as e:
        return result | {"problem": str(e), "preview": [], "errors": [], "error_count": 0}

    rules = dict(conn.execute("SELECT merchant, category FROM merchant_rules").fetchall())
    aliases = dict(conn.execute("SELECT alias, merchant FROM merchant_aliases").fetchall())
    name = merchant_namer(conn)
    description_rules = conn.execute(
        "SELECT merchant, pattern, category FROM description_rules ORDER BY length(pattern) DESC").fetchall()
    preview = []
    for t in txs[:8]:
        merchant = normalize_merchant(t["description"])
        merchant = aliases.get(merchant, merchant)
        key = description_key(t["description"])
        category = (next((d["category"] for d in description_rules if d["merchant"] == merchant and d["pattern"] in key), None)
                    or rules.get(merchant) or db.resolve_category(conn, categorize(t["description"], t["amount"])))
        posted = int(datetime(t["date"].year, t["date"].month, t["date"].day, 12).timestamp())  # as importer saves it
        day = date.fromtimestamp(purchase_date(posted, t["description"]))
        preview.append({"date": day.isoformat(), "description": t["description"],
                        "amount": t["amount"], "category": category, "name": name(merchant)})
    dates = [t["date"] for t in txs]
    return result | {
        "problem": None,
        "preview": preview,
        "count": len(txs),
        "first_date": min(dates).isoformat() if dates else None,
        "last_date": max(dates).isoformat() if dates else None,
        "errors": errors[:5],
        "error_count": len(errors),
    }


class NewAccount(BaseModel):
    name: str
    org_name: str = ""
    balance: float = 0


class ImportBody(ImportPreviewBody):
    account_id: str | None = None
    new_account: NewAccount | None = None


@router.post("/api/import")
def import_csv(body: ImportBody, conn=Depends(get_conn)):
    headers, rows, mapping = _parse_csv(body)
    try:
        txs, errors, _ = importer.interpret(headers, rows, mapping)
    except ValueError as e:
        fail(e)

    with conn:
        if body.new_account:
            name = " ".join(body.new_account.name.split())
            if not name:
                fail(Exception("Give the new account a name."))
            account_id = f"manual-{uuid.uuid4().hex[:10]}"
            upsert_account(conn, {"id": account_id, "name": name, "org": {"name": body.new_account.org_name.strip()},
                                  "balance": str(body.new_account.balance), "balance-date": int(time.time())})
            conn.execute(
                "INSERT INTO balance_snapshots (account_id, day, balance) VALUES (?, ?, ?)",
                (account_id, date.today().isoformat(), body.new_account.balance))
        else:
            account_id = body.account_id
            if not conn.execute("SELECT 1 FROM accounts WHERE id = ?", (account_id or "",)).fetchone():
                fail(Exception("Choose an account to import into."))

        db.archive(conn, "csv", body.file_name or "imported.csv", body.csv.encode())
        before = conn.execute("SELECT COUNT(*) FROM transactions WHERE account_id = ? AND id LIKE ?",
                              (account_id, f"{account_id}:csv:%")).fetchone()[0]
        # Year-end summaries have no card payments, so they can't rebuild past balances.
        affects_balance = not mapping.get("no_balance")
        for tx in importer.to_simplefin_shape(txs, affects_balance):
            upsert_transaction(conn, account_id, tx)
        importer.drop_overlap(conn, account_id)
        card_money_in(conn)
        match_transfers(conn)
        after = conn.execute("SELECT COUNT(*) FROM transactions WHERE account_id = ? AND id LIKE ?",
                             (account_id, f"{account_id}:csv:%")).fetchone()[0]
        if db.get_setting(conn, "mode") is None:
            db.set_setting(conn, "mode", "manual")

    backup_if_real(conn)
    imported = after - before
    return {"imported": imported, "skipped": len(txs) - imported, "unreadable": len(errors), "account_id": account_id}


class PdfFile(BaseModel):
    name: str
    data: str  # base64


class PdfImportBody(BaseModel):
    files: list[PdfFile]


MAX_PDF_BYTES = 15 * 1024 * 1024


@router.post("/api/import/pdf")
def import_pdf(body: PdfImportBody, conn=Depends(get_conn)):
    """Read statement PDFs into the same CSV form the importer already handles.

    Each PDF is kept in the originals archive as soon as it's read; the
    transactions are only saved once the user confirms the preview.
    """
    statements, rows = [], []
    for f in body.files:
        entry = {"name": f.name}
        try:
            data = base64.b64decode(f.data, validate=True)
            if len(data) > MAX_PDF_BYTES:
                raise pdf_statements.StatementError("is too large.")
            parsed = pdf_statements.parse(data)
            with conn:
                db.archive(conn, "pdf", f.name, data)
        except (binascii.Error, pdf_statements.StatementError) as e:
            statements.append(entry | {"error": f"{f.name} {e}"})
            continue
        statements.append(entry | {
            "kind": parsed["kind"], "period": parsed["period"], "account": parsed["account"],
            "count": len(parsed["transactions"]), "check": parsed["check"],
            "affects_balance": parsed["affects_balance"],
        })
        rows += parsed["transactions"]

    ok = [s for s in statements if "error" not in s]
    if len({s["affects_balance"] for s in ok}) > 1:
        fail(Exception("Import year-end summaries separately from monthly statements."))
    rows.sort(key=lambda t: t["date"])
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(["Date", "Description", "Amount"])
    writer.writerows([t["date"].isoformat(), t["description"], f"{t['amount']:.2f}"] for t in rows)
    return {
        "csv": out.getvalue(),
        "mapping": {"date": 0, "description": 1, "amount": 2, "debit": None, "credit": None,
                    "flip": False, "no_balance": bool(ok) and not ok[0]["affects_balance"]},
        "statements": statements,
    }


@router.get("/api/import/summary")
def import_summary(conn=Depends(get_conn)):
    """Imported history per account, for the undo list."""
    rows = conn.execute("""
        SELECT a.id, COALESCE(a.nickname, a.name) AS name, a.org_name, COUNT(*) AS count,
               date(MIN(t.posted), 'unixepoch', 'localtime') AS first_date,
               date(MAX(t.posted), 'unixepoch', 'localtime') AS last_date
        FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE t.id LIKE a.id || ':csv:%'
        GROUP BY a.id ORDER BY 2""").fetchall()
    return [dict(r) | {"manual": r["id"].startswith("manual-")} for r in rows]


@router.delete("/api/import")
def undo_import(account_id: str, conn=Depends(get_conn)):
    """Remove all imported transactions for an account (and the account itself if it was created by an import)."""
    backup_if_real(conn, "before-undo-import")
    with conn:
        if account_id.startswith("manual-"):
            conn.execute("DELETE FROM accounts WHERE id = ?", (account_id,))
        else:
            conn.execute("DELETE FROM transactions WHERE account_id = ? AND id LIKE ?",
                         (account_id, f"{account_id}:csv:%"))
        if not conn.execute("SELECT 1 FROM accounts").fetchone():
            db.set_setting(conn, "mode", None)
    return {"ok": True}
