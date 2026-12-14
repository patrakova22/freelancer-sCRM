import { test, expect } from "./helpers/app.js";
import { calls, client, cloud, db, local, nav, newOrder, now, openClient, order, saveOrder, today } from "./helpers/crm.js";

const original = order({
  source: "exchange", note: "Лендинг на пять экранов",
  delivered_at: now, delivered_on: today, paid_at: now, paid_on: today,
  attachments: [{ id: "old-link", type: "link", name: "Макет", url: "https://example.test/" }]
});

async function repeatOrder(page, container = "#client-orders") {
  await page.locator(`${container} [data-edit="${original.id}"]`).click();
  await expect(page.locator("#order-dialog-title")).toHaveText("Изменить заказ");
  await page.getByRole("button", { name: "Повторить заказ", exact: true }).click();
  await expect(page.locator("#order-dialog-title")).toHaveText("Повторить заказ");
  await expect(page.locator("#repeat-order-button")).toBeHidden();
  await expect(page.locator("#order-title")).toBeFocused();
}

async function fillNewDates(page) {
  await page.locator("#order-due").fill("2026-12-17");
  await page.locator("#order-payment").fill("2026-12-20");
}

test("repeat opens an editable new order, requires fresh dates, and leaves the original intact", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [original] });
  const before = (await db(page)).orders[0];
  await openClient(page);
  await repeatOrder(page);

  await expect(page.locator("#order-client")).toHaveValue("client-a");
  await expect(page.locator("#order-title")).toHaveValue(original.title);
  await expect(page.locator("#order-amount")).toHaveValue(/10\s000/);
  await expect(page.locator("#order-source")).toHaveValue("chat");
  await expect(page.locator("#order-note")).toHaveValue(original.note);
  await expect(page.locator("#order-due")).toHaveValue("");
  await expect(page.locator("#order-payment")).toHaveValue("");
  await expect(page.locator("#status-group")).toBeHidden();
  await expect(page.locator("#form-atts")).toBeEmpty();
  await page.locator("#order-submit").click();
  await expect(page.locator("#due-error")).toBeVisible();
  await expect(page.locator("#payment-error")).toBeVisible();
  expect((await db(page)).orders).toEqual([before]);

  await fillNewDates(page);
  await page.locator("#order-title").fill("Повторный лендинг");
  await saveOrder(page);
  const saved = await db(page);
  const repeated = saved.orders.find(row => row.id !== original.id);
  expect(saved.orders.find(row => row.id === original.id)).toEqual(before);
  expect(repeated).toMatchObject({
    title: "Повторный лендинг", amount: 10000, client_id: "client-a", source: "chat",
    due_date: "2026-12-17", payment_date: "2026-12-20", status: "active", attachments: [],
    paid_at: null, paid_on: null, delivered_at: null, delivered_on: null
  });
  expect(repeated.request_id).not.toBe(original.request_id);
  expect(saved.events.filter(event => event.order_id).map(event => [event.type, event.order_id]))
    .toEqual([["order_created", repeated.id]]);
  await page.reload();
  await openClient(page);
  await expect(page.locator("#client-orders .o-title")).toHaveText(["Повторный лендинг", original.title]);
});

test("canceling a repeat preserves the normal order draft and writes nothing", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [original] }, { storage: {
    "fcrm-draft-order-alice": JSON.stringify({ version: 1, title: "Другой черновик", clientId: "client-a" })
  } });
  await openClient(page);
  await repeatOrder(page);
  await page.locator("#order-title").fill("Отменённый повтор");
  await page.keyboard.press("Escape");
  await expect(page.locator("#order-dialog")).toBeHidden();
  expect((await db(page)).orders.map(row => row.id)).toEqual([original.id]);
  await newOrder(page);
  await expect(page.locator("#order-title")).toHaveValue("Другой черновик");
});

test("Telegram saves a separate cloud order and retries with the same request ID", async ({ page, app }) => {
  const saved = order({ id: "new-order", due_date: "2026-12-17", payment_date: "2026-12-20" });
  await cloud(app, page, { clients: [client()], orders: [original] }, { telegram: true, replies: {
    create_order: [
      { error: { message: "Failed to fetch" } },
      { data: saved, rows: { clients: [client()], orders: [original, saved] } }
    ]
  } });
  await openClient(page);
  await repeatOrder(page);
  await fillNewDates(page);
  await page.evaluate(() => window.telegramTest.main.click());
  await expect(page.locator("#order-error")).toBeVisible();
  await expect(page.locator("#order-due")).toHaveValue("2026-12-17");
  await page.evaluate(() => window.telegramTest.main.click());
  await expect(page.locator("#order-dialog")).toBeHidden();
  await expect(page.locator("#client-orders .o-title")).toHaveCount(2);

  const requests = await calls(page, "create_order");
  expect(requests).toHaveLength(2);
  expect(requests[0].payload).toMatchObject({
    p_title: original.title, p_note: original.note, p_client_id: original.client_id,
    p_amount: original.amount, p_due_date: saved.due_date, p_payment_date: saved.payment_date,
    p_status: "active", p_attachments: [], p_source: "chat"
  });
  expect(requests[0].payload.p_request_id).not.toBe(original.request_id);
  expect(requests[1].payload).toEqual(requests[0].payload);
  expect(await calls(page, "update_order")).toEqual([]);
});

test("repeat is in the order header on narrow screens and works from Today's agenda and the funnel", async ({ page, app }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await local(app, page, { clients: [client()], orders: [original] });
  await page.locator(`#agenda [data-edit="${original.id}"]`).click();
  const button = page.locator("#repeat-order-button");
  await expect(button).toBeInViewport();
  const header = await button.evaluate((element) => {
    const title = document.querySelector("#order-dialog-title").getBoundingClientRect();
    const button = element.getBoundingClientRect();
    const close = element.nextElementSibling.getBoundingClientRect();
    return { rightOfTitle: button.left >= title.right, beforeClose: button.right <= close.left };
  });
  expect(header).toEqual({ rightOfTitle: true, beforeClose: true });
  await expect(button).toHaveClass(/btn-lime/);
  await page.locator("#order-title").fill("Несохранённая правка");
  await page.locator("#order-amount").fill("12000");
  await page.locator("#order-note").fill("Новые договорённости");
  await page.locator("#order-source").selectOption("referral");
  await fillNewDates(page);
  await button.click();
  await expect(page.locator("#order-title")).toHaveValue("Несохранённая правка");
  await expect(page.locator("#order-amount")).toHaveValue("12000");
  await expect(page.locator("#order-note")).toHaveValue("Новые договорённости");
  await expect(page.locator("#order-source")).toHaveValue("referral");
  await expect(page.locator("#order-due")).toHaveValue("");
  await expect(page.locator("#order-payment")).toHaveValue("");
  await page.keyboard.press("Escape");

  await nav(page, "clients");
  await page.locator('[data-cmode="funnel"]').click();
  await repeatOrder(page, "#funnel");
  await expect(page.locator("#order-title")).toHaveValue(original.title);
  expect((await db(page)).orders.map(row => row.title)).toEqual([original.title]);
});
