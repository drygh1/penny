// Penny's web UI. Plain JS modules that talk to the JSON API in app/routes.
// This file starts the page; every module it imports sets up its own part.
import "./util.js";
import { refreshCategories, refreshLogos } from "./state.js";
import "./api.js";
import { refreshStatus, route } from "./router.js";
import "./charts.js";
import "./pages/dashboard.js";
import "./pages/budget.js";
import "./pages/review.js";
import "./rows.js";
import "./pages/subscriptions.js";
import "./pages/transactions.js";
import "./pages/rules.js";
import "./pages/merchants.js";
import "./pages/accounts.js";
import "./pages/settings/import.js";
import "./pages/settings/categories.js";
import "./pages/settings/data.js";
import "./pages/guide.js";
import { checkForUpdate } from "./pages/settings/updates.js";
import "./pages/settings/sharing.js";
import "./pages/settings/actions.js";

window.addEventListener("hashchange", route);
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", route);

(async () => {
  // Wait for the font (it's bundled, so this is quick) so charts don't draw in a fallback.
  const font = document.fonts?.load('600 13px "Manrope"').catch(() => {});
  await Promise.all([refreshCategories(), refreshStatus(), refreshLogos(), font]);
  route();
  checkForUpdate().catch(() => {});  // offline is fine; it tries again next launch
})();
