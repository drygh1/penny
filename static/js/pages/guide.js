// The getting-started checklist and each page's tip.
import { api } from "../api.js";
import { status } from "../state.js";
import { $ } from "../util.js";

// ---------- getting started ----------
// A checklist on the dashboard until the main steps are done (or it's hidden),
// and one tip at the top of each page until "Got it". The server works out
// which steps are done and remembers what was dismissed.

const GUIDE_STEPS = {
  demo: { title: "Look around with demo data",
          text: "Made-up transactions, so you can see what Penny does before connecting anything." },
  connect: { title: "Connect your bank",
             text: "Through SimpleFIN Bridge, about $15 a year. It takes about 10 minutes.",
             action: `<a class="btn small" href="#settings/connect">Show me how</a>` },
  import: { title: "Bring in older history",
            text: "Your bank's CSV downloads fill in the months before your first sync.",
            action: `<a class="btn small secondary" href="#settings/import-card">Import</a>` },
  categories: { title: "Check your categories",
                text: "Penny guesses from keywords. Fix a few merchants and it remembers for next time.",
                action: `<a class="btn small secondary" href="#merchants">Open Merchants</a>` },
  subscriptions: { title: "Review subscriptions and bills",
                   text: "See what charges you on a schedule, and hide anything that isn't recurring.",
                   action: `<a class="btn small secondary" href="#subscriptions">Open Subscriptions</a>` },
  review: { title: "Check your new transactions",
            text: "New transactions wait on the Review page. Confirm each category with ✓, or pick a better one.",
            action: `<a class="btn small secondary" href="#review">Open Review</a>` },
  phone: { title: "Use Penny on your iPhone",
           text: "Through NordVPN Meshnet or Tailscale, which connect only your own devices.",
           action: `<a class="btn small secondary" href="#settings/share-card">Set it up</a>` },
};

export async function loadGuide(view) {
  if (["dashboard", "review", "subscriptions", "transactions", "merchants", "accounts"].includes(view)) {
    await api("/api/guide/seen", { method: "POST", body: { view } });
  }
  const g = await api("/api/guide");
  document.querySelectorAll("[data-tip]").forEach((tip) => (tip.hidden = g.tips_dismissed.includes(tip.dataset.tip)));
  renderGuide(g);
}

function renderGuide(g) {
  const required = g.steps.filter((s) => !s.optional);
  const el = $("#guide");
  // Setting up happens on the Mac, so the phone doesn't show the checklist.
  el.hidden = status.remote || g.dismissed || required.every((s) => s.done);
  if (el.hidden) return;
  const done = g.steps.filter((s) => s.done).length;
  el.innerHTML = `
    <div class="card-head">
      <h2>Getting started</h2>
      <div class="row"><span class="muted">${done} of ${g.steps.length} done</span>
        <button class="link-btn" data-guide-dismiss>Hide</button></div>
    </div>
    <ol class="guide-steps">${g.steps.map((s, i) => {
      const step = GUIDE_STEPS[s.id];
      return `<li class="${s.done ? "done" : ""}">
        <span class="guide-mark" aria-hidden="true">${s.done ? "✓" : i + 1}</span>
        <div class="guide-text">
          <div class="title">${step.title}${s.optional ? ' <span class="muted">· Optional</span>' : ""}${s.done ? '<span class="sr-only"> (done)</span>' : ""}</div>
          <div class="meta">${step.text}</div>
        </div>
        ${!s.done && step.action ? step.action : ""}
      </li>`;
    }).join("")}</ol>`;
}

document.addEventListener("click", async (e) => {
  const tip = e.target.closest("[data-tip-dismiss]");
  const guideHide = e.target.closest("[data-guide-dismiss]");
  if (tip) {
    tip.closest("[data-tip]").hidden = true;
    await api("/api/guide/dismiss", { method: "POST", body: { view: tip.dataset.tipDismiss } });
  } else if (guideHide) {
    $("#guide").hidden = true;
    await api("/api/guide/dismiss", { method: "POST", body: {} });
  }
});

// Once connected, the connect card shrinks to a status line; the steps stay one click away.
export function showConnectState(expand) {
  $("#connect-state").textContent = status.connected ? "Connected" : "";
  $("#connect-steps").open = expand || !status.connected;
}
