"""The monthly budget: an amount per spending category, carried on to later months until changed."""
import re
from datetime import date

from ..errors import Invalid
from ..storage import db
from .categories import bill_categories
from .categorize import NON_SPENDING
from .ledger import SPENDING_FILTER, TX_SELECT

BUDGET_AVERAGE_MONTHS = 3

INCOME_AVERAGE_MONTHS = 12


def month_shift(month: str, n: int) -> str:
    y, m = map(int, month.split("-"))
    y, m = divmod(y * 12 + m - 1 + n, 12)
    return f"{y:04d}-{m + 1:02d}"


def check_month(month: str) -> str:
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", month or ""):
        raise Invalid(f"Unknown month: {month}")
    return month


def budget_amounts(conn, month: str) -> dict[str, dict]:
    """Each category's budget for `month`: the newest amount set on or before it,
    and the month it was set in. Categories without a budget are left out."""
    rows = conn.execute("""
        SELECT b.category, b.amount, b.month FROM budgets b
        WHERE b.month = (SELECT MAX(month) FROM budgets WHERE category = b.category AND month <= ?)""",
                        (month,)).fetchall()
    return {r["category"]: {"amount": r["amount"], "since": r["month"]} for r in rows if r["amount"] is not None}


def month_summary(conn, month: str | None):
    """Every spending category's budget for a month, next to what was spent in it
    and what it averaged over the months before."""
    month = check_month(month or date.today().strftime("%Y-%m"))
    spent = dict(conn.execute(f"""SELECT category, ROUND(-SUM(amount), 2) FROM ({TX_SELECT})
        WHERE month = ? AND {SPENDING_FILTER} GROUP BY category""", (month,)).fetchall())
    first = month_shift(month, -BUDGET_AVERAGE_MONTHS)
    # Average only over months Penny has transactions for, so a new user's
    # average isn't pulled down by months before their history starts.
    known = [r[0] for r in conn.execute(f"SELECT DISTINCT month FROM ({TX_SELECT}) WHERE month >= ? AND month < ?",
                                        (first, month))]
    past = dict(conn.execute(f"""SELECT category, -SUM(amount) FROM ({TX_SELECT})
        WHERE month >= ? AND month < ? AND {SPENDING_FILTER} GROUP BY category""", (first, month)).fetchall())
    amounts = budget_amounts(conn, month)
    # A row for the next month means this month's amount doesn't carry on.
    ends = {r[0] for r in conn.execute("SELECT category FROM budgets WHERE month = ?", (month_shift(month, 1),))}
    bills = bill_categories(conn)
    rows = []
    for r in conn.execute("SELECT name, color_slot FROM categories ORDER BY position"):
        if r["name"] in NON_SPENDING:
            continue
        b = amounts.get(r["name"])
        rows.append({
            "category": r["name"], "color_slot": r["color_slot"],
            # Bills come all at once, so "ahead of pace" means nothing for them.
            "bill": r["name"] in bills,
            "budget": b["amount"] if b else None, "since": b["since"] if b else None,
            "only_this_month": bool(b) and b["since"] == month and r["name"] in ends,
            "spent": round(spent.get(r["name"], 0), 2),
            "average": round(max(past.get(r["name"], 0), 0) / len(known), 2) if known else None,
        })
    budgeted = [c for c in rows if c["budget"] is not None]
    total_budget = round(sum(c["budget"] for c in budgeted), 2)
    total_spent = round(sum(c["spent"] for c in budgeted), 2)
    income = conn.execute(f"SELECT COALESCE(SUM(amount), 0) FROM ({TX_SELECT}) WHERE month = ? AND category = 'Income'",
                          (month,)).fetchone()[0]
    return {
        "month": month,
        "categories": rows,
        "budgeted": total_budget,
        "spent": total_spent,
        "left": round(total_budget - total_spent, 2),
        "unbudgeted_spent": round(sum(c["spent"] for c in rows if c["budget"] is None), 2),
        "income": round(income, 2),
        "average_months": len(known),
        **average_income(conn, month),
    }


def average_income(conn, month: str) -> dict:
    """Monthly income averaged over the year before `month`, to budget against.
    Only months with transactions count, and the first month of history is
    left out when it started after the 7th, since it's likely missing a paycheck."""
    first = month_shift(month, -INCOME_AVERAGE_MONTHS)
    start = conn.execute(f"SELECT month, MIN(posted) FROM ({TX_SELECT})").fetchone()
    skip = start[0] if start[0] and date.fromtimestamp(start[1]).day > 7 else None
    rows = conn.execute(f"""SELECT month, SUM(CASE WHEN category = 'Income' THEN amount ELSE 0 END) FROM ({TX_SELECT})
        WHERE month >= ? AND month < ? GROUP BY month""", (first, month)).fetchall()
    rows = [r for r in rows if r[0] != skip] or rows
    if not rows:
        return {"average_income": None, "income_months": 0}
    return {"average_income": round(sum(r[1] for r in rows) / len(rows), 2), "income_months": len(rows)}


def set_amount(conn, category: str, month: str, amount: float | None, only_this_month: bool = False):
    """Set a category's budget from `month` on, replacing any later changes, or
    for just that month, after which the amount it had before comes back."""
    month = check_month(month)
    if category not in db.category_names(conn):
        raise Invalid(f"Unknown category: {category}")
    if category in NON_SPENDING:
        raise Invalid(f"{category} isn't spending, so it can't have a budget.")
    amount = round(amount, 2) if amount else None
    if amount is not None and not 0 < amount < 10_000_000:
        raise Invalid("Enter an amount above $0.")
    nxt = month_shift(month, 1)
    with conn:
        if only_this_month:
            after = budget_amounts(conn, nxt).get(category)
            if not conn.execute("SELECT 1 FROM budgets WHERE category = ? AND month = ?", (category, nxt)).fetchone():
                conn.execute("INSERT INTO budgets (category, month, amount) VALUES (?, ?, ?)",
                             (category, nxt, after["amount"] if after else None))
        else:
            conn.execute("DELETE FROM budgets WHERE category = ? AND month > ?", (category, month))
        conn.execute("INSERT INTO budgets (category, month, amount) VALUES (?, ?, ?) "
                     "ON CONFLICT(category, month) DO UPDATE SET amount = excluded.amount",
                     (category, month, amount))
        # Tidy up: drop rows that only repeat the amount before them.
        prev = None
        for r in conn.execute("SELECT month, amount FROM budgets WHERE category = ? ORDER BY month",
                              (category,)).fetchall():
            if r["amount"] == prev:
                conn.execute("DELETE FROM budgets WHERE category = ? AND month = ?", (category, r["month"]))
            prev = r["amount"]
    return {"ok": True}
