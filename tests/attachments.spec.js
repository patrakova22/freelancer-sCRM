import { test, expect } from "./helpers/app.js";
import { local, cloud, db, client, order, calls, newOrder, fillOrder, saveOrder, addLink, openClient } from "./helpers/crm.js";

test("links reject unsafe protocols, normalize HTTPS and can be removed", async ({ page, app }) => {
  await local(app, page, { clients: [client()] });
  await newOrder(page); await fillOrder(page);
  for (const url of ["javascript:alert(1)", "data:text/html,test", "file:///etc/passwd", "not-a-link"]) {
    await addLink(page, url);
    await expect(page.locator("#att-error")).toContainText("не ссылка");
    await expect(page.locator("#form-atts .att")).toHaveCount(0);
  }
  await addLink(page);
  await expect(page.locator("#form-atts .att")).toHaveCount(1);
  await page.locator("[data-remove-att]").click();
  await expect(page.locator("#form-atts .att")).toHaveCount(0);
  await addLink(page); await saveOrder(page);
  expect((await db(page)).orders[0].attachments[0].url).toBe("https://example.test/design");
});

for (const [mode, limit] of [["local", 2], ["cloud", 10]]) {
  test(`${mode} rejects an oversized batch, blocks saving until discarded and accepts the exact size limit`, async ({ page, app }) => {
    await (mode === "local" ? local : cloud)(app, page, { clients: [client()] });
    await newOrder(page); await fillOrder(page);
    await page.locator("#file-input").setInputFiles([
      { name: "small.txt", mimeType: "text/plain", buffer: Buffer.from("ok") },
      { name: "big.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(limit * 1024 * 1024 + 1) }
    ]);
    await expect(page.locator("#file-size-error")).toContainText(`превышает ${limit} МБ`);
    await expect(page.locator("#order-submit")).toBeDisabled();
    await expect(page.locator("#form-atts .att")).toHaveCount(0);
    await page.locator("#discard-oversize-file").click();
    await expect(page.locator("#order-submit")).toBeEnabled();
    await page.locator("#file-input").setInputFiles({ name: "limit.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(limit * 1024 * 1024) });
    await expect(page.locator("#form-atts .att")).toHaveCount(1);
    await expect(page.locator("#file-size-error")).toBeHidden();
  });
}

test("combined attachment limit is twenty and removing an item frees a slot", async ({ page, app }) => {
  await local(app, page, { clients: [client()] });
  await newOrder(page);
  await page.locator("#file-input").setInputFiles(Array.from({ length: 20 }, (_, i) => ({ name: `${i}.txt`, mimeType: "text/plain", buffer: Buffer.from("x") })));
  await expect(page.locator("#form-atts .att")).toHaveCount(20);
  await addLink(page);
  await expect(page.locator("#att-error")).toContainText("до 20");
  await page.locator("[data-remove-att]").first().click();
  await addLink(page);
  await expect(page.locator("#form-atts .att")).toHaveCount(20);
  await expect(page.locator("#att-error")).toBeHidden();
});

test("local file content survives saving and downloads intact", async ({ page, app }) => {
  await local(app, page, { clients: [client()] });
  await newOrder(page); await fillOrder(page);
  await page.locator("#file-input").setInputFiles({ name: "brief.txt", mimeType: "text/plain", buffer: Buffer.from("Техническое задание") });
  await expect(page.locator("#form-atts .att")).toHaveCount(1);
  await saveOrder(page);
  await page.reload(); await openClient(page);
  const pending = page.waitForEvent("download");
  await page.locator("#client-orders [data-att]").click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe("brief.txt");
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  expect(Buffer.concat(chunks).toString()).toBe("Техническое задание");
});

test("cloud upload failure preserves the form; retry uploads before RPC and saves only file metadata", async ({ page, app }) => {
  await cloud(app, page, { clients: [client()] }, { replies: {
    upload: [{ error: { message: "Network failure" } }, { data: {} }],
    create_order: [{ data: order(), echo: true }]
  } });
  await newOrder(page); await fillOrder(page);
  await page.locator("#file-input").setInputFiles({ name: "brief.txt", mimeType: "text/plain", buffer: Buffer.from("brief") });
  await expect(page.locator("#form-atts .att")).toHaveCount(1);
  await page.locator("#order-submit").click();
  await expect(page.locator("#order-error")).toBeVisible();
  expect(await calls(page, "create_order")).toHaveLength(0);
  await expect(page.locator("#form-atts .att")).toHaveCount(1);
  await saveOrder(page);
  const uploads = await calls(page, "upload"), rpc = await calls(page, "create_order");
  expect(uploads[0].payload).toMatchObject({ bucket: "attachments", name: "brief.txt", size: 5, options: { upsert: true, contentType: "text/plain" } });
  expect(uploads[1].payload.path).toBe(uploads[0].payload.path);
  expect(uploads[1].payload.path).toMatch(/^alice\/.+\/.*-brief.txt$/);
  expect(rpc[0].payload.p_attachments[0]).toMatchObject({ type: "file", path: uploads[1].payload.path });
  expect(rpc[0].payload.p_attachments[0]).not.toHaveProperty("file");
  expect(rpc[0].payload.p_attachments[0]).not.toHaveProperty("data");
});

test("upload uses a single snapshot of all fields and locks the editor until completion", async ({ page, app }) => {
  await cloud(app, page, { clients: [client(), client({ id: "client-b" })] }, { replies: {
    upload: [{ delay: 500, data: {} }], create_order: [{ data: order(), echo: true }]
  } });
  await newOrder(page); await fillOrder(page);
  await page.locator("#order-note").fill("До отправки");
  await page.locator("#file-input").setInputFiles({ name: "brief.txt", mimeType: "text/plain", buffer: Buffer.from("brief") });
  await expect(page.locator("#form-atts .att")).toHaveCount(1);
  await page.locator("#order-submit").click();
  await expect(page.locator("#order-form")).toHaveJSProperty("inert", true);
  await page.locator("#order-form").evaluate(form => {
    form.elements.note.value = "После отправки";
    form.elements.amount.value = "15000";
    form.elements.client.value = "client-b";
  });
  await expect(page.locator("#order-dialog")).toBeHidden();
  expect((await calls(page, "create_order"))[0].payload).toMatchObject({
    p_amount: 12500, p_note: "До отправки", p_client_id: "client-a"
  });
  await expect(page.locator("#order-form")).toHaveJSProperty("inert", false);
});

test("cloud attachments use a short-lived signed URL and surface signing errors", async ({ page, app }) => {
  await cloud(app, page, { clients: [client()], orders: [order({ attachments: [{ id: "file-a", type: "file", name: "brief.txt", path: "alice/order-a/brief.txt" }] })] }, {
    telegram: true, replies: { signedUrl: [{ error: { message: "expired" } }, { data: { signedUrl: "https://files.test/signed/brief" } }] }
  });
  await openClient(page);
  await page.locator("#client-orders [data-att]").click();
  await expect(page.locator("#toast")).toContainText("Не удалось открыть файл");
  await page.locator("#client-orders [data-att]").click();
  await expect.poll(() => page.evaluate(() => window.telegramTest.calls)).toEqual([{ method: "openLink", url: "https://files.test/signed/brief" }]);
  expect((await calls(page, "signedUrl"))[0].payload).toEqual({ bucket: "attachments", path: "alice/order-a/brief.txt", expiresIn: 600 });
});
