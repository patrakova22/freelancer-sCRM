import { test, expect } from "./helpers/app.js";
import { local, client, order, event, nav, metricRows, now } from "./helpers/crm.js";

test("empty metrics show zeros or dashes without NaN, infinity or fictional source percentages", async ({ page, app }) => {
  await local(app, page);
  await nav(page, "metrics");
  await expect(page.locator('[data-metric="orders"] .num')).toHaveText("0");
  await expect(page.locator('[data-metric="late"] .num')).toHaveText("0");
  await expect(page.locator('[data-metric="delivered"] .num')).toHaveText("—");
  await expect(page.locator(".src-list .pc")).toHaveText(["—", "—", "—", "—"]);
  await expect(page.locator("#view-metrics")).not.toContainText(/NaN|Infinity|undefined/);
});

test("overdue and on-time metrics distinguish negotiations, paid orders and undelivered work", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [
    order({ id: "late", title: "Просрочено", amount: 3000, payment_date: "2026-12-08" }),
    order({ id: "talk", status: "negotiation", payment_date: "2026-01-01" }),
    order({ id: "paid", paid_at: now, paid_on: "2026-12-09", payment_date: "2026-12-01", delivered_at: now, delivered_on: "2026-12-09" }),
    order({ id: "delay", payment_date: "2026-12-10", due_date: "2026-12-01", delivered_at: now, delivered_on: "2026-12-02" })
  ] });
  await nav(page, "metrics");
  await expect(page.locator('[data-metric="late"] .num')).toHaveText("1");
  await expect(page.locator('[data-metric="late"] small')).toHaveText("на 3 000 ₽");
  await expect(page.locator('[data-metric="delivered"] .num')).toHaveText("50%");
  expect(await metricRows(page, "late")).toEqual([["Просрочено", "Анна", "3 000 ₽", "8 дек."]]);
});

test("monthly growth crosses January correctly and active days count unique event dates", async ({ page, app }) => {
  await local(app, page, { clients: [client({ created_at: "2026-12-31T12:00:00Z" }), client({ id: "b", created_at: "2027-01-01T10:00:00Z" })], orders: [
    order({ created_at: "2026-12-31T12:00:00Z" }), order({ id: "b", created_at: "2027-01-01T12:00:00Z" }), order({ id: "c", created_at: "2027-01-02T12:00:00Z" })
  ], events: [event({ local_day: "2027-01-01" }), event({ id: "b", local_day: "2027-01-01" }), event({ id: "c", local_day: "2027-01-02" })] }, { now: "2027-01-02T12:00:00Z" });
  await nav(page, "metrics");
  expect(await metricRows(page, "orders")).toEqual([["январь", "2", "1"], ["декабрь", "1", "1"]]);
  await expect(page.locator('[data-metric="days"] .num')).toHaveText("2");
});

test("expected payments cover exactly seven days including today", async ({ page, app }) => {
  const dates = ["2026-12-08", "2026-12-09", "2026-12-15", "2026-12-16"];
  await local(app, page, { clients: [client()], orders: dates.map((date, i) =>
    order({ id: date, payment_date: date, amount: 10 ** i })) });
  await expect(page.locator("#bento .t-teal .num")).toHaveText(/110\s*₽/);
});

test("tax settings are independent when two accounts use the same device", async ({ page, app }) => {
  await local(app, page, { users: [{ id: "alice", email: "alice@example.test" }, { id: "bob", email: "bob@example.test" }] });
  await page.locator('.nav [data-action="menu"]').click();
  await page.locator("#tax-regime").selectOption("none");
  for (const [id, regime] of [["bob", "npd"], ["alice", "none"]]) {
    await page.evaluate(id => {
      const data = JSON.parse(localStorage.getItem("fcrm-local-v3"));
      localStorage.setItem("fcrm-local-v3", JSON.stringify({ ...data, session: id }));
    }, id);
    await page.reload();
    await page.locator('.nav [data-action="menu"]').click();
    await expect(page.locator("#tax-regime")).toHaveValue(regime);
  }
});

for (const legacy of ["usn6", "none"]) {
  test("legacy tax choice " + legacy + " applies until the account saves its own choice", async ({ page, app }) => {
    await local(app, page, {}, { storage: { "fcrm-tax": legacy } });
    await page.locator('.nav [data-action="menu"]').click();
    await expect(page.locator("#tax-regime")).toHaveValue(legacy);
    await page.locator("#tax-regime").selectOption("npd");
    await page.reload();
    await page.locator('.nav [data-action="menu"]').click();
    await expect(page.locator("#tax-regime")).toHaveValue("npd");
    expect(await page.evaluate(() => localStorage.getItem("fcrm-tax"))).toBe(legacy);
  });
}

test("monthly progress follows the plan while tax uses actual payments and payer kind", async ({ page, app }) => {
  await local(app, page, { clients: [client(), client({ id: "company", kind: "company" })], orders: [
    order({ amount: 10000, payment_date: "2027-01-01", paid_at: now, paid_on: "2026-12-09" }),
    order({ id: "company", client_id: "company", amount: 20000, paid_at: now, paid_on: "2026-12-01" }),
    order({ id: "previous", amount: 90000, paid_at: "2026-11-30T12:00:00Z", paid_on: "2026-11-30" }),
    order({ id: "unpaid", amount: 80000 })
  ] });
  await expect(page.locator("#hero h1")).toHaveText("Получено 110 000 ₽");
  await expect(page.locator("#hero p")).toHaveText("из 190 000 ₽ ожидаемых в этом месяце");
  await expect(page.locator("#hero .hero-ring b")).toHaveText("58%");
  await nav(page, "metrics");
  await expect(page.locator('[data-metric="tax"] .num')).toHaveText("1 600 ₽");
  const rows = await metricRows(page, "tax");
  expect(rows.map(r => [r[3], r[4]])).toEqual([["4%", "400 ₽"], ["6%", "1 200 ₽"]]);
  await page.locator('.nav [data-action="menu"]').click();
  await page.locator("#tax-regime").selectOption("usn6");
  await page.locator('#menu-dialog [data-action="close"]').click();
  await expect(page.locator('[data-metric="tax"] .num')).toHaveText("1 800 ₽");
  await page.reload(); await nav(page, "metrics");
  await expect(page.locator('[data-metric="tax"] .num')).toHaveText("1 800 ₽");
  await page.locator('.nav [data-action="menu"]').click();
  await page.locator("#tax-regime").selectOption("none");
  await page.locator('#menu-dialog [data-action="close"]').click();
  await expect(page.locator('[data-metric="tax"]')).toHaveCount(0);
});

test("legacy order sources migrate from clients and shares total exactly 100 percent", async ({ page, app }) => {
  await local(app, page, { clients: [client({ source: "exchange" }), client({ id: "b", source: "chat" }), client({ id: "c", source: "unknown" })], orders: [
    order({ amount: 100 }), order({ id: "b", client_id: "b", amount: 200 }), order({ id: "c", client_id: "c", amount: 300 })
  ] });
  await nav(page, "metrics");
  await expect(page.locator(".src-list .pc")).toHaveText(["34%", "33%", "0%", "33%"]);
  const rows = await metricRows(page, "sources");
  expect(rows.map(r => r.slice(1))).toEqual([["1", "34%", "100 ₽"], ["1", "33%", "200 ₽"], ["0", "0%", "0 ₽"], ["1", "33%", "300 ₽"]]);
});

test("weekly money groups by planned payment date with overdue only before today", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [
    order({ id: "late", amount: 1000, payment_date: "2026-12-08" }),
    order({ id: "paid", amount: 2000, payment_date: "2026-12-08", paid_at: now, paid_on: "2026-12-09" }),
    order({ id: "today", amount: 3000 }),
    order({ id: "future", amount: 4000, payment_date: "2026-12-10" }),
    order({ id: "talk", amount: 99999, status: "negotiation", payment_date: "2026-12-08" })
  ] });
  await nav(page, "metrics");
  const rows = await metricRows(page, "money");
  expect(rows[1]).toEqual(["8 дек.", "3 000 ₽", "1 000 ₽", "2 000 ₽"]);
  expect(rows[2]).toEqual(["9 дек.", "3 000 ₽", "0 ₽", "0 ₽"]);
  expect(rows[3]).toEqual(["10 дек.", "4 000 ₽", "0 ₽", "0 ₽"]);
  await page.locator('[data-mweek="1"]').click();
  expect((await metricRows(page, "money")).every(row => row.slice(1).every(value => value === "0 ₽"))).toBe(true);
  await expect(page.locator("#money-chart")).not.toContainText(/NaN|Infinity/);
});

test("journal shows latest twenty events but CSV exports all with BOM and escaped quotes/newlines", async ({ page, app }) => {
  const title = 'Макет, "главная"\nВерсия 2';
  await local(app, page, { clients: [client()], orders: [order({ title })], events: Array.from({ length: 25 }, (_, i) => event({ id: `e-${i}`, type: "order_updated", order_id: "order-a", client_id: "client-a", created_at: `2026-12-09T08:${String(i).padStart(2, "0")}:00Z` })) });
  await nav(page, "metrics");
  await page.locator(".event-summary").click();
  await expect(page.locator("#event-log .ev")).toHaveCount(20);
  const pending = page.waitForEvent("download");
  await page.locator('#view-metrics [data-action="export"]').click();
  const download = await pending, chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  const csv = Buffer.concat(chunks).toString();
  expect(download.suggestedFilename()).toBe("events-2026-12-09.csv");
  expect(csv.charCodeAt(0)).toBe(0xfeff);
  expect(csv).toContain('"Дата","Тип события","ID заказа","Название заказа","Клиент"');
  expect(csv.match(/"order-a"/g)).toHaveLength(25);
  expect(csv).toContain('"Макет, ""главная""\nВерсия 2"');
});
