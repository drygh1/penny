"""Your categories: adding, renaming and deleting them everywhere they're used."""
import json

from ..errors import Invalid
from ..storage import db
from ..storage.backup import backup_if_real
from . import subscriptions
from .categorize import COLOR_SLOTS, FIXED_NAMES, LOCKED_CATEGORIES


def bill_categories(conn) -> set[str]:
    """Categories that count as bills, under whatever names they have now."""
    saved = db.get_setting(conn, "bill_categories")
    return set(json.loads(saved)) if saved else set(subscriptions.BILL_CATEGORIES)


def add(conn, name: str):
    name = " ".join(name.split())
    if not 1 <= len(name) <= 40:
        raise Invalid("Category names must be 1 to 40 characters.")
    if any(n.lower() == name.lower() for n in db.category_names(conn)):
        raise Invalid(f"There's already a category called {name}.")
    used = {r[0] for r in conn.execute("SELECT color_slot FROM categories WHERE color_slot IS NOT NULL")}
    free_slot = next((i for i in range(1, COLOR_SLOTS + 1) if i not in used), None)
    with conn:
        conn.execute(
            "INSERT INTO categories (name, position, color_slot) "
            "VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM categories), ?)",
            (name, free_slot))
        # If this name was deleted before, stop redirecting it.
        conn.execute("DELETE FROM category_aliases WHERE old_name = ?", (name,))
    return {"ok": True, "name": name}


def rename(conn, name: str, new_name: str):
    """Rename a category. Its transactions, rules and color come along, and
    transactions Penny files under the old name from now on land here too."""
    old, new = name, " ".join(new_name.split())
    names = db.category_names(conn)
    if old not in names:
        raise Invalid(f"Unknown category: {old}")
    if old in FIXED_NAMES:
        raise Invalid(f"{old} is built into Penny's totals, so its name can't change.")
    if not 1 <= len(new) <= 40:
        raise Invalid("Category names must be 1 to 40 characters.")
    if new == old:
        return {"ok": True, "name": new}
    if new in FIXED_NAMES or any(n.lower() == new.lower() and n != old for n in names):
        raise Invalid(f"There's already a category called {new}.")
    backup_if_real(conn, "before-category-rename")
    bills = bill_categories(conn)
    with conn:
        conn.execute("UPDATE categories SET name = ? WHERE name = ?", (new, old))
        for table in ("transactions", "merchant_rules", "description_rules", "transaction_categories",
                      "transaction_splits", "manual_recurring", "budgets"):
            conn.execute(f"UPDATE {table} SET category = ? WHERE category = ?", (new, old))
        conn.execute("UPDATE category_aliases SET new_name = ? WHERE new_name = ?", (new, old))
        conn.execute(
            "INSERT INTO category_aliases (old_name, new_name) VALUES (?, ?) "
            "ON CONFLICT(old_name) DO UPDATE SET new_name = excluded.new_name", (old, new))
        # The new name is a real category now, so nothing should redirect away from it.
        conn.execute("DELETE FROM category_aliases WHERE old_name = ?", (new,))
        if old in bills:
            db.set_setting(conn, "bill_categories", json.dumps(sorted(bills - {old} | {new})))
    return {"ok": True, "name": new}


def delete(conn, name: str, move_to: str = "Other"):
    """Delete a category, moving its transactions and merchant rules to `move_to`."""
    backup_if_real(conn, "before-category-delete")
    names = db.category_names(conn)
    if name not in names:
        raise Invalid(f"Unknown category: {name}")
    if name in LOCKED_CATEGORIES:
        raise Invalid(f"{name} is built in and can't be deleted.")
    if move_to not in names or move_to == name:
        raise Invalid("Choose a different category to move its transactions to.")
    with conn:
        conn.execute("UPDATE transactions SET category = ? WHERE category = ?", (move_to, name))
        conn.execute("UPDATE merchant_rules SET category = ? WHERE category = ?", (move_to, name))
        conn.execute("UPDATE transaction_categories SET category = ? WHERE category = ?", (move_to, name))
        conn.execute("UPDATE transaction_splits SET category = ? WHERE category = ?", (move_to, name))
        conn.execute("UPDATE description_rules SET category = ? WHERE category = ?", (move_to, name))
        conn.execute("UPDATE manual_recurring SET category = ? WHERE category = ?", (move_to, name))
        # Its spending now adds to move_to's, which keeps its own budget.
        conn.execute("DELETE FROM budgets WHERE category = ?", (name,))
        conn.execute("UPDATE category_aliases SET new_name = ? WHERE new_name = ?", (move_to, name))
        conn.execute(
            "INSERT INTO category_aliases (old_name, new_name) VALUES (?, ?) "
            "ON CONFLICT(old_name) DO UPDATE SET new_name = excluded.new_name", (name, move_to))
        conn.execute("DELETE FROM categories WHERE name = ?", (name,))
        db.color_gray_categories(conn)  # its color goes to a category left gray
    return {"ok": True}
