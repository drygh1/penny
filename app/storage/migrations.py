"""Changes to the database's layout, in order.

Each migration runs once per database, the first time a Penny that has it opens
that database. The database's version (SQLite's user_version) counts how many
have run, so a database from any older Penny is brought up to date one step at a
time, and a new database gets every step.

To change the layout: add a function at the end of MIGRATIONS and a test that
opens a database from before it. Never edit, reorder or remove a migration once
it's in a release: your database already ran it.
"""
import sqlite3


def m1_layout_as_of_penny_1_5(conn):
    """Every table as of Penny 1.5. Databases older than that kept their tables
    but may lack columns added since; those are added here."""
    for statement in statements(SCHEMA):
        conn.execute(statement)
    columns = {r["name"] for r in conn.execute("PRAGMA table_info(transactions)")}
    if "affects_balance" not in columns:
        conn.execute("ALTER TABLE transactions ADD COLUMN affects_balance INTEGER NOT NULL DEFAULT 1")
    account_columns = {r["name"] for r in conn.execute("PRAGMA table_info(accounts)")}
    for column in ("nickname TEXT", "synced_through INTEGER", "last_seen INTEGER"):
        if column.split()[0] not in account_columns:
            conn.execute(f"ALTER TABLE accounts ADD COLUMN {column}")


MIGRATIONS = [m1_layout_as_of_penny_1_5]


def version(conn) -> int:
    return conn.execute("PRAGMA user_version").fetchone()[0]


def migrate(conn):
    """Run the migrations this database hasn't had yet. Each runs in one
    transaction with its version bump, so one that fails leaves the database as
    it was before it. (Python's sqlite3 doesn't put CREATE or ALTER in a
    transaction by itself, hence the explicit BEGIN.)"""
    for number in range(version(conn) + 1, len(MIGRATIONS) + 1):
        conn.execute("BEGIN")
        try:
            MIGRATIONS[number - 1](conn)
            conn.execute(f"PRAGMA user_version = {number}")
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise


def statements(script: str) -> list[str]:
    """The SQL statements in `script`, split where SQLite says one ends (so a
    semicolon inside a comment doesn't count)."""
    found, current = [], ""
    for line in script.splitlines(keepends=True):
        current += line
        if sqlite3.complete_statement(current):
            found.append(current)
            current = ""
    return found


# Penny 1.5's tables, used by the first migration only. Later layout changes are
# migrations of their own, so this text never changes.
SCHEMA = """
CREATE TABLE IF NOT EXISTS accounts (
    id                TEXT PRIMARY KEY,
    org_name          TEXT,
    name              TEXT NOT NULL,            -- the bank's name; syncs overwrite it
    nickname          TEXT,                     -- your name for it, shown instead
    currency          TEXT NOT NULL DEFAULT 'USD',
    balance           REAL NOT NULL DEFAULT 0,
    available_balance REAL,
    balance_date      INTEGER,
    hidden            INTEGER NOT NULL DEFAULT 0,
    synced_through    INTEGER,                  -- SimpleFIN: when the bank last updated without a problem
    last_seen         INTEGER                   -- SimpleFIN: the last sync that returned this account
);

CREATE TABLE IF NOT EXISTS transactions (
    id          TEXT PRIMARY KEY,
    account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    posted      INTEGER NOT NULL,           -- unix seconds
    amount      REAL NOT NULL,              -- negative = money out
    description TEXT NOT NULL,
    payee       TEXT,
    merchant    TEXT NOT NULL,              -- normalized key used for grouping
    category    TEXT NOT NULL,              -- auto-assigned category
    pending     INTEGER NOT NULL DEFAULT 0,
    affects_balance INTEGER NOT NULL DEFAULT 1  -- 0 for imports that lack card payments
);
CREATE INDEX IF NOT EXISTS idx_tx_posted   ON transactions(posted);
CREATE INDEX IF NOT EXISTS idx_tx_merchant ON transactions(merchant);

-- One balance per account per day, recorded at each sync. Drives net worth history.
CREATE TABLE IF NOT EXISTS balance_snapshots (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    day        TEXT NOT NULL,               -- YYYY-MM-DD
    balance    REAL NOT NULL,
    PRIMARY KEY (account_id, day)
);

-- User overrides: "always put this merchant in this category".
CREATE TABLE IF NOT EXISTS merchant_rules (
    merchant TEXT PRIMARY KEY,
    category TEXT NOT NULL
);

-- Rules for some of a merchant's transactions: those whose description
-- contains `pattern` (compared via description_key, so digits don't count).
-- They win over the merchant's rule; the longest matching pattern wins.
CREATE TABLE IF NOT EXISTS description_rules (
    merchant TEXT NOT NULL,
    pattern  TEXT NOT NULL,
    category TEXT NOT NULL,
    PRIMARY KEY (merchant, pattern)
);

-- Merchants you combined: transactions under `alias` count as `merchant`.
-- Transactions keep their own merchant, so combining can be undone.
CREATE TABLE IF NOT EXISTS merchant_aliases (
    alias    TEXT PRIMARY KEY,
    merchant TEXT NOT NULL
);

-- Subscriptions and bills you added yourself, for ones Penny can't find on its
-- own. start_date is a day it charges; the others step from it by cadence.
CREATE TABLE IF NOT EXISTS manual_recurring (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    amount     REAL NOT NULL,   -- each charge, positive
    cadence    TEXT NOT NULL,   -- weekly, every 2 weeks, monthly, quarterly, yearly
    start_date TEXT NOT NULL,   -- YYYY-MM-DD
    category   TEXT NOT NULL,
    kind       TEXT NOT NULL    -- subscription or bill
);

-- Your own names for subscriptions and bills Penny found, keyed like
-- recurring_kinds: a merchant, or "merchant|price" for one of several at a merchant.
CREATE TABLE IF NOT EXISTS recurring_names (
    key  TEXT PRIMARY KEY,
    name TEXT NOT NULL
);

-- Your own names for merchants. Without one, the name comes from the bank's wording.
CREATE TABLE IF NOT EXISTS merchant_names (
    merchant TEXT PRIMARY KEY,
    name     TEXT NOT NULL
);

-- One transaction put in a category by hand. Wins over every rule.
CREATE TABLE IF NOT EXISTS transaction_categories (
    tx_id    TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    category TEXT NOT NULL
);

-- One transaction divided into parts, each with its own category, like a Venmo
-- cash-out that paid back both rent and a dinner. The parts add up to the
-- transaction's amount, and every total counts the parts instead of the whole.
CREATE TABLE IF NOT EXISTS transaction_splits (
    tx_id    TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    part     INTEGER NOT NULL,
    amount   REAL NOT NULL,
    category TEXT NOT NULL,
    PRIMARY KEY (tx_id, part)
);

-- Your own description of one transaction, shown above the bank's wording.
-- Only for you: categories, rules and merchants still go by the bank's.
CREATE TABLE IF NOT EXISTS transaction_notes (
    tx_id TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    note  TEXT NOT NULL
);

-- How much you plan to spend in a category each month. An amount set for a
-- month carries on to every later month until a later row changes it; a NULL
-- amount means no budget from that month on.
CREATE TABLE IF NOT EXISTS budgets (
    category TEXT NOT NULL,
    month    TEXT NOT NULL,  -- "2026-11"
    amount   REAL,
    PRIMARY KEY (category, month)
);

-- Transactions you've checked (or un-checked) on the Review page. Without a row
-- here, anything posted before the review_since setting (30 days before Penny
-- first had this) counts as checked, and anything newer doesn't.
CREATE TABLE IF NOT EXISTS reviewed (
    tx_id       TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    reviewed    INTEGER NOT NULL,  -- 1 checked, 0 unchecked
    reviewed_at INTEGER NOT NULL
);

-- Devices signed in to use Penny over Meshnet/Tailscale (see auth.py). Only a
-- hash of each device's token is kept.
CREATE TABLE IF NOT EXISTS remote_sessions (
    token_hash TEXT PRIMARY KEY,
    created    INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    device     TEXT
);

-- Profile pictures for merchants, resized in the browser before upload.
CREATE TABLE IF NOT EXISTS merchant_logos (
    merchant TEXT PRIMARY KEY,
    mime     TEXT NOT NULL,
    image    BLOB NOT NULL,
    version  INTEGER NOT NULL             -- changes on each upload, for cache busting
);

-- User overrides for detected subscriptions ('ignored').
CREATE TABLE IF NOT EXISTS subscription_overrides (
    merchant TEXT PRIMARY KEY,  -- the subscription's key: a merchant, or "merchant|price"
    status   TEXT NOT NULL
);

-- Recurring charges the user moved between bills and subscriptions.
CREATE TABLE IF NOT EXISTS recurring_kinds (
    key  TEXT PRIMARY KEY,      -- same keys as subscription_overrides
    kind TEXT NOT NULL CHECK (kind IN ('bill', 'subscription'))
);

-- The user's categories. color_slot is 1-20 (a palette color) or NULL (gray, past 20).
CREATE TABLE IF NOT EXISTS categories (
    name       TEXT PRIMARY KEY,
    position   INTEGER NOT NULL,
    color_slot INTEGER UNIQUE
);

-- When a category is deleted, transactions that would have been auto-assigned
-- to it go to its replacement instead.
CREATE TABLE IF NOT EXISTS category_aliases (
    old_name TEXT PRIMARY KEY,
    new_name TEXT NOT NULL
);

-- Every raw download from SimpleFIN and every imported file, kept as
-- received (gzipped) so transactions can be rebuilt if anything goes wrong.
CREATE TABLE IF NOT EXISTS raw_archive (
    sha256      TEXT PRIMARY KEY,
    kind        TEXT NOT NULL,              -- 'simplefin', 'csv' or 'pdf'
    name        TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    data        BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
);
"""
