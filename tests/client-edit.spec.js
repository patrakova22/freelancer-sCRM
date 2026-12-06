import { test, expect } from "./helpers/app.js";
import { local, cloud, db, client, order, calls, openClient, newClient, newOrder, nav } from "./helpers/crm.js";

async function editClient(page) {
  await page.getByRole("button", { name: "Изменить клиента", exact: true }).click();
  await expect(page.locator("#client-dialog-title")).toHaveText("Изменить клиента");
  await expect(page.locator("#client-name")).toBeFocused();
}
async function saveClient(page) {
  await page.locator("#client-submit").click();
  await expect(page.locator("#client-dialog")).toBeHidden();
}

test("editing a client preserves identity, orders, source, payer kind and the new-client draft", async ({ page, app }) => {
  const original = client({ kind: "company", source: "referral", note: "Старая заметка", created_at: "2026-01-01T10:00:00Z" });
  const draft = JSON.stringify({ version: 1, name: "Новый клиент в черновике", requestId: "draft-operation", contact: "@draft" });
  await local(app, page, { clients: [original], orders: [order({ source: "chat" })] }, { storage: { "fcrm-draft-client-alice": draft } });
  await openClient(page); await editClient(page);
  await expect(page.locator("#client-name")).toHaveValue("Анна");
  await expect(page.locator("#client-contact")).toHaveValue("@anna");
  await expect(page.locator("#client-note")).toHaveValue("Старая заметка");
  await expect(page.locator("#client-kind-field")).toBeHidden();
  await expect(page.locator("#client-source-field")).toBeHidden();
  await page.locator("#client-name").fill("  Анна Петрова  ");
  await page.locator("#client-contact").fill("  @new_contact  ");
  await page.locator("#client-note").fill("  Новая заметка  ");
  await saveClient(page);
  await expect(page.locator("#h-client")).toHaveText("Анна Петрова");
  await expect(page.locator("#client-hero")).toContainText("@new_contact");
  await expect(page.locator("#client-hero .note")).toHaveText("Новая заметка");
  const saved = await db(page);
  expect(saved.clients).toEqual([{ ...original, name: "Анна Петрова", contact: "@new_contact", note: "Новая заметка" }]);
  expect(saved.orders).toEqual([order({ source: "chat" })]);
  expect(saved.events.filter(e => e.type === "client_created")).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem("fcrm-draft-client-alice"))).toBe(draft);
  await page.reload(); await openClient(page);
  await expect(page.locator("#h-client")).toHaveText("Анна Петрова");
  await newOrder(page);
  await expect(page.locator('#order-client option[value="client-a"]')).toHaveText("Анна Петрова");
  await page.locator('#order-dialog [data-action="close"]').click();
  await nav(page, "clients");
  await page.locator("#client-search").fill("@new_contact");
  await expect(page.locator("#client-list [data-open-client]")).toHaveCount(1);
  await expect(page.locator("#client-list")).toContainText("Анна Петрова");
});

test("editing validates a nonblank name and lets users clear optional contact and note", async ({ page, app }) => {
  await local(app, page, { clients: [client({ note: "Заметка" })] });
  await openClient(page); await editClient(page);
  await page.locator("#client-name").fill("   ");
  await page.locator("#client-submit").click();
  await expect(page.locator("#name-error")).toHaveText("Введите имя клиента.");
  expect((await db(page)).clients[0].name).toBe("Анна");
  await page.locator("#client-name").fill("Новое имя");
  await page.locator("#client-contact").fill(" ");
  await page.locator("#client-note").fill("");
  await saveClient(page);
  expect((await db(page)).clients[0]).toMatchObject({ name: "Новое имя", contact: null, note: null });
  await expect(page.locator("#client-hero .note")).toHaveCount(0);
  await expect(page.locator("#client-hero")).not.toContainText("@anna");
});

test("closing or cancelling an edit discards changes and never overwrites the creation draft", async ({ page, app }) => {
  const draft = JSON.stringify({ version: 1, requestId: "draft-id", name: "Черновик", kind: "company", source: "exchange" });
  await local(app, page, { clients: [client()] }, { storage: { "fcrm-draft-client-alice": draft } });
  await openClient(page);
  for (const dismiss of ["close", "escape"]) {
    await editClient(page);
    await expect(page.locator("#client-name")).toHaveValue("Анна");
    await page.locator("#client-name").fill("Не сохранять");
    if (dismiss === "close") await page.locator('#client-dialog [data-action="close"]').click();
    else await page.keyboard.press("Escape");
    await expect(page.locator("#client-dialog")).toBeHidden();
    expect((await db(page)).clients[0].name).toBe("Анна");
    expect(await page.evaluate(() => localStorage.getItem("fcrm-draft-client-alice"))).toBe(draft);
  }
  await newClient(page);
  await expect(page.locator("#client-dialog-title")).toHaveText("Новый клиент");
  await expect(page.locator("#client-name")).toHaveValue("Черновик");
  await expect(page.locator("#client-source")).toBeEnabled();
  await expect(page.locator("#client-source")).toHaveValue("exchange");
  await expect(page.locator('button[data-kind="company"]')).toBeVisible();
  await expect(page.locator('button[data-kind="company"]')).toBeEnabled();
});

test("cloud edit retries the same row, prevents duplicate submission and updates only the requested fields", async ({ page, app }) => {
  const saved = client({ name: "Студия", contact: null, note: "Новая заметка", kind: "company", source: "referral" });
  await cloud(app, page, { clients: [client({ kind: "company", source: "referral" })] }, { replies: {
    "clients.update": [{ delay: 500, error: { message: "Network failure" } }, { data: saved, rows: { clients: [saved] } }]
  } });
  await openClient(page); await editClient(page);
  await page.locator("#client-name").fill("  Студия  ");
  await page.locator("#client-contact").fill("");
  await page.locator("#client-note").fill("Новая заметка");
  await page.locator("#client-submit").click();
  await expect(page.locator("#client-submit")).toBeDisabled();
  await page.locator("#client-form").evaluate(form => form.requestSubmit());
  await expect(page.locator("#client-form-error")).toContainText("Данные в форме сохранены");
  await expect(page.locator("#client-name")).toHaveValue("  Студия  ");
  expect(await calls(page, "clients.update")).toHaveLength(1);
  await saveClient(page);
  await expect(page.locator("#h-client")).toHaveText("Студия");
  const updates = await calls(page, "clients.update");
  expect(updates).toHaveLength(2);
  expect(updates[0].payload).toEqual({ values: { name: "Студия", contact: null, note: "Новая заметка" }, filter: { id: "client-a", owner_id: "alice" } });
  expect(updates[1].payload).toEqual(updates[0].payload);
  expect(await calls(page, "clients.insert")).toHaveLength(0);
  expect(await calls(page, "events.insert")).toHaveLength(0);
});

for (const [name, reply] of [["RLS denies update", { error: { code: "42501", message: "row-level security violation" } }], ["row no longer exists or is inaccessible", { data: null }]]) {
  test(`cloud edit preserves fields when ${name}`, async ({ page, app }) => {
    await cloud(app, page, { clients: [client()] }, { replies: { "clients.update": [reply] } });
    await openClient(page); await editClient(page);
    await page.locator("#client-name").fill("Изменённое имя");
    await page.locator("#client-submit").click();
    await expect(page.locator("#client-form-error")).toHaveText("Нет доступа к этой записи.");
    await expect(page.locator("#client-name")).toHaveValue("Изменённое имя");
    await expect(page.locator("#client-submit")).toBeEnabled();
    expect(await calls(page, "clients.insert")).toHaveLength(0);
  });
}

test("local edit cannot modify another account's client even with a tampered target ID", async ({ page, app }) => {
  const foreign = client({ id: "bob-client", owner_id: "bob", name: "Клиент Боба" });
  await local(app, page, { clients: [client(), foreign] });
  await openClient(page); await editClient(page);
  await page.locator("#client-form").evaluate(form => { form.dataset.clientId = "bob-client"; });
  await page.locator("#client-name").fill("Подмена");
  await page.locator("#client-submit").click();
  await expect(page.locator("#client-form-error")).toHaveText("Нет доступа к этой записи.");
  expect((await db(page)).clients).toEqual([client(), foreign]);
});

test("a delayed edit response after signout cannot reopen client data", async ({ page, app }) => {
  await cloud(app, page, { clients: [client()] }, { replies: { "clients.update": [{ delay: 500, data: client({ name: "Изменено" }) }] } });
  await openClient(page); await editClient(page);
  await page.locator("#client-name").fill("Изменено");
  await page.locator("#client-submit").click();
  await expect.poll(() => calls(page, "clients.update")).toHaveLength(1);
  await page.evaluate(() => window.authTest.emit("SIGNED_OUT", null));
  await expect(page.locator("#auth")).toBeVisible();
  await expect(page.locator("#client-submit")).toBeEnabled();
  await expect(page.locator("#client-dialog")).toBeHidden();
  await expect(page.locator("#app")).toBeHidden();
});

test("closing a pending edit keeps the current screen when the save finishes", async ({ page, app }) => {
  const saved = client({ name: "Изменено" });
  await cloud(app, page, { clients: [client()] }, { replies: { "clients.update": [{ delay: 1000, data: saved, rows: { clients: [saved] } }] } });
  await openClient(page); await editClient(page);
  await page.locator("#client-name").fill("Изменено");
  await page.locator("#client-submit").click();
  await page.locator('#client-dialog [data-action="close"]').click();
  await nav(page, "metrics");
  await expect(page.locator("#client-submit")).toBeEnabled();
  await expect(page.locator("#view-metrics")).toBeVisible();
  await expect(page.locator("#client-dialog")).toBeHidden();
  await openClient(page);
  await expect(page.locator("#h-client")).toHaveText("Изменено");
});

test("Telegram edits use the native save button and Back cancels without saving", async ({ page, app }) => {
  await local(app, page, { clients: [client()] }, { telegram: true });
  await openClient(page); await editClient(page);
  await page.locator("#client-name").fill("Отмена");
  expect(await page.evaluate(() => window.telegramTest.main.text)).toBe("Сохранить изменения");
  await expect(page.locator("#client-submit")).toBeHidden();
  await page.evaluate(() => window.telegramTest.back.click());
  await expect(page.locator("#client-dialog")).toBeHidden();
  expect((await db(page)).clients[0].name).toBe("Анна");
  await editClient(page);
  await page.locator("#client-name").fill("Новое имя");
  await page.evaluate(() => window.telegramTest.main.click());
  await expect(page.locator("#client-dialog")).toBeHidden();
  await expect(page.locator("#h-client")).toHaveText("Новое имя");
  expect(await page.evaluate(() => window.telegramTest.main.visible)).toBe(false);
});

for (const theme of ["light", "dark"]) {
  test(`client edit is usable at 320px in ${theme} theme and escapes saved HTML`, async ({ page, app }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await local(app, page, { clients: [client({ name: "ОченьДлинноеИмяКлиента".repeat(3), contact: "@" + "contact".repeat(12) })] }, { storage: { "fcrm-theme": theme } });
    await openClient(page);
    const edit = page.getByRole("button", { name: "Изменить клиента", exact: true });
    await expect(edit).toBeInViewport();
    const colors = await edit.evaluate(button => ({ foreground: getComputedStyle(button).color, background: getComputedStyle(button).backgroundColor }));
    expect(colors.foreground).not.toBe(colors.background);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`client-${theme}.png`) });
    await editClient(page);
    const payload = '<img src=x onerror="window.injected=true">';
    await page.locator("#client-name").fill(payload);
    await page.locator("#client-contact").fill(payload);
    await page.locator("#client-note").fill(payload);
    await page.locator("#client-submit").scrollIntoViewIfNeeded();
    await expect(page.locator("#client-submit")).toBeInViewport();
    const overflow = await page.locator("#client-dialog").evaluate(el => el.scrollWidth > el.clientWidth + 1);
    expect(overflow).toBe(false);
    await page.screenshot({ path: testInfo.outputPath(`edit-${theme}.png`) });
    await saveClient(page);
    await expect(page.locator("#h-client")).toHaveText(payload);
    await expect(page.locator("#client-hero .note")).toHaveText(payload);
    await expect(page.locator("#client-hero img")).toHaveCount(0);
    expect(await page.evaluate(() => window.injected)).toBeUndefined();
  });
}
