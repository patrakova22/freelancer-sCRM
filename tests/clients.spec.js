import { test, expect } from "./helpers/app.js";
import { local, db, client, order, nav, newClient, openClient } from "./helpers/crm.js";

test("empty CRM guides through creating a client before the first order", async ({ page, app }) => {
  await local(app, page);
  await expect(page.locator("#today-empty")).toContainText("Добавьте первый заказ");
  await page.locator("#fab").click();
  await page.locator("#client-submit").click();
  await expect(page.locator("#name-error")).toHaveText("Введите имя клиента.");
  expect((await db(page)).clients).toEqual([]);
  await page.locator("#client-name").fill("  Студия А  ");
  await page.locator('[data-kind="company"]').click();
  await page.locator("#client-source").selectOption("referral");
  await page.locator("#client-contact").fill("  @studio  ");
  await page.locator("#client-note").fill("  Рекомендация Анны  ");
  await page.locator("#client-submit").click();
  await expect(page.locator("#order-dialog")).toBeVisible();
  const saved = await db(page);
  expect(saved.clients).toHaveLength(1);
  expect(saved.clients[0]).toMatchObject({ name: "Студия А", kind: "company", source: "referral", contact: "@studio", note: "Рекомендация Анны" });
  await expect(page.locator("#order-client")).toHaveValue(saved.clients[0].id);
  expect(saved.events.filter(e => e.type === "client_created")).toHaveLength(1);
});

test("client search matches name and contact, ignores case, and persists the list view", async ({ page, app }) => {
  await local(app, page, { clients: [client(), client({ id: "client-b", name: "Борис", contact: "@BORIS" })] });
  await nav(page, "clients");
  await page.locator('[data-cmode="list"]').click();
  for (const [query, name] of [["АННА", "Анна"], ["@boris", "Борис"]]) {
    await page.locator("#client-search").fill(query);
    await expect(page.locator("#client-list [data-open-client]")).toHaveCount(1);
    await expect(page.locator("#client-list")).toContainText(name);
  }
  await page.locator("#client-search").fill("нет такого");
  await expect(page.locator("#client-list")).toHaveText("Никого не нашли.");
  await page.reload();
  await nav(page, "clients");
  await expect(page.locator('[data-cmode="list"]')).toHaveAttribute("aria-pressed", "true");
});

test("client totals exclude negotiations from expected money and include prepayment", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [
    order({ id: "talk", status: "negotiation", amount: 90000 }),
    order({ id: "work", amount: 3000 }),
    order({ id: "prepaid", amount: 2000, paid_at: "2026-12-08T12:00:00Z", paid_on: "2026-12-08" })
  ] });
  await openClient(page);
  await expect(page.locator(".c-stats dd")).toHaveText(["3", "2 000 ₽", "3 000 ₽"]);
  await page.getByRole("button", { name: "Назад к клиентам" }).click();
  await expect(page.locator("#client-list")).toContainText("3 активных");
});

test("client, order and note text are rendered literally rather than interpreted as HTML", async ({ page, app }) => {
  const payload = '<img src=x onerror="window.injected=true">';
  await local(app, page, { clients: [client({ name: payload, contact: payload, note: payload })], orders: [order({ title: payload, note: payload })] });
  await openClient(page);
  await expect(page.locator("#h-client")).toHaveText(payload);
  await expect(page.locator("#client-orders .o-title")).toHaveText(payload);
  await expect(page.locator("#client-orders .o-note")).toHaveText(payload);
  expect(await page.evaluate(() => window.injected)).toBeUndefined();
  await expect(page.locator("#client-hero img, #client-orders img")).toHaveCount(0);
});

test("local accounts cannot see each other's clients, orders, events or drafts", async ({ page, app }) => {
  await local(app, page, {
    clients: [client(), client({ id: "bob-client", owner_id: "bob", name: "Секрет Боба" })],
    orders: [order({ owner_id: "bob", client_id: "bob-client", title: "Секретный заказ" })],
    events: [{ id: "bob-event", owner_id: "bob", type: "app_opened", local_day: "2026-01-01", created_at: "2026-01-01T10:00:00Z" }]
  }, { storage: { "fcrm-draft-client-bob": JSON.stringify({ version: 1, name: "Черновик Боба" }) } });
  await nav(page, "clients");
  await page.locator('[data-cmode="list"]').click();
  await expect(page.locator("#client-list [data-open-client]")).toHaveCount(1);
  await expect(page.locator("#client-list")).not.toContainText("Секрет");
  await nav(page, "metrics");
  await expect(page.locator('[data-metric="orders"] .num')).toHaveText("0");
  await expect(page.locator('[data-metric="days"] .num')).toHaveText("1");
  await newClient(page);
  await expect(page.locator("#client-name")).toHaveValue("");
});
