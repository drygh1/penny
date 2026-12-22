"""Spending and income charts."""
from fastapi import APIRouter, Depends

from ...money import spending
from .common import get_conn

router = APIRouter()


@router.get("/api/periods")
def periods(conn=Depends(get_conn)):
    return spending.periods(conn)


@router.get("/api/spending/monthly")
def spending_monthly(months: int = 12, year: str | None = None, conn=Depends(get_conn)):
    return spending.monthly(conn, months, year)


@router.get("/api/spending/yearly")
def spending_yearly(conn=Depends(get_conn)):
    return spending.yearly(conn)


@router.get("/api/spending/breakdown")
def spending_breakdown(period: str | None = None, month: str | None = None, conn=Depends(get_conn)):
    return spending.breakdown(conn, period, month)
