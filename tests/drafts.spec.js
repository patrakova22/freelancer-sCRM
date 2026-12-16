import { test, expect } from "./helpers/app.js";
import { local, cloud, db, client, order, openClient, newClient, newOrder, fillOrder, saveOrder, addLink } from "./helpers/crm.js";

test("client draft restores fields and operation ID after reload and clears on save", async ({ page, app }) => {
  await local(app, page);
  await newClient(page);
  await page.locator("#client-name").fill("Студия");
  await page.locator("#client-contact").fill("@studio");
  await page.locator("#client-source").selectOption("exchange");
  await page.locator('[data-kind="company"]').click();
  const requestId = await page.locator("#client-form").getAttribute("data-request-id");
  await page.reload();
  await newClient(page);
  await expect(page.locator("#client-name")).toHaveValue("Студия");
  await expect(page.locator("#client-contact")).toHaveValue("@studio");
  await expect(page.locator("#client-source")).toHaveValue("exchange");
  await expect(page.locator("#client-form")).toHaveAttribute("data-kind", "company");
  await expect(page.locator("#client-form")).toHaveAttribute("data-request-id", requestId);
  await page.locator("#client-submit").click();
  await expect(page.locator("#client-dialog")).toBeHidden();
  expect((await db(page)).clients[0].id).toBe(requestId);
  expect(await page.evaluate(() => localStorage.getItem("fcrm-draft-client-alice"))).toBeNull();
});

test("order draft retains fields, stage, links and request ID across reload and clears on save", async ({ page, app }) => {
  await local(app, page, { clients: [client()] });
  await newOrder(page); await fillOrder(page);
  await page.locator("#order-note").fill("Два круга правок");
  await page.locator('[data-stage="negotiation"]').click();
  await addLink(page);
  const before = await page.evaluate(() => JSON.parse(localStorage.getItem("fcrm-draft-order-alice")));
  await page.reload(); await newOrder(page);
  await expect(page.locator("#order-title")).toHaveValue("Дизайн");
  await expect(page.locator("#order-amount")).toHaveValue("12 500 ₽");
  await expect(page.locator("#order-note")).toHaveValue("Два круга правок");
  await expect(page.locator('[data-stage="negotiation"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#form-atts .att")).toHaveCount(1);
  await saveOrder(page);
  expect((await db(page)).orders[0]).toMatchObject({ request_id: before.requestId, attachments: before.attachments });
  expect(await page.evaluate(() => localStorage.getItem("fcrm-draft-order-alice"))).toBeNull();
});

test("creating a client inside a draft order preserves the order and selects the new client", async ({ page, app }) => {
  await local(app, page, { clients: [client()] });
  await newOrder(page); await fillOrder(page);
  await page.locator("#order-client").selectOption("__new");
  await page.locator("#client-name").fill("Второй клиент");
  await page.locator("#client-submit").click();
  await expect(page.locator("#order-dialog")).toBeVisible();
  await expect(page.locator("#order-title")).toHaveValue("Дизайн");
  const second = (await db(page)).clients.find(c => c.name === "Второй клиент");
  await expect(page.locator("#order-client")).toHaveValue(second.id);
  await saveOrder(page);
  expect((await db(page)).orders[0].client_id).toBe(second.id);
});

test("cancelling and creating a new client both keep the existing order editor and attachments", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [order()] });
  await openClient(page);
  await page.locator("#client-orders [data-edit]").click();
  await page.locator("#order-title").fill("Новая версия");
  await addLink(page);
  await page.locator("#order-client").selectOption("__new");
  await page.locator('#client-dialog [data-action="close"]').click();
  await expect(page.locator("#order-client")).toHaveValue("client-a");
  await expect(page.locator("#order-title")).toHaveValue("Новая версия");
  await page.locator("#order-client").selectOption("__new");
  await page.locator("#client-name").fill("Второй клиент");
  await page.locator("#client-submit").click();
  await expect(page.locator("#client-dialog")).toBeHidden();
  const second = (await db(page)).clients.find(c => c.name === "Второй клиент");
  await expect(page.locator("#order-client")).toHaveValue(second.id);
  await expect(page.locator("#order-dialog-title")).toHaveText("Изменить заказ");
  await expect(page.locator("#form-atts .att")).toHaveCount(1);
  await saveOrder(page);
  const { orders } = await db(page);
  expect(orders).toHaveLength(1);
  expect(orders[0]).toMatchObject({ id: "order-a", client_id: second.id, title: "Новая версия", source: "chat" });
  expect(orders[0].attachments).toHaveLength(1);
});

test("explicit cancellation discards a new draft and restores an existing draft before edits", async ({ page, app }) => {
  await local(app, page, { clients: [client()] });
  await newOrder(page); await fillOrder(page);
  await page.locator('#order-dialog [data-action="close"]').click();
  expect(await page.evaluate(() => localStorage.getItem("fcrm-draft-order-alice"))).toBeNull();
  await newOrder(page); await fillOrder(page, { title: "Исходный черновик" });
  await page.reload(); await newOrder(page);
  await page.locator("#order-title").fill("Отменяемое изменение");
  await page.keyboard.press("Escape");
  await expect(page.locator("#order-dialog")).toBeHidden();
  await newOrder(page);
  await expect(page.locator("#order-title")).toHaveValue("Исходный черновик");
});

test("corrupted or unsupported drafts do not prevent creating orders", async ({ page, app }) => {
  await local(app, page, { clients: [client()] }, { storage: {
    "fcrm-draft-order-alice": "{broken", "fcrm-draft-client-alice": JSON.stringify({ version: 99, name: "Недопустимый" })
  } });
  await newOrder(page);
  await expect(page.locator("#order-title")).toHaveValue("");
  await page.locator("#order-client").selectOption("__new");
  await expect(page.locator("#client-name")).toHaveValue("");
});

test("cloud draft restores text and warns that pending files must be attached again", async ({ page, app }) => {
  await cloud(app, page, { clients: [client()] });
  await newOrder(page); await fillOrder(page);
  await page.locator("#file-input").setInputFiles({ name: "brief.txt", mimeType: "text/plain", buffer: Buffer.from("brief") });
  await expect(page.locator("#form-atts .att")).toHaveCount(1);
  const draft = await page.evaluate(() => JSON.parse(localStorage.getItem("fcrm-draft-order-alice")));
  expect(draft.pendingFiles).toEqual(["brief.txt"]);
  expect(draft.attachments).toEqual([]);
  await page.reload(); await newOrder(page);
  await expect(page.locator("#order-title")).toHaveValue("Дизайн");
  await expect(page.locator("#order-draft-note")).toContainText("Добавьте файлы повторно: brief.txt");
  await expect(page.locator("#form-atts .att")).toHaveCount(0);
});

test("storage quota failure keeps the form editable and allows a later successful retry", async ({ page, app }) => {
  await local(app, page, { clients: [client()] });
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith("fcrm-") && window.rejectStorage) throw new DOMException("Quota exceeded", "QuotaExceededError");
      return original.call(this, key, value);
    };
    window.rejectStorage = true;
  });
  await newOrder(page); await fillOrder(page);
  await expect(page.locator("#order-draft-note")).toContainText("Не удалось сохранить черновик");
  await page.locator("#order-submit").click();
  await expect(page.locator("#order-error")).toBeVisible();
  expect((await db(page)).orders).toHaveLength(0);
  await expect(page.locator("#order-title")).toHaveValue("Дизайн");
  await page.evaluate(() => { window.rejectStorage = false; });
  await saveOrder(page);
  expect((await db(page)).orders).toHaveLength(1);
});
