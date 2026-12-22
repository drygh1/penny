"""The database's layout: numbered migrations, run once per database."""
import sqlite3

import pytest

from app.storage import db, migrations


@pytest.fixture
def fresh(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "penny.db")
    return tmp_path / "penny.db"


def columns(conn, table):
    return {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}


def test_new_database_gets_every_migration(fresh):
    conn = db.connect()
    assert migrations.version(conn) == len(migrations.MIGRATIONS)
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert {"accounts", "transactions", "categories", "settings", "raw_archive"} <= tables
    assert {"affects_balance"} <= columns(conn, "transactions")


def test_database_from_before_migrations_is_brought_up_to_date(fresh):
    # What Penny 1.0 left: version 0, and no columns added since.
    old = sqlite3.connect(fresh)
    old.executescript("""
        CREATE TABLE accounts (id TEXT PRIMARY KEY, org_name TEXT, name TEXT NOT NULL,
            currency TEXT NOT NULL DEFAULT 'USD', balance REAL NOT NULL DEFAULT 0, balance_date INTEGER);
        CREATE TABLE transactions (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, posted INTEGER NOT NULL,
            amount REAL NOT NULL, description TEXT NOT NULL, payee TEXT, merchant TEXT NOT NULL,
            category TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 0);
        INSERT INTO accounts (id, name, balance) VALUES ('a1', 'Checking', 120.5);
        INSERT INTO transactions VALUES ('t1', 'a1', 1700000000, -9.99, 'NETFLIX', NULL, 'netflix', 'Entertainment', 0);
    """)
    old.close()

    conn = db.connect()
    assert migrations.version(conn) == len(migrations.MIGRATIONS)
    assert {"nickname", "synced_through", "last_seen"} <= columns(conn, "accounts")
    assert "affects_balance" in columns(conn, "transactions")
    # Nothing that was there is lost.
    assert conn.execute("SELECT name, balance FROM accounts").fetchone()[:] == ("Checking", 120.5)
    assert conn.execute("SELECT amount, affects_balance FROM transactions").fetchone()[:] == (-9.99, 1)


def test_setup_runs_once_per_run_of_penny(fresh, monkeypatch):
    db.connect().close()
    calls = []
    monkeypatch.setattr(migrations, "migrate", lambda conn: calls.append(1))
    db.connect().close()
    db.connect().close()
    assert calls == []


def test_a_failing_migration_changes_nothing(fresh, monkeypatch):
    conn = db.connect()
    before = migrations.version(conn)

    def broken(conn):
        conn.execute("ALTER TABLE accounts ADD COLUMN half_done TEXT")
        raise RuntimeError("something went wrong")

    monkeypatch.setattr(migrations, "MIGRATIONS", [*migrations.MIGRATIONS, broken])
    with pytest.raises(RuntimeError):
        migrations.migrate(conn)
    assert migrations.version(conn) == before
    assert "half_done" not in columns(conn, "accounts")


def test_schema_splits_into_whole_statements():
    found = migrations.statements(migrations.SCHEMA)
    assert all(sqlite3.complete_statement(s) for s in found)
    assert sum(s.count("CREATE TABLE") for s in found) == migrations.SCHEMA.count("CREATE TABLE")
