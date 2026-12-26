# Changelog

What changed in each version of Penny. Add a line under **Unreleased** with each change people will notice;
a release turns that section into the release notes (see docs/releasing.md).

## Unreleased

## 1.6.1 (2026-12-25)

- **Scrolling works on older macOS again:** in 1.6, pages could refuse to scroll on macOS versions before 27. Those Macs get the bounce at the top and bottom of the page back; macOS 27 and later still don't bounce.

## 1.6 (2026-12-25)

**Updates**

- **Update now:** when a new version is out, one click backs up your data, downloads and checks the new version, and restarts Penny as it. No more dragging it into Applications, and macOS no longer asks whether to open it.

**Looks**

- **Arrow keys switch pages:** ← and → go to the previous or next tab in the top bar. They still work as usual in fields, menus and tables.
- **No more bouncing:** scrolling past the top or bottom of a page no longer makes the page and the top bar spring back (macOS 13 or later).
- **Donuts in size order:** "Where it went" and "Where it came from" now go from the biggest slice to the smallest, clockwise from the top, matching the lists beside them.
- **A new app icon:** the "penny." wordmark on an espresso tile, for the Dock and for iPhone home screens. If the Dock still shows the old penny drawing, remove Penny from the Dock and drag it back from Applications.
- **A new logo:** "penny." in lowercase with a brown full stop, in place of the circle with a P.
- **New colors:** Espresso, a latte background with a roasted-brown accent (caramel in dark mode). Income is sage and spending caramel in the charts, and they differ in lightness so they're easy to tell apart with colorblindness.
- **A sliding tab bar:** the highlight glides to the tab you pick. It stays still if macOS's Reduce motion is on.
- **No Help link in the top bar:** help is in **Settings → Help**.
- **A plainer dashboard:** the sentence over the tiles ("You kept…" or "You spent more than…") is gone; the tiles show the numbers.
- **Net worth moves up:** its tab now sits right after Dashboard.

**Behind the scenes**

- The code is reorganized so each part of Penny lives in its own files. Nothing you see changes.
- Building the Mac app works again on macOS 27.
- Penny sets up its database once when it starts, instead of on every request, and upgrades it in numbered steps.

## 1.5 (2026-12-17)

- **Describe transactions in your own words:** choose **Add description** in a transaction's menu to give it your own text. It shows above the bank's wording, and search finds it. It's kept through syncs, through pending charges posting, and when accounts are merged.
- **Fewer needless reconnect banners:** accounts that only report a balance, such as Coinbase wallets, no longer set off the "stopped updating" banner unless SimpleFIN reports a problem with them.

## 1.4 (2026-12-11)

- **Disconnected banks are easy to spot:** if a bank stops updating in SimpleFIN, a banner names it, and its balance is marked "as of" its last update. Its pending charges are kept.
- **Reconnecting fills the gap:** the next sync reaches back to where the bank left off (up to 90 days) to bring in what it missed.
- **Reconnected accounts no longer count twice:** a reconnected bank can come back as new accounts, with the old ones still adding to your net worth. Penny now points these out and offers to **Merge** the old account into the new one, keeping its transactions, balance history, checkmarks and categories. If the account is closed, you can hide it instead.
- **See exactly where your data is stored:** **Settings → Your data → Where it's stored** lists each file and folder Penny keeps on your Mac, says what's in each, and has a **Show in Finder** button.

## 1.3 (2026-11-24)

- **Budgets:** the new **Budget** page sets a monthly amount for each spending category and shows what's spent and what's left. It also shows your average monthly income, so you can see how much isn't budgeted yet.
- **Payment-app money counts as income until you sort it:** this changes 1.2, which set aside money from Venmo, Zelle or Cash App as a reimbursement. It now waits at the top of the **Review** page, where you say what it paid back, keep it as income, or mark it as a reimbursement.
- **Split a transaction:** divide one into parts with their own categories, from its ⋯ menu.
- **Hide or delete a subscription:** hidden ones can be restored, and deleted ones can be brought back from the **Rules** page.
- **Making a rule finishes the transaction:** it's marked as checked and leaves the Review page, as if you clicked ✓.

## 1.2 (2026-11-12)

- **Friends paying you back isn't income:** money from Venmo, Zelle or Cash App goes to a new **Reimbursements** category, which counts as neither income nor spending. Give one the category of what it paid back (Dining for a shared dinner) and it lowers that spending instead. If it really is pay, move it to Income.
- **All your rules in one place:** the new **Rules** page lists every name, category rule, description rule, combined merchant and one-off change you've made, with how many transactions each one reaches. Undo any of them from its ⋯ menu. **Worth a look** flags rules that seem to cover two different merchants.
- **Net worth by year or month:** see all of it, one year or one month, and step through with ‹ ›. The change over the period shows beside the title.
- **No more net worth jumps from card payments:** when a payment shows on your card a day or two before it leaves checking, it's no longer counted twice in between.
- **A color for every income source:** up to 20, instead of only the top 6.
- **Fix:** "Transfer from Venmo" and transfers between your own accounts are no longer grouped as one merchant.

## 1.1 (2026-11-07)

- **A new look:** warm, light pages with rounded cards, in light and dark mode. The dashboard opens with a one-line summary of your month, like "You kept $2,237 of the $6,420 you made".
- **Make a rule from any category change:** after you change a purchase's category, apply it to everything from that merchant, or only to purchases whose descriptions contain the words you choose.
- **Rename merchants and subscriptions:** call a merchant whatever you like, or give each of a company's subscriptions its own name (handy when Apple bills you for several things).
- **Add subscriptions and bills yourself:** for ones Penny can't find on its own. They count in your totals and in Coming up.
- **Tidier lists:** each row keeps its category in view and puts everything else in a ⋯ menu.
- **Easier month picking:** choose a month and year from one rounded control on the dashboard.
