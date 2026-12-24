import { test, expect } from "./helpers/app.js";
import { local, cloud } from "./helpers/crm.js";

const cors = {
  "access-control-allow-origin": "https://crm.test",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, apikey, content-type"
};

async function digestServer(page, replies) {
  const requests = [];
  await page.route(/\/functions\/v1\/telegram-digest$/, (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const body = route.request().postDataJSON();
    requests.push({ ...body, auth: route.request().headers().authorization });
    const [status, json] = replies[body.action] ?? [400, { error: "invalid_request" }];
    return route.fulfill({ status, headers: cors, json });
  });
  return requests;
}
const openProfile = (page) => page.locator('.nav [data-action="menu"]').click();

test("local demo hides the Telegram digest panel and sends no requests", async ({ page, app }) => {
  await local(app, page);
  const requests = await digestServer(page, {});
  await openProfile(page);
  await expect(page.locator("#menu-dialog")).toBeVisible();
  await expect(page.locator("#digest-profile")).toBeHidden();
  expect(requests).toEqual([]);
});

test("in the browser the digest can only be switched on from Telegram", async ({ page, app }) => {
  await cloud(app, page);
  await digestServer(page, { status: [200, { state: "not_linked" }] });
  await openProfile(page);
  await expect(page.locator("#digest-profile-status")).toHaveText("Выключена. Включить можно, открыв CRM из бота в Telegram.");
  await expect(page.locator("#digest-enable")).toBeHidden();
  await expect(page.locator("#digest-preview")).toBeHidden();
});

test("in Telegram the digest is linked with signed initData, previewed and switched off", async ({ page, app }) => {
  await cloud(app, page, {}, { telegram: true });
  const requests = await digestServer(page, {
    status: [200, { state: "not_linked" }],
    link: [200, { state: "enabled" }],
    preview: [200, { state: "enabled", sent: true }],
    disable: [200, { state: "disabled" }],
  });
  await openProfile(page);
  await expect(page.locator("#digest-profile-status")).toHaveText("Выключена");
  await page.locator("#digest-enable").click();
  await expect(page.locator("#digest-profile-status")).toHaveText("Включена · приходит раз в день в 9:00 по Москве");
  const link = requests.find((r) => r.action === "link");
  expect(link.initData).toBe("test");
  expect(link.auth).toMatch(/^Bearer /);
  await page.locator("#digest-preview").click();
  await expect(page.locator("#toast")).toContainText("Сводка отправлена");
  await page.locator("#digest-disable").click();
  await expect(page.locator("#digest-enable")).toBeVisible();
  expect(requests.map((r) => r.action)).toEqual(["status", "link", "preview", "disable"]);
});

test("a blocked bot shows how to fix it and leaves the digest off", async ({ page, app }) => {
  await cloud(app, page, {}, { telegram: true });
  await digestServer(page, { status: [200, { state: "not_linked" }], link: [409, { error: "telegram_blocked" }] });
  await openProfile(page);
  await page.locator("#digest-enable").click();
  await expect(page.locator("#digest-profile-status")).toContainText("Нажмите «Старт» в чате с ботом");
  await expect(page.locator("#digest-enable")).toBeVisible();
  await expect(page.locator("#digest-enable")).toBeEnabled();
});

test("if the confirmation fails after linking, the profile re-reads the real state", async ({ page, app }) => {
  await cloud(app, page, {}, { telegram: true });
  let linked = false;
  const requests = [];
  await page.route(/\/functions\/v1\/telegram-digest$/, (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const { action } = route.request().postDataJSON();
    requests.push(action);
    if (action === "link") { linked = true; return route.fulfill({ status: 502, headers: cors, json: { error: "telegram_unavailable" } }); }
    return route.fulfill({ headers: cors, json: { state: linked ? "enabled" : "not_linked" } });
  });
  await openProfile(page);
  await page.locator("#digest-enable").click();
  await expect(page.locator("#digest-profile-status")).toHaveText("Telegram сейчас недоступен. Попробуйте ещё раз.");
  await expect(page.locator("#digest-disable")).toBeVisible();
  expect(requests).toEqual(["status", "link", "status"]);
});
