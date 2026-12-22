# Working on Penny

How the code is laid out, where a change goes, and how to check it before pushing.
For making a release, see [releasing.md](releasing.md).

## Run it from the code

```bash
./run.sh        # http://127.0.0.1:8000, with the data in ./data
# A throwaway copy on another port, for trying a change on demo data:
PENNY_DATA_DIR=/tmp/penny-try PENNY_BACKUP_DIR=/tmp/penny-try/backups \
  .venv/bin/uvicorn app.server.main:app --host 127.0.0.1 --port 8001
```

`PENNY_DATA_DIR` and `PENNY_BACKUP_DIR` point Penny at other folders, so you can try a change
without touching real data. Click **Try with demo data** on the welcome page for a year of made-up
transactions (the same ones every time).

## Where things are

```
app/
  server/        the web layer: receives a request, calls the logic, returns JSON
    main.py        the app, who may use it (the guard), and the page itself
    routes/        one module per part of Penny; each has a `router`
    auth.py        signing in from other devices
    remote.py      sharing Penny over Meshnet or Tailscale
  money/         Penny's own logic about your money, testable without the web layer
    ledger.py      the query for transactions as Penny shows them (TX_SELECT)
    categorize.py  merchant names and categories from keywords
    transfers.py   pairing transfers and card payments between your accounts
    subscriptions.py, budget.py, spending.py, networth.py, categories.py, merchants.py, rules.py
  sources/       where transactions come from
    simplefin.py   the SimpleFIN client
    sync.py        a SimpleFIN sync: fetch, save, then tidy up
    accounts.py    banks that fell behind, dropped accounts, merging
    marks.py       keeping your checkmarks, categories, splits and notes when rows are replaced
    refresh.py     bringing saved transactions up to the current rules at startup
    importer.py, pdf_statements.py   CSV files and PDF statements
  storage/       the database
    db.py          connecting, settings, the defaults Penny adds once
    migrations.py  every change to the database's layout, numbered
    backup.py, demo.py
  mac/           the Mac app's window (desktop.py) and sharing a copy with a friend (share.py)
  errors.py      Invalid: "that can't be done", answered with a 400 and its message
static/
  index.html     every page's HTML; each page is a <section id="view-…">
  js/main.js     starts the page; imports every module below
  js/            shared pieces: util, api, state, router, charts, rows (what every transaction row has)
  js/pages/      one module per page; Settings' parts in pages/settings/
  style.css
tests/           conftest.py has the shared setup: penny_data, client, demo_client, env
docs/            this file and releasing.md
```

The page talks to the server only through the JSON API under `/api`, so anything the page can do,
another client (an iPhone app) could do too.

## Where a change goes

- **A new number or list on a page:** the logic in `app/money/` (a plain function taking `conn`),
  an endpoint in `app/server/routes/` that calls it, and the drawing in that page's
  `static/js/pages/*.js`. When the logic says no, `raise Invalid("why")`; the page shows the message.
- **A new page:** a `<section id="view-name" class="view">` and a link in `#nav` in `index.html`,
  a module in `static/js/pages/`, its name in `VIEWS` and its load function in `loaders` (both in
  `static/js/router.js`), and an import in `static/js/main.js`.
- **A change to the database's layout:** add a function at the end of `MIGRATIONS` in
  `app/storage/migrations.py`, plus a test that opens a database from before it. Never edit a
  migration that's already in a release: your database has run it.
- **Something every sync should do:** `app/sources/sync.py`; if it should also reach transactions
  saved before the change, add it to `refresh_categories` in `app/sources/refresh.py`.

JavaScript modules can read each other's variables but not assign them. To let another page change
one, export a setter next to it (`setTxFilters` in `pages/transactions.js` is an example).

## Check a change

```bash
uv pip install --python .venv -r requirements-dev.txt   # once
.venv/bin/ruff check .   # mistakes like a name that isn't defined, and import order
.venv/bin/pytest
```

GitHub runs both on every push (`.github/workflows/check.yml`); a red X next to a commit means
one failed. There are no automated tests for the page's JavaScript, so click through what you
changed in a browser, with the console open, before pushing.

Dependencies are pinned to exact versions in `requirements*.txt`, so every install matches what was tested.

## Commits

- One change per commit, with a message that says what changed and why. Small commits are easy to
  review, and easy to undo on their own.
- A change people will notice gets a line under **Unreleased** in `CHANGELOG.md`, in the same commit.
  That section becomes the next release's notes.
- Keep `master` working: run the checks before pushing.

## Toward an iPhone app

Phones can already use Penny in Safari over Meshnet or Tailscale, signed in with a passcode
(**Settings → Use Penny on your iPhone**; see `app/server/remote.py` and `auth.py`). A native app
(SwiftUI) could call the same endpoints: `/api/accounts`, `/api/subscriptions`, `/api/spending/*`
and `/api/transactions`, with the same sign-in.
