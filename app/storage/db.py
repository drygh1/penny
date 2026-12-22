"""SQLite storage. Everything lives in data/penny.db on your machine."""
import gzip
import hashlib
import os
import sqlite3
import threading
import time
from pathlib import Path

from ..money.categorize import COLOR_SLOTS, DEFAULT_CATEGORIES, DEFAULT_COLOR_SLOTS, LATER_DEFAULT_CATEGORIES, description_key
from . import migrations

DATA_DIR = Path(os.environ.get("PENNY_DATA_DIR", Path(__file__).resolve().parents[2] / "data"))
DB_PATH = DATA_DIR / "penny.db"
REVIEW_START_DAYS = 30

def connect() -> sqlite3.Connection:
    """A connection to the database, set up the first time this run of Penny opens it."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    # FastAPI may open and close a request's connection on different threads;
    # each request gets its own connection, so sharing across threads is safe.
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.create_function("desc_key", 1, description_key, deterministic=True)
    with _setup_lock:
        if DB_PATH not in _set_up:
            setup(conn)
            _set_up.add(DB_PATH)
    return conn


# Databases already set up in this run of Penny, so each request skips straight to its query.
_set_up: set[Path] = set()
_setup_lock = threading.Lock()


def setup(conn):
    """Bring the database up to date: what Penny does once each time it starts.

    Layout changes are numbered migrations (see migrations.py). The rest are
    defaults that check what's there first, so running them again changes nothing.
    """
    migrations.migrate(conn)
    # The DB holds your SimpleFIN access URL, so keep it readable only by you.
    os.chmod(DB_PATH, 0o600)
    # The Review page starts with the last 30 days; older history counts as checked.
    if get_setting(conn, "review_since") is None:
        with conn:
            set_setting(conn, "review_since", int(time.time()) - REVIEW_START_DAYS * 86400)
    if not get_setting(conn, "categories_seeded"):
        with conn:
            conn.executemany(
                "INSERT OR IGNORE INTO categories (name, position, color_slot) VALUES (?, ?, ?)",
                [(c, i, DEFAULT_COLOR_SLOTS.get(c)) for i, c in enumerate(DEFAULT_CATEGORIES)])
            set_setting(conn, "categories_seeded", 1)
            for name in LATER_DEFAULT_CATEGORIES:
                set_setting(conn, f"category_added:{name}", 1)
    # Defaults added later go in once, in their usual spot. If you delete one, it stays deleted.
    for name, before in LATER_DEFAULT_CATEGORIES.items():
        if get_setting(conn, f"category_added:{name}"):
            continue
        with conn:
            if not conn.execute("SELECT 1 FROM categories WHERE lower(name) = lower(?)", (name,)).fetchone():
                at = conn.execute("SELECT COALESCE((SELECT position FROM categories WHERE name = ?), "
                                  "(SELECT MAX(position) + 1 FROM categories), 0)", (before,)).fetchone()[0]
                conn.execute("UPDATE categories SET position = position + 1 WHERE position >= ?", (at,))
                conn.execute("INSERT INTO categories (name, position) VALUES (?, ?)", (name, at))
                conn.execute("DELETE FROM category_aliases WHERE old_name = ?", (name,))
            set_setting(conn, f"category_added:{name}", 1)
    # Categories from before there were enough colors may still be gray.
    with conn:
        color_gray_categories(conn)


def color_gray_categories(conn):
    """Give categories without a color any of the 20 colors not in use, in category order."""
    gray = conn.execute("SELECT name FROM categories WHERE color_slot IS NULL ORDER BY position").fetchall()
    if gray:
        used = {r[0] for r in conn.execute("SELECT color_slot FROM categories WHERE color_slot IS NOT NULL")}
        free = [s for s in range(1, COLOR_SLOTS + 1) if s not in used]
        conn.executemany("UPDATE categories SET color_slot = ? WHERE name = ?",
                         [(slot, r["name"]) for slot, r in zip(free, gray)])


def category_names(conn) -> list[str]:
    return [r["name"] for r in conn.execute("SELECT name FROM categories ORDER BY position")]


def resolve_category(conn, category: str) -> str:
    """Map an auto-assigned category onto one that still exists."""
    row = conn.execute("SELECT new_name FROM category_aliases WHERE old_name = ?", (category,)).fetchone()
    if row:
        category = row["new_name"]
    exists = conn.execute("SELECT 1 FROM categories WHERE name = ?", (category,)).fetchone()
    return category if exists else "Other"


def get_setting(conn, key, default=None):
    row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return row["value"] if row else default


def set_setting(conn, key, value):
    if value is None:
        conn.execute("DELETE FROM settings WHERE key = ?", (key,))
    else:
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, str(value)),
        )


def clear_financial_data(conn):
    for table in ("transactions", "balance_snapshots", "accounts"):
        conn.execute(f"DELETE FROM {table}")
    set_setting(conn, "last_sync", None)
    set_setting(conn, "sync_errors", None)
    set_setting(conn, "sync_problem_accounts", None)
    set_setting(conn, "mode", None)


def archive(conn, kind: str, name: str, data: bytes):
    """Keep an original download or file. Identical content is stored once."""
    conn.execute(
        "INSERT OR IGNORE INTO raw_archive (sha256, kind, name, received_at, data) VALUES (?, ?, ?, ?, ?)",
        (hashlib.sha256(data).hexdigest(), kind, name, int(time.time()), gzip.compress(data)))
