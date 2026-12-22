// Small helpers: finding elements, money, dates, escaping text for HTML.

export const $ = (sel) => document.querySelector(sel);
const fmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export const fmt0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
export const money = (n) => fmt.format(n);
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
// Charts draw text on a canvas, so they need the page's font named outright.
if (window.Chart) Chart.defaults.font.family = '"Manrope", system-ui, -apple-system, sans-serif';
export const monthLabel = (ym, style = "short") => {
  const [y, m] = ym.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-US", { month: style, year: style === "long" ? "numeric" : "2-digit" });
};
export const dayLabel = (iso, withYear = false) => {
  const d = new Date(iso + "T12:00:00");
  const opts = { month: "short", day: "numeric" };
  if (withYear || d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
  return d.toLocaleDateString("en-US", opts);
};
// "Nov 21, 2023 to Oct 1, 2026". The year is left off only when both ends are this year.
export const rangeLabel = (first, last) => {
  const thisYear = String(new Date().getFullYear());
  const withYear = !(first.startsWith(thisYear) && last.startsWith(thisYear));
  return `${dayLabel(first, withYear)} to ${dayLabel(last, withYear)}`;
};
export const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export const thisMonth = () => isoDay(new Date()).slice(0, 7);
