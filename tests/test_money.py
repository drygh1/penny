"""Penny's money logic called directly, without the web API in front of it."""
import pytest

from app.errors import Invalid
from app.money import budget, categories, networth, spending
from app.storage import db, demo


@pytest.fixture
def conn(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "penny.db")
    conn = db.connect()
    yield conn
    conn.close()


def test_months_step_across_years():
    assert budget.month_shift("2026-12", 1) == "2027-01"
    assert budget.month_shift("2026-01", -13) == "2024-12"


def test_what_cant_be_done_says_why(conn):
    with pytest.raises(Invalid, match="Unknown month"):
        budget.check_month("2026-13")
    with pytest.raises(Invalid, match="Unknown period"):
        spending.period_filter("last week")
    with pytest.raises(Invalid, match="already a category called dining"):
        categories.add(conn, "  dining ")


def test_net_worth_of_nothing_is_zero(conn):
    assert networth.summary(conn) == {"accounts": [], "assets": 0, "debts": 0, "net_worth": 0, "history": []}


def test_spending_adds_up_on_demo_data(conn):
    demo.load(conn)
    month = spending.periods(conn)["months"][0]
    b = spending.breakdown(conn, month)
    assert b["total"] == round(sum(c["total"] for c in b["categories"]) - sum(c["total"] for c in b["credits"]), 2)
    [row] = [m for m in spending.monthly(conn, year=month[:4]) if m["month"] == month]
    assert row["spending"] == b["total"] and row["income"] == b["income"]
