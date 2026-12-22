"""Accounts and net worth."""
from datetime import date, timedelta

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from ...money.categorize import institution_words
from ...sources.sync import behind_accounts, dropped_accounts, merge_accounts, transfer_pairs
from .common import backup_if_real, fail, get_conn

router = APIRouter()


# ---------- accounts & net worth ----------

@router.get("/api/accounts")
def accounts(conn=Depends(get_conn)):
    rows = [dict(r) for r in conn.execute(
        "SELECT id, org_name, COALESCE(nickname, name) AS name, name AS bank_name, nickname, "
        "currency, balance, available_balance, balance_date "
        # Biggest balance first, debts after, empty accounts last.
        "FROM accounts WHERE hidden = 0 ORDER BY balance = 0, balance DESC, COALESCE(nickname, name)")]
    behind = {a["id"] for a in behind_accounts(conn)}
    dropped = {a["id"]: a["last_seen"] for a in dropped_accounts(conn)}
    for r in rows:
        r["behind"] = r["id"] in behind  # the balance is from balance_date, not today
        r["dropped_after"] = dropped.get(r["id"])  # SimpleFIN stopped sending it after this sync
    assets = sum(r["balance"] for r in rows if r["balance"] > 0)
    debts = sum(r["balance"] for r in rows if r["balance"] < 0)

    # Net worth over time: for each snapshot day, use each account's latest known balance.
    snaps = [dict(r) for r in conn.execute(
        "SELECT s.account_id, s.day, s.balance FROM balance_snapshots s "
        "JOIN accounts a ON a.id = s.account_id WHERE a.hidden = 0 ORDER BY s.day")]
    snaps = sorted(snaps + earlier_balances(conn, snaps), key=lambda s: s["day"])
    latest: dict[str, float] = {}
    by_day: dict[str, float] = {}
    for s in snaps:
        latest[s["account_id"]] = s["balance"]
        by_day[s["day"]] = sum(latest.values())
    in_flight = transfers_in_flight(conn)
    by_day = {d: round(v - in_flight(d), 2) for d, v in by_day.items()}

    return {
        "accounts": rows,
        "assets": round(assets, 2),
        "debts": round(debts, 2),
        "net_worth": round(assets + debts, 2),
        "history": [{"day": d, "net_worth": v} for d, v in by_day.items()],
    }


def transfers_in_flight(conn):
    """A function of day: money one of your accounts already shows that the other hasn't.

    Each bank posts its side of a transfer or card payment when it gets to it:
    a card can show a $3,715 payment on Oct 31 while checking only takes it out
    on Nov 2. In between, the money is counted twice (or, the other way round,
    not at all), and net worth jumps for a couple of days. Subtracting the side
    already posted, until the other side posts too, takes the jump out.

    A recorded balance includes what posted before that day (banks report
    balances a day behind their transaction dates); balances rebuilt from
    transactions (before an account's first sync) include that day's too.
    """
    rows = conn.execute(
        "SELECT t.account_id, t.posted, t.amount FROM transactions t JOIN accounts a ON a.id = t.account_id "
        "WHERE a.hidden = 0 AND t.amount != 0 AND t.category IN ('Transfers', 'Credit Card Payments') "
        "ORDER BY t.posted").fetchall()
    first_sync = dict(conn.execute("SELECT account_id, MIN(day) FROM balance_snapshots GROUP BY account_id").fetchall())
    sides = [(s["account_id"], date.fromtimestamp(s["posted"]).isoformat(), s["amount"])
             for w, d in transfer_pairs(rows)
             if date.fromtimestamp(w["posted"]) != date.fromtimestamp(d["posted"]) for s in (w, d)]

    def counted_twice(day: str) -> float:
        # Once both sides have posted they cancel out, so only a lone side adds up.
        return sum(amount for account_id, posted, amount in sides
                   if (posted < day if day >= first_sync.get(account_id, day) else posted <= day))
    return counted_twice


def _walk_back(account_id, day0: date, balance: float, txs, until: date, anchor: date, floor=None) -> list[dict]:
    """Weekly balances before day0, undoing txs ((day, amount), newest first) back to `until`.

    Every account's weeks land on the same days (anchor, anchor - 7, ...). If one
    account's week ended on a Wednesday and another's on a Thursday, money moved
    between them on the Thursday would count in both for a day.
    """
    out, i = [], 0
    steps = (day0 - anchor).days - 1
    d = anchor + timedelta(days=7 * (steps // 7)) if steps >= 0 else anchor - timedelta(days=7)
    while d >= until - timedelta(days=7):
        # Undo every transaction that happened after day d.
        while i < len(txs) and txs[i][0] > d:
            balance -= txs[i][1]
            i += 1
        shown = balance if floor is None else max(floor, balance)
        out.append({"account_id": account_id, "day": d.isoformat(), "balance": round(shown, 2)})
        d -= timedelta(days=7)
    return out


class AccountNameBody(BaseModel):
    id: str
    name: str  # blank goes back to the bank's name


@router.put("/api/accounts/name")
def rename_account(body: AccountNameBody, conn=Depends(get_conn)):
    """Give an account your own name. Syncs keep it; they only update the bank's name."""
    name = " ".join(body.name.split())
    if len(name) > 60:
        fail(Exception("Keep account names to 60 characters or fewer."))
    with conn:
        cur = conn.execute("UPDATE accounts SET nickname = ? WHERE id = ?", (name or None, body.id))
    if not cur.rowcount:
        fail(Exception("That account no longer exists."))
    return {"ok": True}


class MergeAccountBody(BaseModel):
    old_id: str  # an account SimpleFIN stopped sending
    new_id: str  # the account that replaced it


@router.post("/api/accounts/merge")
def merge_account(body: MergeAccountBody, conn=Depends(get_conn)):
    """Fold an account SimpleFIN stopped sending into its replacement, so it isn't counted twice."""
    backup_if_real(conn, "before-merge-accounts")
    try:
        return merge_accounts(conn, body.old_id, body.new_id)
    except ValueError as e:
        fail(e)


class HideAccountBody(BaseModel):
    id: str


@router.post("/api/accounts/hide")
def hide_account(body: HideAccountBody, conn=Depends(get_conn)):
    """Leave a closed account out of net worth. Its transactions stay."""
    with conn:
        cur = conn.execute("UPDATE accounts SET hidden = 1 WHERE id = ?", (body.id,))
    if not cur.rowcount:
        fail(Exception("That account no longer exists."))
    return {"ok": True}


def earlier_balances(conn, snaps) -> list[dict]:
    """Weekly balances from before each account's first recorded balance.

    Balances are only recorded when Penny syncs, but transactions can go back
    much further (imported CSV history). Walking those transactions backward
    from the first recorded balance rebuilds what the balance must have been.

    Every account counts across the whole chart. Before its own transactions
    begin, an account holds the earliest balance they lead back to: Penny
    doesn't know it, and counting it as $0 would make the chart jump the day
    its history starts.

    Brokerages and crypto wallets often report a balance but few or no
    transactions. For those, the deposits and withdrawals seen from your other
    accounts ("FID BKG SVC" in savings is money into Fidelity) carry on where
    their own transactions stop, with all of one institution's accounts as one
    pool, so moving money in doesn't look like it disappeared. Market gains and
    losses can't be seen, so this part is an estimate; it never goes below zero.
    """
    first: dict[str, dict] = {}
    for s in snaps:
        first.setdefault(s["account_id"], s)
    if not first:
        return []
    history = {account_id: [(date.fromtimestamp(r["posted"]), r["amount"], r["description"]) for r in conn.execute(
        "SELECT posted, amount, description FROM transactions WHERE account_id = ? AND affects_balance = 1 "
        "ORDER BY posted DESC", (account_id,))] for account_id in first}
    starts = [txs[-1][0] for txs in history.values() if txs]
    if not starts:
        return []
    earliest = min(starts)
    anchor = min(date.fromisoformat(s["day"]) for s in first.values())

    out, pools = [], {}
    for account_id, s in first.items():
        org = conn.execute("SELECT org_name FROM accounts WHERE id = ?", (account_id,)).fetchone()["org_name"]
        if institution_words(org):
            pools.setdefault(org, []).append(s)
            continue
        day0 = date.fromisoformat(s["day"])
        own = [(d, amt) for d, amt, _ in history[account_id] if d <= day0]
        out += _walk_back(account_id, day0, s["balance"], own, earliest, anchor)

    for org, members in pools.items():
        words = institution_words(org)
        ids = {s["account_id"] for s in members}
        day0 = min(date.fromisoformat(s["day"]) for s in members)
        own = [(d, amt) for a in ids for d, amt, _ in history[a] if d <= day0]
        # Money leaving your other accounts toward this institution came into it,
        # counted only from before its own records start, so nothing counts twice.
        own_start = min((d for d, _ in own), default=day0 + timedelta(days=1))
        flows = [(d, -amt) for a, txs in history.items() if a not in ids for d, amt, desc in txs
                 if d < own_start and any(w in desc.lower() for w in words)]
        # The pool's history rides on its biggest account; at the first sync
        # every member's real balance takes over.
        lead = max(members, key=lambda s: s["balance"])["account_id"]
        total = sum(s["balance"] for s in members)
        out += _walk_back(lead, day0, total, sorted(own + flows, reverse=True), earliest, anchor, floor=0)
    return out
