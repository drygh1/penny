"""The monthly budget."""
from fastapi import APIRouter, Depends
from pydantic import BaseModel

from ...money import budget
from .common import get_conn

router = APIRouter()


@router.get("/api/budget")
def get_budget(month: str | None = None, conn=Depends(get_conn)):
    return budget.month_summary(conn, month)


class BudgetBody(BaseModel):
    category: str
    month: str
    amount: float | None  # None (or 0) removes the budget
    only_this_month: bool = False


@router.put("/api/budget")
def set_budget(body: BudgetBody, conn=Depends(get_conn)):
    return budget.set_amount(conn, body.category, body.month, body.amount, body.only_this_month)
