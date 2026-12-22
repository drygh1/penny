"""Spending categories: adding, renaming, deleting."""
from fastapi import APIRouter, Depends
from pydantic import BaseModel

from ...money import categories
from ...money.categorize import FIXED_NAMES, LOCKED_CATEGORIES
from ...money.ledger import TX_SELECT
from .common import get_conn

router = APIRouter()


@router.get("/api/categories")
def list_categories(conn=Depends(get_conn)):
    counts = dict(conn.execute(
        f"SELECT category, COUNT(*) FROM ({TX_SELECT}) GROUP BY category").fetchall())
    return [{
        "name": r["name"],
        "color_slot": r["color_slot"],
        "locked": r["name"] in LOCKED_CATEGORIES,
        "fixed_name": r["name"] in FIXED_NAMES,
        "transactions": counts.get(r["name"], 0),
    } for r in conn.execute("SELECT name, color_slot FROM categories ORDER BY position")]


class CategoryBody(BaseModel):
    name: str


@router.post("/api/categories")
def add_category(body: CategoryBody, conn=Depends(get_conn)):
    return categories.add(conn, body.name)


class CategoryRenameBody(BaseModel):
    name: str
    new_name: str


@router.put("/api/categories")
def rename_category(body: CategoryRenameBody, conn=Depends(get_conn)):
    return categories.rename(conn, body.name, body.new_name)


@router.delete("/api/categories")
def delete_category(name: str, move_to: str = "Other", conn=Depends(get_conn)):
    return categories.delete(conn, name, move_to)
