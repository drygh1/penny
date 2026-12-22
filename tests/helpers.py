"""Helpers several test files use."""
import time
from datetime import date

DAY = 86400

this_month = date.today().replace(day=1)


def account(id, balance, txs=(), name="Regular Savings"):
    return {"id": id, "name": name, "balance": str(balance), "balance-date": int(time.time()),
            "conn_id": "c", "org": {"name": "Credit Union"}, "transactions": list(txs)}


def new_account(client, name, rows):
    """Import made-up transactions into a new account; returns its id."""
    text = "Date,Description,Amount\n" + "".join(f"{d:%m/%d/%Y},{desc},{amt}\n" for d, desc, amt in rows)
    mapping = client.post("/api/import/preview", json={"csv": text}).json()["mapping"]
    mapping["flip"] = False  # amounts here are already signed; don't let a one-row file look like a card export
    r = client.post("/api/import", json={"csv": text, "mapping": mapping,
                                         "new_account": {"name": name, "balance": 1000}})
    return r.json()["account_id"]
