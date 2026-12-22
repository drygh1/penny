"""Spending and income charts."""
from datetime import date

from fastapi import APIRouter, Depends

from .common import (
    INCOME_COLORS,
    SPENDING_FILTER,
    TX_SELECT,
    fail,
    get_conn,
    merchant_namer,
)

router = APIRouter()


# ---------- spending ----------

def period_filter(period: str) -> tuple[str, list]:
    """SQL for a period: a year ("2026") or a month ("2026-10")."""
    if len(period) == 4 and period.isdigit():
        return "month LIKE ?", [f"{period}-%"]
    if len(period) == 7 and period[:4].isdigit() and period[4] == "-" and period[5:].isdigit():
        return "month = ?", [period]
    fail(Exception(f"Unknown period: {period}"))


@router.get("/api/periods")
def periods(conn=Depends(get_conn)):
    """Years and months that have transactions, newest first."""
    months = [r[0] for r in conn.execute(
        f"SELECT DISTINCT month FROM ({TX_SELECT}) ORDER BY month DESC")]
    return {"years": sorted({m[:4] for m in months}, reverse=True), "months": months}


@router.get("/api/spending/monthly")
def spending_monthly(months: int = 12, year: str | None = None, conn=Depends(get_conn)):
    """Income and spending per month: the last `months` months, or every month of `year`."""
    totals = f"""
        SELECT month,
               ROUND(-SUM(CASE WHEN {SPENDING_FILTER} THEN amount ELSE 0 END), 2) AS spending,
               ROUND(SUM(CASE WHEN category = 'Income' THEN amount ELSE 0 END), 2) AS income
        FROM ({TX_SELECT})"""
    if year:
        where, params = period_filter(year)
        found = {r["month"]: dict(r) for r in conn.execute(f"{totals} WHERE {where} GROUP BY month", params)}
        months_of_year = [f"{year}-{m:02d}" for m in range(1, 13)]
        return [found.get(m, {"month": m, "spending": 0, "income": 0}) for m in months_of_year]
    rows = conn.execute(f"{totals} GROUP BY month ORDER BY month DESC LIMIT ?", (months,)).fetchall()
    return [dict(r) for r in reversed(rows)]


@router.get("/api/spending/yearly")
def spending_yearly(conn=Depends(get_conn)):
    """Income and spending for every year that has transactions, oldest first."""
    return [dict(r) for r in conn.execute(f"""
        SELECT substr(month, 1, 4) AS year,
               ROUND(-SUM(CASE WHEN {SPENDING_FILTER} THEN amount ELSE 0 END), 2) AS spending,
               ROUND(SUM(CASE WHEN category = 'Income' THEN amount ELSE 0 END), 2) AS income
        FROM ({TX_SELECT}) GROUP BY year ORDER BY year""")]


@router.get("/api/spending/breakdown")
def spending_breakdown(period: str | None = None, month: str | None = None, conn=Depends(get_conn)):
    """Where money went and where it came from, for a year or a month."""
    period = period or month or date.today().strftime("%Y-%m")
    where, params = period_filter(period)
    source = f"FROM ({TX_SELECT}) WHERE {where}"
    every_cat = conn.execute(f"""
        SELECT category, ROUND(-SUM(amount), 2) AS total, COUNT(*) AS count
        {source} AND {SPENDING_FILTER}
        GROUP BY category ORDER BY total DESC""", params).fetchall()
    by_cat = [r for r in every_cat if r["total"] > 0]
    # A category where more came back than went out (refunds) can't be a slice,
    # but it still lowers spending, so it's listed separately and counted, keeping
    # this total the same as the Income & spending chart's.
    credits = [dict(r) | {"total": -r["total"]} for r in every_cat if r["total"] < 0]
    by_merchant = conn.execute(f"""
        SELECT merchant, category, ROUND(-SUM(amount), 2) AS total, COUNT(*) AS count
        {source} AND {SPENDING_FILTER}
        GROUP BY merchant HAVING total > 0 ORDER BY total DESC LIMIT 10""", params).fetchall()
    by_source = conn.execute(f"""
        SELECT merchant, ROUND(SUM(amount), 2) AS total, COUNT(*) AS count
        {source} AND category = 'Income'
        GROUP BY merchant HAVING total > 0 ORDER BY total DESC LIMIT 10""", params).fetchall()
    spending = round(sum(r["total"] for r in by_cat) - sum(r["total"] for r in credits), 2)
    income = round(conn.execute(
        f"SELECT COALESCE(SUM(amount), 0) {source} AND category = 'Income'", params).fetchone()[0], 2)
    # Your biggest income sources of all time get a color each, so a source keeps
    # its color whichever month you look at; the rest share "Everything else".
    income_slots = {r["merchant"]: i + 1 for i, r in enumerate(conn.execute(f"""
        SELECT merchant FROM ({TX_SELECT}) WHERE category = 'Income'
        GROUP BY merchant HAVING SUM(amount) > 0 ORDER BY SUM(amount) DESC LIMIT {INCOME_COLORS}"""))}
    name = merchant_namer(conn)
    return {
        "period": period,
        "month": period,  # older name, kept for compatibility
        "total": spending,
        "income": income,
        "net": round(income - spending, 2),
        "categories": [dict(r) for r in by_cat],
        "credits": credits,  # categories where more came back than went out
        "merchants": [dict(r) | {"name": name(r["merchant"])} for r in by_merchant],
        "income_sources": [dict(r) | {"name": name(r["merchant"]), "color_slot": income_slots.get(r["merchant"])}
                           for r in by_source],
    }
