import { test, expect } from "./helpers/app.js";
import { local, db, client, newOrder, fillOrder, nav } from "./helpers/crm.js";

test("Telegram MainButton saves an order and reflects oversized-file blocking", async ({ page, app }) => {
  await local(app, page, { clients: [client()] }, { telegram: true, telegramUser: { first_name: "Дима" } });
  await expect(page.locator("#h-today")).toHaveText("Дима");
  await newOrder(page); await fillOrder(page);
  await expect(page.locator("#order-submit")).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.telegramTest.main.visible)).toBe(true);
  expect(await page.evaluate(() => window.telegramTest.main.text)).toBe("Сохранить заказ");
  expect(await page.evaluate(() => window.telegramTest.guarded)).toBe(true);
  await page.locator("#file-input").setInputFiles({ name: "big.txt", mimeType: "text/plain", buffer: Buffer.alloc(2 * 1024 * 1024 + 1) });
  expect(await page.evaluate(() => window.telegramTest.main.active)).toBe(false);
  await page.evaluate(() => window.telegramTest.main.click());
  expect((await db(page)).orders).toHaveLength(0);
  await page.locator("#discard-oversize-file").click();
  await page.evaluate(() => window.telegramTest.main.click());
  await expect(page.locator("#order-dialog")).toBeHidden();
  expect((await db(page)).orders).toHaveLength(1);
  expect(await page.evaluate(() => window.telegramTest.main.visible)).toBe(false);
  expect(await page.evaluate(() => window.telegramTest.guarded)).toBe(false);
  await page.evaluate(() => window.telegramTest.back.click());
  await expect(page.locator("#view-clients")).toBeVisible();
});

test("Telegram viewport and theme events update the app; unstable viewport changes are ignored", async ({ page, app }) => {
  await local(app, page, {}, { telegram: true });
  await page.evaluate(() => {
    const tg = window.Telegram.WebApp;
    tg.viewportStableHeight = 500;
    tg.safeAreaInset = { top: 20, bottom: 10, left: 0, right: 0 };
    window.telegramTest.events.viewportChanged({ isStateStable: false });
  });
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--vh"))).toBe("844px");
  await page.evaluate(() => window.telegramTest.events.viewportChanged({ isStateStable: true }));
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--vh"))).toBe("500px");
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--tg-safe-area-inset-top"))).toBe("20px");
  await page.evaluate(() => { window.Telegram.WebApp.colorScheme = "dark"; window.telegramTest.events.themeChanged(); });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});

for (const viewport of [{ width: 320, height: 480 }, { width: 390, height: 844 }, { width: 1280, height: 720 }]) {
  test(`profile fits ${viewport.width}x${viewport.height} with long email in both themes`, async ({ page, app }) => {
    await page.setViewportSize(viewport);
    await local(app, page, { users: [{ id: "alice", email: "very.long.email.address.for.testing.the.profile.layout@example.test" }] });
    await page.locator('.nav [data-action="menu"]').click();
    await expect(page.locator("#menu-dialog")).toBeVisible();
    for (const theme of ["dark", "light"]) {
      await page.locator(`[data-theme-choice="${theme}"]`).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const bounds = await page.locator("#menu-dialog").evaluate(el => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, width: innerWidth, scroll: el.scrollWidth, client: el.clientWidth };
      });
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(bounds.width + 1);
      expect(bounds.scroll).toBeLessThanOrEqual(bounds.client + 1);
      await page.locator('#menu-dialog [data-action="logout"]').scrollIntoViewIfNeeded();
      await expect(page.locator('#menu-dialog [data-action="logout"]')).toBeInViewport();
    }
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await nav(page, "metrics");
    await expect(page.locator("#view-metrics")).not.toContainText(/NaN|undefined/);
  });
}
