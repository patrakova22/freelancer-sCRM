import { test, expect } from "./helpers/app.js";
import { local, db, client, order, today, now, newOrder, fillOrder, saveOrder, nav, openClient } from "./helpers/crm.js";

test("order validates required fields and integer amount boundaries before saving", async ({ page, app }) => {
  await local(app, page, { clients: [client()] });
  await newOrder(page);
  await page.locator("#order-due").fill("");
  await page.locator("#order-payment").fill("");
  await page.locator("#order-submit").click();
  for (const id of ["title", "amount", "due", "payment"]) await expect(page.locator(`#${id}-error`)).toBeVisible();
  await fillOrder(page);
  for (const amount of ["0", "-1", "1,50", "100000000", "abc"]) {
    await page.locator("#order-amount").fill(amount);
    await page.locator("#order-submit").click();
    await expect(page.locator("#amount-error")).toContainText("целое число");
    expect((await db(page)).orders).toHaveLength(0);
  }
  await page.locator("#order-amount").fill("99 999 999 ₽");
  await saveOrder(page);
  expect((await db(page)).orders[0].amount).toBe(99999999);
});

test("legacy drafts and edits accept whole rubles with zero kopecks", async ({ page, app }) => {
  const draft = { version: 1, title: "Макет", amount: "10 000,00 ₽", due: today, payment: today, clientId: "client-a" };
  await local(app, page, { clients: [client()] }, { storage: { "fcrm-draft-order-alice": JSON.stringify(draft) } });
  await newOrder(page);
  await expect(page.locator("#order-amount")).toHaveValue(draft.amount);
  await saveOrder(page);
  expect((await db(page)).orders[0].amount).toBe(10000);
  await page.locator("#client-orders [data-edit]").click();
  await page.locator("#order-amount").fill("12500.00");
  await saveOrder(page);
  expect((await db(page)).orders.map(row => row.amount)).toEqual([12500]);
});

test("order moves through negotiation, work, delivery and payment with one event per action", async ({ page, app }) => {
  await local(app, page, { clients: [client()] });
  await newOrder(page); await fillOrder(page);
  await page.locator('[data-stage="negotiation"]').click();
  await saveOrder(page);
  await expect(page.locator("#client-orders .o-kind")).toHaveText("Переговоры");
  for (const [action, stage] of [["start", "В работе"], ["deliver", "Ждем оплату"], ["pay", "Завершено"]]) {
    await page.locator(`#client-orders [data-${action}]`).click();
    await page.locator("#confirm-submit").click();
    await expect(page.locator("#confirm-dialog")).toBeHidden();
    await expect(page.locator("#client-orders .o-kind")).toHaveText(stage);
  }
  await expect(page.locator("#client-orders .ask")).toHaveCount(0);
  const saved = await db(page);
  expect(saved.orders[0]).toMatchObject({ amount: 12500, status: "active", delivered_on: today, paid_on: today });
  expect(saved.events.filter(e => e.order_id).map(e => e.type)).toEqual(["order_created", "order_started", "order_delivered", "payment_marked"]);
  await nav(page, "clients");
  await expect(page.locator("#stage-done .fc")).toHaveCount(1);
  await page.reload();
  await nav(page, "clients");
  await expect(page.locator("#stage-done .fc")).toHaveCount(1);
});

test("cancelling a confirmation leaves the order and journal unchanged", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [order()] });
  await openClient(page);
  await page.locator("#client-orders [data-deliver]").click();
  await page.getByRole("button", { name: "Пока нет" }).click();
  expect((await db(page)).orders[0].delivered_at).toBeNull();
  expect((await db(page)).events.filter(e => e.order_id)).toEqual([]);
});

test("prepayment stays in work, blocks negotiation, and can be unmarked before returning to negotiation", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [order()] });
  await openClient(page);
  await page.locator("#client-orders [data-edit]").click();
  await page.locator("#order-paid").check();
  await page.locator('[data-stage="negotiation"]').click();
  await expect(page.locator("#order-error")).toContainText("Нельзя вернуть заказ");
  await expect(page.locator('[data-stage="active"]')).toHaveAttribute("aria-pressed", "true");
  await saveOrder(page);
  await expect(page.locator("#client-orders .o-kind")).toHaveText("В работе");
  await expect(page.locator("#client-orders")).toContainText("Предоплата");
  await expect(page.locator("#client-orders [data-deliver]")).toBeVisible();
  await page.locator("#client-orders [data-edit]").click();
  await page.locator("#order-paid").uncheck();
  await page.locator('[data-stage="negotiation"]').click();
  await saveOrder(page);
  expect((await db(page)).orders[0]).toMatchObject({ status: "negotiation", paid_at: null, paid_on: null });
  expect((await db(page)).events.filter(e => e.type === "payment_unmarked")).toHaveLength(1);
});

test("editing a completed order preserves original actual dates; removing marks clears both dates", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [order({ delivered_at: "2026-12-01T10:00:00Z", delivered_on: "2026-12-01", paid_at: "2026-12-02T10:00:00Z", paid_on: "2026-12-02" })] });
  await openClient(page);
  await page.locator("#client-orders [data-edit]").click();
  await page.locator("#order-title").fill("Новое название");
  await saveOrder(page);
  expect((await db(page)).orders[0]).toMatchObject({ title: "Новое название", delivered_on: "2026-12-01", paid_on: "2026-12-02" });
  await page.locator("#client-orders [data-edit]").click();
  await page.locator("#order-delivered").uncheck();
  await page.locator("#order-paid").uncheck();
  await saveOrder(page);
  expect((await db(page)).orders[0]).toMatchObject({ delivered_at: null, delivered_on: null, paid_at: null, paid_on: null });
  expect((await db(page)).events.filter(e => e.type.endsWith("unmarked")).map(e => e.type)).toEqual(["delivery_unmarked", "payment_unmarked"]);
});

test("calendar deduplicates coincident dates, includes completed orders, excludes negotiations", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [
    order(), order({ id: "talk", title: "Переговоры", status: "negotiation" }),
    order({ id: "done", title: "Готово", delivered_at: now, delivered_on: today, paid_at: now, paid_on: today })
  ] });
  await expect(page.locator("#agenda .order")).toHaveCount(2);
  await expect(page.locator("#agenda .o-kind")).toHaveText(["В работе", "Завершено"]);
  await page.locator('#view-today [data-week="1"]').click();
  await expect(page.locator("#week [data-day]").first()).toHaveAttribute("data-day", "2026-12-14");
  await expect(page.locator("#agenda")).toContainText("свободно");
  await page.locator('#view-today [data-week="-1"]').click();
  await expect(page.locator(`#week [data-day="${today}"]`)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#agenda .order")).toHaveCount(2);
});

test("quick dates and the selected future calendar day work across a year boundary", async ({ page, app }) => {
  await local(app, page, { clients: [client()] }, { now: "2026-12-31T12:00:00Z" });
  await page.locator('#week [data-day="2027-01-02"]').click();
  await newOrder(page);
  await expect(page.locator("#order-due")).toHaveValue("2027-01-02");
  await expect(page.locator("#order-payment")).toHaveValue("2027-01-04");
  await page.locator('[data-quick="due"]').getByRole("button", { name: "Завтра", exact: true }).click();
  await expect(page.locator("#order-due")).toHaveValue("2027-01-01");
  await page.locator('[data-quick="payment"]').getByRole("button", { name: "Через 2 недели" }).click();
  await expect(page.locator("#order-payment")).toHaveValue("2027-01-14");
});

test("legacy negotiation records with payment or delivery are displayed by actual marks", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [
    order({ id: "prepaid", status: "negotiation", paid_at: now, paid_on: today }),
    order({ id: "delivered", status: "negotiation", delivered_at: now, delivered_on: today })
  ] });
  await nav(page, "clients");
  await expect(page.locator("#stage-talk .fc")).toHaveCount(0);
  await expect(page.locator("#stage-work [data-deliver]")).toHaveCount(1);
  await expect(page.locator("#stage-wait [data-pay]")).toHaveCount(1);
});
