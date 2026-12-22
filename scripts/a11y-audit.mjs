// Accessibility audit: axe-core (WCAG 2.1 A/AA) on every Ripple screen, in the
// preview build (the real resolvers against the in-memory Jira).
//
//   cd static/ui && npx vite build --mode preview --outDir preview-build
//   (cd preview-build && python3 -m http.server 8124) &
//   npm i --no-save playwright @axe-core/playwright && npx playwright install chromium
//   node scripts/a11y-audit.mjs http://127.0.0.1:8124/
//
// Prints each violation with the screen it was found on, or "no violations".

import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
const base = process.argv[2];
const pages = [
  ["issue", { surface: "issue", issue: "PLAT-1" }],
  ["issue-late", { surface: "issue", issue: "PAY-1", slip: 1 }],
  ["issue-dark", { surface: "issue", issue: "PAY-1", slip: 1, theme: "dark" }],
  ["modal", { surface: "modal", issue: "PLAT-1" }],
  ["project", { surface: "project", project: "APP", slip: 1 }],
  ["global", { surface: "global", slip: 1 }],
  ["admin", { surface: "admin" }],
  ["gadget", { surface: "gadget", project: "APP", slip: 1 }],
  ["gadget-edit", { surface: "gadget-edit", project: "APP" }],
];
const browser = await chromium.launch();
const all = {};
for (const [name, q] of pages) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: q.theme === "dark" ? "dark" : "light" });
  const page = await ctx.newPage();
  await page.goto(`${base}index.html?${new URLSearchParams({ today: "2027-01-04", latency: "0", ...Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)])) })}`);
  await page.waitForTimeout(1500);
  await page.waitForFunction(() => !document.querySelector("[aria-busy=\"true\"]"), null, { timeout: 20000 }).catch(() => {});
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  for (const v of r.violations) {
    const k = `${v.id} (${v.impact})`;
    all[k] = all[k] || { help: v.help, where: [] };
    all[k].where.push(`${name}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ") + " | " + (n.failureSummary || "").split("\n")[1]).join(" ;; ")}`);
  }
  await ctx.close();
}
await browser.close();
for (const [k, v] of Object.entries(all)) { console.log(`== ${k}: ${v.help}`); for (const w of v.where) console.log("   " + w.slice(0, 400)); }
if (!Object.keys(all).length) console.log("no violations");
