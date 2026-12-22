// What every page shares: Penny's status, the categories and their colors, merchant pictures.
import { api } from "./api.js";
import { css, esc } from "./util.js";

// Each category keeps the same color everywhere. The server gives each of up to 20
// categories its own colorblind-checked color slot; any beyond that share a neutral gray.
// Slot order is also the donut's slice order, which keeps neighbors distinct.
export const OTHER_LABEL = "Everything else";
export const categoryNames = () => categories.map((c) => c.name);
const slotOf = (cat) => categories.find((c) => c.name === cat)?.color_slot ?? null;
export const colorVar = (cat) => {
  const slot = slotOf(cat);
  return slot ? `var(--series-${slot})` : "var(--series-other)";
};
export const colorValue = (cat) => css(colorVar(cat).slice(4, -1));
export const dot = (cat) => `<span class="dot" style="background:${colorVar(cat)}" aria-hidden="true"></span>`;

export let status = {};
export let categories = [];  // [{name, color_slot, locked, transactions}]
export let logos = {};  // merchant -> picture version, for merchants that have a picture
export function setStatus(s) { status = s; }
export const charts = {};

export async function refreshLogos() {
  logos = await api("/api/merchant-logos");
}

// A merchant's picture if one was uploaded, otherwise its first letter.
export function avatar(merchant, name, cls = "avatar") {
  if (merchant && logos[merchant]) {
    const src = `/api/merchant-logo?merchant=${encodeURIComponent(merchant)}&v=${logos[merchant]}`;
    return `<div class="${cls}" aria-hidden="true"><img src="${src}" alt=""></div>`;
  }
  return `<div class="${cls}" aria-hidden="true">${esc((name || "?").charAt(0).toUpperCase())}</div>`;
}

// ---------- categories (in Settings) ----------

export async function refreshCategories() {
  categories = await api("/api/categories");
}
