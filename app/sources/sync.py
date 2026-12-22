"""Pull accounts and transactions from SimpleFIN into the local database."""
import json
import re
import time
from datetime import date, datetime
from datetime import time as dtime

from ..money.categorize import categorize, normalize_merchant
from ..money.transfers import card_money_in, match_transfers
from ..storage import db
from . import importer, simplefin
from .marks import keeping_marks

DAY = 86400
WINDOW_DAYS = 45       # SimpleFIN Bridge recommends at most 45 days per request
FIRST_SYNC_DAYS = 365  # how far back to look the first time
OVERLAP_DAYS = 14      # re-fetch recent days so late-posting transactions are caught
CATCH_UP_DAYS = 90     # SimpleFIN keeps about this much history for a bank that fell behind
STALE_DAYS = 3         # a bank that hasn't updated in this long needs reconnecting


def upsert_account(conn, acct: dict):
    org = acct.get("org") or {}
    conn.execute(
        """INSERT INTO accounts (id, org_name, name, currency, balance, available_balance, balance_date)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             org_name = excluded.org_name, name = excluded.name, currency = excluded.currency,
             balance = excluded.balance, available_balance = excluded.available_balance,
             balance_date = excluded.balance_date""",
        (
            acct["id"],
            org.get("name") or org.get("domain"),
            acct.get("name") or "Account",
            acct.get("currency") or "USD",
            float(acct.get("balance") or 0),
            float(acct["available-balance"]) if acct.get("available-balance") else None,
            acct.get("balance-date"),
        ),
    )


PURCHASE_DATE_MAX_DAYS = 10
_DESCRIPTION_DATE = re.compile(r"date:?\s*(\d{1,2})/(\d{1,2})/(\d{2}(?:\d{2})?)\b", re.I)


def purchase_date(posted: int, description: str, transacted_at: int | None = None) -> int:
    """The day you made the purchase, which can be days before the bank posted it.

    SimpleFIN sends this as transacted_at. Bank CSVs only have the posted
    date, but some write the purchase date into the description
    ("...JUNEAU AKDate 10/24/26 PURCH..."). Only earlier dates within a few
    days count, so a stray date in a description can't move a transaction far.
    """
    candidates = [transacted_at] if transacted_at else []
    for m, d, y in _DESCRIPTION_DATE.findall(description):
        try:
            day = date(int(y) + 2000 if len(y) == 2 else int(y), int(m), int(d))
        except ValueError:
            continue
        candidates.append(int(datetime.combine(day, dtime(12, 0)).timestamp()))
    earlier = [c for c in candidates if 0 < posted - c <= PURCHASE_DATE_MAX_DAYS * DAY]
    return min(earlier, default=posted)


def upsert_transaction(conn, account_id: str, tx: dict):
    amount = float(tx["amount"])
    description = " ".join((tx.get("description") or tx.get("memo") or "").split()) or "Unknown"
    payee = tx.get("payee")
    transacted = int(tx.get("transacted_at") or 0)
    posted = int(tx.get("posted") or 0) or transacted or int(time.time())
    posted = purchase_date(posted, description, transacted)
    conn.execute(
        """INSERT INTO transactions (id, account_id, posted, amount, description, payee, merchant, category, pending,
                                     affects_balance)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             posted = excluded.posted, amount = excluded.amount, description = excluded.description,
             payee = excluded.payee, pending = excluded.pending""",
        (
            f"{account_id}:{tx['id']}",
            account_id,
            posted,
            amount,
            description,
            payee,
            normalize_merchant(description, payee),
            db.resolve_category(conn, categorize(description, amount)),
            1 if tx.get("pending") else 0,
            0 if tx.get("affects_balance") is False else 1,
        ),
    )


def snapshot_balances(conn, day: str | None = None):
    day = day or date.today().isoformat()
    conn.execute(
        """INSERT INTO balance_snapshots (account_id, day, balance)
           SELECT id, ?, balance FROM accounts
           -- Not an account SimpleFIN stopped sending: its balance is frozen, not real.
           WHERE last_seen IS NULL OR last_seen = (SELECT MAX(last_seen) FROM accounts)
           ON CONFLICT(account_id, day) DO UPDATE SET balance = excluded.balance""",
        (day,),
    )


def sync(conn) -> dict:
    access_url = db.get_setting(conn, "simplefin_access_url")
    if not access_url:
        raise simplefin.SimpleFINError("Not connected to SimpleFIN yet.")

    now = int(time.time())
    last = db.get_setting(conn, "last_sync")
    start = int(last) - OVERLAP_DAYS * DAY if last else now - FIRST_SYNC_DAYS * DAY
    # A bank that stopped updating missed transactions while the others kept
    # syncing. Reach back to where it left off so they come in once it's reconnected.
    behind = conn.execute(
        "SELECT MIN(synced_through) FROM accounts WHERE hidden = 0 AND last_seen = ?", (int(last or 0),)).fetchone()[0]
    if last and behind:
        start = min(start, max(behind - OVERLAP_DAYS * DAY, now - CATCH_UP_DAYS * DAY))

    # Download everything first, saving each response as soon as it arrives,
    # so what SimpleFIN sent is kept even if processing it fails.
    responses = []
    window_start = start
    while window_start < now:
        window_end = min(window_start + WINDOW_DAYS * DAY, now)
        data = simplefin.fetch_accounts(access_url, window_start, window_end)
        with conn:
            db.archive(conn, "simplefin", f"{date.fromtimestamp(window_start)} to {date.fromtimestamp(window_end)}",
                       json.dumps(data, sort_keys=True).encode())
        responses.append(data)
        window_start = window_end

    errors: list[str] = []
    named: set[str] = set()  # accounts and bank connections SimpleFIN says have a problem
    for data in responses:
        errors += data.get("errors") or []
        for e in data.get("errlist") or []:
            errors.append(e.get("msg", str(e)) if isinstance(e, dict) else str(e))
            if isinstance(e, dict):
                named |= {e[k] for k in ("account_id", "conn_id") if e.get(k)}
    errors = sorted(set(errors))
    latest = {acct["id"]: acct for data in responses for acct in data.get("accounts", [])}
    updated = {}  # account id -> when its bank last updated, for accounts with no problem
    for acct_id, acct in latest.items():
        if acct_id not in named and acct.get("conn_id") not in named:
            updated[acct_id] = int(acct.get("balance-date") or now)
    # The same, plus accounts whose bank is only named in an error's text.
    problems = [i for i, acct in latest.items() if i in named or acct.get("conn_id") in named
                or ((org := (acct.get("org") or {}).get("name")) and any(org.lower() in e.lower() for e in errors))]
    fresh = [a for a, when in updated.items() if when >= now - STALE_DAYS * DAY]

    tx_count = 0
    seen_accounts: set[str] = set()
    with conn:
        with keeping_marks(conn):
            # Pending transactions get new IDs once they post, so drop the old
            # pending rows and let this sync re-add whatever is still pending.
            # A bank that isn't updating keeps its pending rows until it is.
            conn.execute(f"DELETE FROM transactions WHERE pending = 1 AND account_id IN ({','.join('?' * len(fresh))})",
                         fresh)
            for data in responses:
                for acct in data.get("accounts", []):
                    upsert_account(conn, acct)
                    seen_accounts.add(acct["id"])
                    for tx in acct.get("transactions", []):
                        upsert_transaction(conn, acct["id"], tx)
                        tx_count += 1
            for acct_id in latest:
                conn.execute("UPDATE accounts SET last_seen = ? WHERE id = ?", (now, acct_id))
            for acct_id, when in updated.items():
                conn.execute("UPDATE accounts SET synced_through = MAX(COALESCE(synced_through, 0), ?) WHERE id = ?",
                             (when, acct_id))
            # Imported CSV history may overlap what SimpleFIN just returned.
            for account_id in seen_accounts:
                importer.drop_overlap(conn, account_id)
        card_money_in(conn)
        match_transfers(conn)
        snapshot_balances(conn)
        db.set_setting(conn, "last_sync", now)
        db.set_setting(conn, "sync_errors", json.dumps(errors) if errors else None)
        db.set_setting(conn, "sync_problem_accounts", json.dumps(problems) if problems else None)
        db.set_setting(conn, "mode", "simplefin")

    return {"accounts": len(seen_accounts), "transactions": tx_count, "errors": errors}






