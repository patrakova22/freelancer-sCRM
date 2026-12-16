import { test, expect } from "./helpers/app.js";
import { cloud, client, order, calls, newClient, newOrder, fillOrder, saveOrder, openClient, today } from "./helpers/crm.js";

test("failed cloud load shows an actionable banner without leaving a permanent spinner", async ({ page, app }) => {
  await cloud(app, page, {}, { loadError: { message: "Offline" } });
  await expect(page.locator("#global-banner")).toContainText("Не удалось загрузить данные");
  await expect(page.locator("#loading")).toBeHidden();
});

test("lost order response can be retried with the same operation ID and payload", async ({ page, app }) => {
  await cloud(app, page, { clients: [client()] }, { replies: { create_order: [
    { error: { message: "Failed to fetch" } },
    { data: order(), echo: true }
  ] } });
  await newOrder(page); await fillOrder(page);
  await page.locator("#order-note").fill("  Правки  ");
  await page.locator("#order-submit").click();
  await expect(page.locator("#order-error")).toContainText("Данные в форме сохранены");
  await expect(page.locator("#order-submit")).toBeEnabled();
  await saveOrder(page);
  const requests = await calls(page, "create_order");
  expect(requests).toHaveLength(2);
  expect(requests[1].payload).toEqual(requests[0].payload);
  expect(requests[0].payload).toMatchObject({ p_client_id: "client-a", p_title: "Дизайн", p_amount: 12500, p_due_date: today, p_payment_date: "2026-12-11", p_note: "Правки", p_status: "active", p_attachments: [], p_local_day: today });
  expect(requests[0].payload.p_request_id).toMatch(/^[a-f0-9-]{36}$/);
});

test("pending order cannot be submitted twice, and RLS denial keeps fields available for retry", async ({ page, app }) => {
  await cloud(app, page, { clients: [client()] }, { replies: { create_order: [{ delay: 500, error: { code: "42501", message: "row-level security violation" } }] } });
  await newOrder(page); await fillOrder(page);
  await page.locator("#order-submit").click();
  await expect(page.locator("#order-submit")).toBeDisabled();
  await page.locator("#order-form").evaluate(form => form.requestSubmit());
  await expect(page.locator("#order-error")).toHaveText("Нет доступа к этой записи.");
  expect(await calls(page, "create_order")).toHaveLength(1);
  await expect(page.locator("#order-title")).toHaveValue("Дизайн");
});

test("confirmed save survives a failed refresh without asking to resubmit", async ({ page, app }) => {
  await cloud(app, page, { clients: [client()] }, { replies: { create_order: [{ data: order(), echo: true }] } });
  await newOrder(page); await fillOrder(page);
  await page.evaluate(() => { window.authTest.options.loadError = { message: "Offline" }; });
  await saveOrder(page);
  await expect(page.locator("#global-banner")).toContainText("Заказ сохранён. Не удалось обновить список");
  await expect(page.locator("#client-orders .o-title")).toHaveText("Дизайн");
  expect(await calls(page, "create_order")).toHaveLength(1);
  expect(await page.evaluate(() => localStorage.getItem("fcrm-draft-order-alice"))).toBeNull();
});

test("changed retry keeps the draft until the existing order is explicitly updated", async ({ page, app }) => {
  const first = order({ title: "Дизайн", source: "chat", payment_date: "2026-12-11" });
  const changed = { ...first, amount: 15000 };
  await cloud(app, page, { clients: [client()] }, { replies: {
    create_order: [
      { error: { message: "Failed to fetch" } },
      { data: first, rows: { clients: [client()], orders: [first] } }
    ],
    update_order: [{ data: changed, rows: { clients: [client()], orders: [changed] } }]
  } });
  await newOrder(page); await fillOrder(page, { amount: "10000" });
  await page.locator("#order-submit").click();
  await expect(page.locator("#order-error")).toBeVisible();
  await page.locator("#order-amount").fill("15000");
  await page.locator("#order-submit").click();
  await expect(page.locator("#order-error")).toContainText("уже создан на 10 000");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("fcrm-draft-order-alice")).amount)).toBe("15000");
  expect(await calls(page, "update_order")).toHaveLength(0);
  await saveOrder(page);
  const requests = await calls(page, "create_order");
  expect(requests).toHaveLength(2);
  expect(requests[0].payload.p_request_id).toBe(requests[1].payload.p_request_id);
  expect((await calls(page, "update_order"))[0].payload).toMatchObject({ p_order_id: first.id, p_amount: 15000 });
  await expect(page.locator("#client-orders .o-title")).toHaveCount(1);
  expect(await page.evaluate(() => localStorage.getItem("fcrm-draft-order-alice"))).toBeNull();
});

test("an older background load finishing after a write cannot undo the refresh", async ({ page, app }) => {
  await cloud(app, page, { clients: [client()] }, {
    loads: { orders: [{}, { hold: true }] }, replies: { create_order: [{ data: order(), echo: true }] }
  });
  await page.waitForFunction(() => !!window.authTest.releaseLoad);
  await newOrder(page); await fillOrder(page); await saveOrder(page);
  await page.evaluate(() => window.authTest.releaseLoad());
  await openClient(page);
  await expect(page.locator("#client-orders .o-title")).toHaveText("Дизайн");
});

test("an edit preserves payment, delivery and fields changed in another window", async ({ page, app }) => {
  const first = order({ source: "chat" });
  const latest = { ...first, paid_on: today, paid_at: first.updated_at, delivered_at: first.updated_at, delivered_on: today, amount: 35000 };
  const changed = { ...latest, note: "Комментарий" };
  await cloud(app, page, { clients: [client()], orders: [first] }, { replies: {
    update_order: [{ data: changed, rows: { clients: [client()], orders: [changed] } }]
  } });
  await openClient(page);
  await page.locator("#client-orders [data-edit]").click();
  await page.locator("#order-note").fill(changed.note);
  await page.evaluate(row => { window.authTest.options.rows.orders = [row]; }, latest);
  await saveOrder(page);
  expect((await calls(page, "orders.select"))[0].filter).toEqual({ id: first.id, owner_id: first.owner_id });
  expect((await calls(page, "update_order"))[0].payload).toMatchObject({
    p_amount: latest.amount, p_note: changed.note, p_delivered: null, p_paid: null,
    p_status: null, p_source: null, p_attachments: null
  });
});

test("two different edits to the same field leave the form open without writing", async ({ page, app }) => {
  await cloud(app, page, { clients: [client()], orders: [order()] });
  await openClient(page);
  await page.locator("#client-orders [data-edit]").click();
  await page.locator("#order-note").fill("Мои правки");
  // Simulate another tab still committing when this one submits.
  await page.evaluate(() => new Promise(ready => {
    navigator.locks.request("fcrm-order-alice-order-a", () => new Promise(release => {
      window.releaseEdit = release;
      ready();
    }));
  }));
  await page.locator("#order-submit").click();
  await expect(page.locator("#order-submit")).toBeDisabled();
  expect(await calls(page, "orders.select")).toHaveLength(0);
  await page.evaluate(() => {
    const rows = window.authTest.options.rows;
    rows.orders = [{ ...rows.orders[0], note: "Другие правки" }];
    window.releaseEdit();
  });
  await expect(page.locator("#order-error")).toContainText("Заказ изменён в другом окне");
  await expect(page.locator("#order-note")).toHaveValue("Мои правки");
  expect(await calls(page, "update_order")).toHaveLength(0);
});

test("lost client event response retries the event without creating a second client", async ({ page, app }) => {
  const saved = client({ id: "00000000-0000-4000-8000-000000000011", name: "Студия", contact: "", source: "exchange" });
  await cloud(app, page, {}, { replies: {
    "clients.select": [{ data: null }, { data: saved }],
    "clients.insert": [{ data: saved }],
    "events.insert": [{ error: { message: "Lost response" } }, { error: { code: "23505", message: "duplicate event" }, rows: { clients: [saved] } }]
  }, storage: { "fcrm-draft-client-alice": JSON.stringify({ version: 1, requestId: saved.id, name: "Студия" }) } });
  await newClient(page);
  await page.locator("#client-submit").click();
  await expect(page.locator("#client-form-error")).toBeVisible();
  await page.locator("#client-submit").click();
  await expect(page.locator("#client-dialog")).toBeHidden();
  expect(await calls(page, "clients.insert")).toHaveLength(1);
  const events = await calls(page, "events.insert");
  expect(events).toHaveLength(2);
  expect(events[1].payload).toEqual(events[0].payload);
  expect(events[0].payload.values).toMatchObject({ id: saved.id, client_id: saved.id, type: "client_created", local_day: today });
});

test("changed client retry displays the mismatch before updating the first record", async ({ page, app }) => {
  const saved = client({ contact: "", source: "exchange" });
  const changed = { ...saved, name: "Студия" };
  await cloud(app, page, {}, { replies: {
    "clients.select": [{ data: null }, { data: saved }],
    "clients.insert": [{ data: saved }],
    "events.insert": [{ error: { message: "Failed to fetch" } }, { data: null }],
    "clients.update": [{ data: changed, rows: { clients: [changed] } }]
  }, storage: { "fcrm-draft-client-alice": JSON.stringify({ version: 1, requestId: saved.id, name: saved.name }) } });
  await newClient(page);
  await page.locator("#client-submit").click();
  await expect(page.locator("#client-form-error")).toBeVisible();
  await page.locator("#client-name").fill(changed.name);
  await page.locator("#client-submit").click();
  await expect(page.locator("#client-form-error")).toContainText("Клиент уже создан");
  expect(await calls(page, "clients.update")).toHaveLength(0);
  await page.locator("#client-submit").click();
  await expect(page.locator("#h-client")).toHaveText(changed.name);
  expect(await calls(page, "clients.insert")).toHaveLength(1);
  expect((await calls(page, "clients.update"))[0].payload.filter.id).toBe(saved.id);
});

test("client insert collision re-reads the existing row and still records its event", async ({ page, app }) => {
  const saved = client({ id: "00000000-0000-4000-8000-000000000011", contact: "", source: "exchange" });
  await cloud(app, page, {}, { replies: {
    "clients.select": [{ data: null }, { data: saved }],
    "clients.insert": [{ error: { code: "23505", message: "duplicate" } }],
    "events.insert": [{ data: null, rows: { clients: [saved] } }]
  }, storage: { "fcrm-draft-client-alice": JSON.stringify({ version: 1, requestId: saved.id, name: "Анна" }) } });
  await newClient(page); await page.locator("#client-name").fill("Анна");
  await page.locator("#client-submit").click();
  await expect(page.locator("#h-client")).toHaveText("Анна");
  expect(await calls(page, "clients.select")).toHaveLength(2);
  expect(await calls(page, "events.insert")).toHaveLength(1);
});

test("cloud edit and confirmation send the correct RPC parameters and handle mark failure", async ({ page, app }) => {
  await cloud(app, page, { clients: [client()], orders: [order()] }, { replies: {
    update_order: [{ data: order() }], mark_order: [{ error: { message: "order_not_found" } }]
  } });
  await openClient(page);
  await page.locator("#client-orders [data-edit]").click();
  await page.locator("#order-paid").check();
  await page.locator("#order-title").fill("Изменено");
  await saveOrder(page);
  expect((await calls(page, "update_order"))[0].payload).toMatchObject({ p_order_id: "order-a", p_client_id: "client-a", p_title: "Изменено", p_amount: 10000, p_paid: true, p_delivered: null, p_local_day: today });
  await page.locator("#client-orders [data-deliver]").click();
  await page.locator("#confirm-submit").click();
  await expect(page.locator("#confirm-error")).toHaveText("Нет доступа к этой записи.");
  expect((await calls(page, "mark_order"))[0].payload).toEqual({ p_order_id: "order-a", p_kind: "delivered", p_local_day: today });
  await expect(page.locator("#confirm-submit")).toBeEnabled();
});
