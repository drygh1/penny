"""Money moving between your own accounts: transfers and card payments, which count as neither spending nor income."""
import re

TRANSFER_WINDOW_DAYS = 4

# Only transactions Penny couldn't otherwise place are paired, so a $20 dinner
# never pairs with a $20 payment from a friend.
_PAIRABLE = {"Other", "Income", "Reimbursements", "Transfers", "Credit Card Payments"}


def match_transfers(conn) -> int:
    """Mark money moving between your own accounts as Transfers.

    A withdrawal from one account and a deposit of the same amount into a
    different account within a few days are the two sides of one transfer
    (savings to checking, or checking paying off a credit card), whatever
    words the bank uses. Both sides become Transfers, so the move counts as
    neither spending nor income. When either side reads as a card payment, both
    become Credit Card Payments instead.
    """
    rows = conn.execute(
        "SELECT id, account_id, posted, amount, category FROM transactions WHERE amount != 0 ORDER BY posted"
    ).fetchall()
    paired = []
    for w, d in transfer_pairs([r for r in rows if r["category"] in _PAIRABLE]):
        card = "Credit Card Payments" in (w["category"], d["category"])
        paired += [(i, "Credit Card Payments" if card else "Transfers") for i in (w["id"], d["id"])]
    conn.executemany("UPDATE transactions SET category = ? WHERE id = ? AND category != ?",
                     [(cat, i, cat) for i, cat in paired])
    return len(paired) // 2


def transfer_pairs(rows):
    """(withdrawal, deposit) pairs: the same amount out of one account and into
    another within TRANSFER_WINDOW_DAYS. `rows` need account_id, posted and
    amount, sorted by posted; each deposit pairs with the nearest withdrawal."""
    deposits: dict[int, list] = {}
    for r in rows:
        if r["amount"] > 0:
            deposits.setdefault(round(r["amount"] * 100), []).append(r)
    window = TRANSFER_WINDOW_DAYS * 86400
    for w in rows:
        if w["amount"] >= 0:
            continue
        candidates = [d for d in deposits.get(round(-w["amount"] * 100), [])
                      if d["account_id"] != w["account_id"] and abs(d["posted"] - w["posted"]) <= window]
        if not candidates:
            continue
        d = min(candidates, key=lambda d: abs(d["posted"] - w["posted"]))
        deposits[round(d["amount"] * 100)].remove(d)
        yield w, d


_PAYMENT_WORDS = re.compile(r"(?<![a-z])(payment|pmt|pymt|autopay)", re.I)


def card_money_in(conn) -> int:
    """Money arriving on a credit card is never income.

    It's a payment toward the card (Bank of America's pending ones say only
    "PENDING PAYMENT") or a refund. On accounts that owe money (a negative
    balance), anything that was going to count as income becomes a Credit Card
    Payment if it mentions a payment. Otherwise it's a refund: it takes the
    category the merchant's purchases usually have (a ferry refund goes under
    Travel), or Other, so it offsets that spending. Categories you chose still win.
    """
    rows = conn.execute("""
        SELECT t.id, t.description, t.merchant FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE a.balance < 0 AND t.amount > 0 AND t.category = 'Income'""").fetchall()
    usual = {}
    for r in conn.execute("""
            SELECT merchant, category, COUNT(*) AS n FROM transactions
            WHERE amount < 0 AND category NOT IN ('Income', 'Transfers', 'Credit Card Payments', 'Investments')
            GROUP BY merchant, category ORDER BY n"""):
        usual[r["merchant"]] = r["category"]  # ordered by count, so the most common one ends up last
    updates = [("Credit Card Payments" if _PAYMENT_WORDS.search(r["description"]) else usual.get(r["merchant"], "Other"),
                r["id"]) for r in rows]
    conn.executemany("UPDATE transactions SET category = ? WHERE id = ?", updates)
    return len(updates)

