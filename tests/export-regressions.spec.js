import { test, expect } from "./helpers/app.js";
import { local, cloud, db, client, order, event, nav } from "./helpers/crm.js";

async function downloadCsv(page) {
  const pending = page.waitForEvent("download");
  await page.locator('#view-metrics [data-action="export"]').click();
  const download = await pending, chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

// Read the actual quoted CSV cells, including escaped quotes and embedded
// newlines. A delimiter in user text must not produce an extra row or column.
function readCells(csv) {
  const rows = [], field = /"((?:[^"]|"")*)"(,|\n|$)/gy;
  let offset = csv.startsWith("\ufeff") ? 1 : 0, row = [];
  while (offset < csv.length) {
    field.lastIndex = offset;
    const match = field.exec(csv);
    expect(match, `Valid quoted CSV field at offset ${offset}`).not.toBeNull();
    row.push(match[1].replace(/""/g, '"'));
    offset = field.lastIndex;
    if (match[2] !== ",") { rows.push(row); row = []; }
  }
  expect(row).toEqual([]);
  return rows;
}

test("CSV includes every page even when the server limits page size and timestamps tie", async ({ page, app }) => {
  const events = Array.from({ length: 2001 }, (_, i) => event({
    id: String(i).padStart(4, "0"), type: "order_updated", order_id: "o-" + i
  }));
  await cloud(app, page, { events }, { pageSize: 500 });
  await nav(page, "metrics");
  const rows = readCells(await downloadCsv(page)).slice(1);
  expect(rows.map(row => row[2])).toEqual(events.map(event => event.order_id));
});

test("CSV download remains available when the initial load fails on page two", async ({ page, app }) => {
  const replies = [{}, { error: { message: "Offline" } }];
  await cloud(app, page, { events: [event(), event({ id: "b" })] }, {
    pageSize: 1, loads: { events: [...replies, ...replies] }
  });
  await expect(page.locator("#global-banner")).toContainText("Не удалось загрузить данные");
  await nav(page, "metrics");
  expect(readCells(await downloadCsv(page))).toEqual([["Дата", "Тип события", "ID заказа", "Название заказа", "Клиент"]]);
  await expect(page.locator("#global-banner")).toBeVisible();
});

test("CSV-01: exported untrusted titles must not be interpreted as spreadsheet formulas", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [order({ title: "=1+1" })], events: [event({ type: "order_created", order_id: "order-a", client_id: "client-a" })] });
  await nav(page, "metrics");
  const csv = await downloadCsv(page);
  expect(csv).not.toContain('"=1+1"');
  expect(readCells(csv).find(row => row[2] === "order-a")[3]).toBe("'=1+1");
});

test("CSV-01: formulas, whitespace prefixes and full-width signs are exported as text in every user field", async ({ page, app }) => {
  const values = [
    "=1+1", "+1+1", "-1+1", "@SUM(1,1)", "  =1+1", "\t=1+1", "\r=1+1", "\n=1+1",
    " \t=1+1", "\u0000=1+1", "\u007f=1+1", "\u00a0=1+1", "\ufeff@SUM(1)",
    "＝1+1", "＋1+1", "－1+1", "＠SUM(1)", "\tТекст", "\rТекст", "\nТекст",
    '=1+2";=1+2', '=1+2\n"quoted",next'
  ];
  await local(app, page, {
    clients: values.map((value, i) => client({ id: `c-${i}`, name: value })),
    orders: values.map((value, i) => order({ id: `o-${i}`, client_id: `c-${i}`, title: value })),
    events: values.map((value, i) => event({ id: `e-${i}`, type: "order_created", order_id: `o-${i}`, client_id: `c-${i}` }))
  });
  await nav(page, "metrics");
  const rows = readCells(await downloadCsv(page));
  expect(rows).toHaveLength(values.length + 2); // header and app_opened
  expect(rows.every(row => row.length === 5)).toBe(true);
  for (const [i, value] of values.entries()) {
    const row = rows.find(row => row[2] === `o-${i}`);
    expect(row.slice(3)).toEqual(["'" + value, "'" + value]);
  }
  const saved = await db(page);
  expect(saved.orders.map(o => o.title)).toEqual(values);
  expect(saved.clients.map(c => c.name)).toEqual(values);
});

test("CSV-01: ordinary text, quotes, delimiters and internal line breaks remain unchanged in one cell", async ({ page, app }) => {
  const value = 'Макет, "главная"; версия 2\n=это вторая строка той же ячейки';
  await local(app, page, {
    clients: [client({ name: 'Студия "А", ИП' })], orders: [order({ title: value })],
    events: [event({ type: "order_created", order_id: "order-a", client_id: "client-a" })]
  });
  await nav(page, "metrics");
  const csv = await downloadCsv(page), rows = readCells(csv);
  expect(csv.charCodeAt(0)).toBe(0xfeff);
  expect(rows).toHaveLength(3);
  expect(rows.every(row => row.length === 5)).toBe(true);
  expect(rows.find(row => row[2] === "order-a").slice(3)).toEqual([value, 'Студия "А", ИП']);
});

test("Telegram deletion confirms, preserves history, and CSV preview supports dark mode and Back", async ({ page, app }) => {
  await local(app, page, {
    clients: [client()],
    orders: [order()],
    events: [event({ type: "order_created", order_id: "order-a", client_id: "client-a" })]
  }, { telegram: true });
  await nav(page, "clients");
  await page.getByRole("button", { name: /Изменить заказ/ }).first().click();
  await page.locator("#order-delete").click();
  await page.locator("#delete-order-cancel").click();
  await expect(page.locator("#order-dialog")).toBeVisible();
  expect((await db(page)).orders).toHaveLength(1);
  await page.locator("#order-delete").click();
  await page.locator("#delete-order-submit").click();
  await expect(page.locator("#order-dialog")).toBeHidden();
  const saved = await db(page);
  expect(saved.orders).toHaveLength(0);
  expect(saved.events.filter(e => e.order_id === "order-a").map(e => [e.type, e.order_title]))
    .toEqual([["order_created", "Лендинг"], ["order_deleted", "Лендинг"]]);

  await page.locator('.nav [data-action="menu"]').click();
  await page.getByRole("button", { name: "Темная", exact: true }).click();
  await page.locator('#menu-dialog [data-action="export"]').click();
  const preview = page.locator("#csv-dialog");
  await expect(preview.getByRole("row", { name: /Заказ удалён.*Лендинг/ })).toBeVisible();
  await expect(preview.locator("tbody td").first()).toHaveCSS("color", "rgb(244, 245, 246)");
  expect(await page.evaluate(() => window.telegramTest.back.visible)).toBe(true);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "canShare", { configurable: true, value: () => true });
    Object.defineProperty(navigator, "share", { configurable: true, value: async ({ files }) => {
      window.sharedCsv = await files[0].text();
    } });
  });
  const save = preview.getByRole("button", { name: "Сохранить CSV" });
  await save.click();
  await expect.poll(() => page.evaluate(() => window.sharedCsv)).toContain("Заказ удалён");
  await page.evaluate(() => Object.defineProperty(navigator, "canShare", { configurable: true, value: () => false }));
  const downloading = page.waitForEvent("download");
  await save.click();
  const file = await downloading, chunks = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  expect(readCells(Buffer.concat(chunks).toString())).toContainEqual(
    expect.arrayContaining(["Заказ удалён", "order-a", "Лендинг"]));
  await page.evaluate(() => window.telegramTest.back.click());
  await expect(preview).toBeHidden();
  await expect(page.locator("#menu-dialog")).toBeVisible();
});

test("the browser export opens for the same signed-in CRM account", async ({ page, app }) => {
  await app({ local: true, localData: {
    users: [{ id: "alice", email: "alice@example.test" }], session: "alice", clients: [], orders: [],
    events: [event()]
  } }, "/freelancer-sCRM/#csv-account=alice");
  const preview = page.locator("#csv-dialog");
  await expect(preview).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
  const downloading = page.waitForEvent("download");
  await preview.getByRole("button", { name: "Сохранить CSV" }).click();
  expect((await downloading).suggestedFilename()).toMatch(/^events-.*\.csv$/);
});

test("the browser export never opens another CRM account's journal", async ({ page, app }) => {
  await app({ local: true, localData: {
    users: [{ id: "alice", email: "alice@example.test" }], session: "alice", clients: [], orders: [], events: []
  } }, "/freelancer-sCRM/#csv-account=bob");
  await expect(page.locator("#menu-dialog")).toBeVisible();
  await expect(page.locator("#csv-dialog")).toBeHidden();
  await expect(page.locator("#toast")).toContainText("войдите в тот же аккаунт");
});
