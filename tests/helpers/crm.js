import { expect, alice } from "./app.js";

export const now = "2026-12-09T09:00:00.000Z";
export const today = "2026-12-09";
export const client = (overrides = {}) => ({
  id: "client-a", owner_id: alice.id, name: "Анна", kind: "person", source: "chat",
  contact: "@anna", note: "", created_at: now, ...overrides
});
export const order = (overrides = {}) => ({
  id: "order-a", owner_id: alice.id, client_id: "client-a", request_id: "request-a",
  title: "Лендинг", amount: 10000, due_date: today, payment_date: today,
  note: "", status: "active", attachments: [], delivered_at: null, delivered_on: null,
  paid_at: null, paid_on: null, created_at: now, updated_at: now, ...overrides
});
export const event = (overrides = {}) => ({
  id: "event-a", owner_id: alice.id, client_id: null, order_id: null,
  type: "app_opened", local_day: today, created_at: now, ...overrides
});
export const localData = (rows = {}) => ({
  users: [alice], session: alice.id, clients: [], orders: [], events: [], ...rows
});
export async function local(app, page, rows = {}, options = {}) {
  await app({ local: true, localData: localData(rows), now, ...options });
  await expect(page.locator("#app")).toBeVisible();
}
export async function cloud(app, page, rows = {}, options = {}) {
  await app({ session: { user: alice }, rows, now, ...options });
  await expect(page.locator("#app")).toBeVisible();
}
export const db = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("fcrm-local-v3")));
export const calls = (page, method) => page.evaluate((method) => window.authTest.calls.filter(c => c.method === method), method);
export async function nav(page, view) {
  await page.locator(`.nav [data-view="${view}"]`).click();
  await expect(page.locator(`#view-${view}`)).toBeVisible();
}
export async function openClient(page, id = "client-a") {
  await nav(page, "clients");
  await page.locator('[data-cmode="list"]').click();
  await page.locator(`#client-list [data-open-client="${id}"]`).click();
  await expect(page.locator("#view-client")).toBeVisible();
}
export async function newClient(page) {
  await nav(page, "clients");
  await page.getByRole("button", { name: "Новый клиент", exact: true }).first().click();
  await expect(page.locator("#client-dialog")).toBeVisible();
  await expect(page.locator("#client-name")).toBeFocused();
}
export async function newOrder(page) {
  await page.locator("#fab").click();
  await expect(page.locator("#order-dialog")).toBeVisible();
  // The app moves focus after its dialog animation. Wait for that observable
  // state so a delayed focus does not interrupt typing into another field.
  await expect(page.locator("#order-title")).toBeFocused();
}
export async function fillOrder(page, { title = "Дизайн", amount = "12 500 ₽" } = {}) {
  await page.locator("#order-title").fill(title);
  await page.locator("#order-amount").fill(amount);
  await page.locator("#order-due").fill(today);
  await page.locator("#order-payment").fill("2026-12-11");
}
export async function saveOrder(page) {
  await page.locator("#order-submit").click();
  await expect(page.locator("#order-dialog")).toBeHidden();
}
export async function addLink(page, url = "example.test/design") {
  await page.locator('[data-action="add-link"]').click();
  await page.locator("#link-input").fill(url);
  await page.locator('[data-action="save-link"]').click();
}
export async function metricRows(page, name) {
  await page.locator(`[data-metric="${name}"]`).click();
  const rows = await page.locator("#metric-body tbody tr").evaluateAll(rows => rows.map(row => [...row.cells].map(cell => cell.textContent.replace(/\s/g, " "))));
  await page.locator('#metric-dialog [data-action="close"]').click();
  return rows;
}
