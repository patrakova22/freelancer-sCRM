import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { buildDigest, createDigestHandler, localDay, summarize, verifyInitData } from "../supabase/functions/telegram-digest/digest.mjs";

const supabase = "https://crm.supabase.co";
const edge = supabase + "/functions/v1/telegram-digest";
const BOT = "123456:test-bot-token";
const A = "7369c5e0-7de1-4920-9c89-7929ae801dfd";
const B = "a262d4ee-fe15-4f4a-9c6a-9d6c7848826a";
const env = {
  SUPABASE_URL: supabase, SUPABASE_SERVICE_ROLE_KEY: "test-service-key", TELEGRAM_BOT_TOKEN: BOT,
  DIGEST_CRON_SECRET: "cron-secret", DIGEST_APP_URL: "https://crm.example.com/app/",
};
// 24.12.2026 07:00 по Москве = 04:00 UTC
const NOW = Date.parse("2026-12-24T04:00:00Z");

function initData(user, authDate = Math.floor(NOW / 1000), token = BOT) {
  const params = new URLSearchParams({ auth_date: String(authDate), query_id: "AAE", user: JSON.stringify(user) });
  const check = [...params.entries()].map(([k, v]) => k + "=" + v).sort().join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  params.set("hash", createHmac("sha256", secret).update(check).digest("hex"));
  return params.toString();
}

const order = (fields) => ({
  id: crypto.randomUUID(), owner_id: A, title: "Заказ", amount: 1000, status: "active",
  due_date: "2026-12-30", payment_date: "2027-01-05", delivered_at: null, paid_at: null, is_demo: false, deleted_at: null, ...fields,
});

function setup({ orders = [], subscriptions = [], telegram = () => ({ ok: true }) } = {}) {
  const tables = { orders, telegram_digest_subscriptions: subscriptions };
  const messages = [];
  const response = (data, status = 200) => Response.json(data, { status });
  const matches = (row, filters) => [...filters].every(([key, raw]) => {
    if (["select", "limit", "on_conflict"].includes(key)) return true;
    if (key === "or") {
      const today = raw.match(/lt\.(\d{4}-\d{2}-\d{2})/)[1];
      return row.last_sent_on == null || row.last_sent_on < today;
    }
    const [op, value] = [raw.slice(0, raw.indexOf(".")), raw.slice(raw.indexOf(".") + 1)];
    const cell = row[key];
    if (op === "eq") return String(cell) === value;
    if (op === "neq") return String(cell) !== value;
    if (op === "is") return value === "null" ? cell == null : String(cell) === value;
    throw new Error("unsupported filter " + key + "=" + raw);
  });
  async function transport(input, options = {}) {
    const url = new URL(input);
    if (url.origin === "https://api.telegram.org") {
      assert.equal(url.pathname, "/bot" + BOT + "/sendMessage");
      const body = JSON.parse(options.body);
      const result = telegram(body);
      if (result.ok) messages.push(body);
      return response(result, result.status ?? 200);
    }
    assert.equal(url.origin, supabase);
    if (url.pathname === "/auth/v1/user") {
      const owner = { A, B }[options.headers.Authorization?.slice(7)];
      return owner ? response({ id: owner }) : response({}, 401);
    }
    assert.equal(options.headers.Authorization, "Bearer test-service-key");
    const list = tables[url.pathname.split("/").at(-1)];
    assert.ok(list, url.href);
    const filters = url.searchParams;
    const method = options.method ?? "GET";
    if (method === "GET") return response(list.filter((row) => matches(row, filters)).map((row) => ({ ...row })));
    if (method === "DELETE") {
      const gone = list.filter((row) => matches(row, filters));
      for (const row of gone) list.splice(list.indexOf(row), 1);
      return response(gone);
    }
    const data = JSON.parse(options.body);
    if (method === "PATCH") {
      const changed = list.filter((row) => matches(row, filters));
      for (const row of changed) Object.assign(row, data);
      return response(changed.map((row) => ({ ...row })));
    }
    assert.equal(method, "POST");
    const existing = list.find((row) => row.owner_id === data.owner_id);
    if (existing) Object.assign(existing, data);
    else {
      if (list.some((row) => row.chat_id === data.chat_id)) return response({ message: "duplicate chat_id" }, 409);
      list.push({ enabled: true, last_sent_on: null, ...data });
    }
    return response([{ ...(existing ?? list.at(-1)) }]);
  }
  let clock = NOW;
  const handler = createDigestHandler(env, transport, () => clock);
  const call = (body, headers = {}) => handler(new Request(edge, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  })).then(async (r) => ({ status: r.status, body: await r.json() }));
  const as = (owner) => ({ Authorization: "Bearer " + (owner === A ? "A" : "B") });
  return { tables, messages, call, as, setClock: (ms) => { clock = ms; } };
}

test("Telegram signature is verified, tampered and stale data are rejected", async () => {
  const now = Math.floor(NOW / 1000);
  const good = initData({ id: 42, first_name: "Анна" });
  assert.deepEqual(await verifyInitData(good, BOT, now), { id: 42, firstName: "Анна" });
  await assert.rejects(verifyInitData(good.replace("42", "43"), BOT, now), { message: "telegram_invalid" });
  await assert.rejects(verifyInitData(initData({ id: 42 }, now, "999:other"), BOT, now), { message: "telegram_invalid" });
  await assert.rejects(verifyInitData(initData({ id: 42 }, now - 2 * 86400), BOT, now), { message: "telegram_expired" });
  await assert.rejects(verifyInitData(initData({ id: 7, is_bot: true }), BOT, now), { message: "telegram_invalid" });
  await assert.rejects(verifyInitData("", BOT, now), { message: "telegram_required" });
});

test("today is taken in the digest time zone, not in UTC", () => {
  assert.equal(localDay(Date.parse("2026-12-24T22:30:00Z"), "Europe/Moscow"), "2026-12-25");
  assert.equal(localDay(Date.parse("2026-12-24T22:30:00Z"), "UTC"), "2026-12-24");
});

test("summary follows CRM stages and overdue rules", () => {
  const today = "2026-12-24";
  const s = summarize([
    order({ status: "negotiation", payment_date: "2026-12-01", due_date: "2026-12-01" }),              // переговоры не просрочиваются
    order({ title: "Просрочена сдача", due_date: "2026-12-20", payment_date: "2026-12-28" }),
    order({ title: "Сдать сегодня", due_date: today }),
    order({ title: "Ждём оплату", delivered_at: "x", due_date: "2026-12-10", payment_date: "2026-12-18", amount: 9500 }),
    order({ title: "Оплата сегодня", delivered_at: "x", payment_date: today, amount: 3000 }),
    order({ title: "Предоплата", paid_at: "x", payment_date: "2026-12-01" }),                              // оплачен, работа ещё идёт
    order({ title: "Завершён", delivered_at: "x", paid_at: "x", due_date: "2026-11-01", payment_date: "2026-11-02" }),
    order({ title: "Удалён", deleted_at: "x", payment_date: "2026-12-01" }),
    order({ title: "Учебный", is_demo: true, payment_date: "2026-12-01" }),                            // виден в CRM — считается
  ], today);
  assert.deepEqual(s.funnel, { talk: 1, work: 4, wait: 2, done: 1 });
  assert.deepEqual(s.latePay.map((o) => o.title), ["Учебный", "Ждём оплату"]);
  assert.equal(s.latePaySum, 10500);
  assert.deepEqual(s.lateDue.map((o) => o.title), ["Просрочена сдача"]);
  assert.deepEqual(s.dueToday.map((o) => o.title), ["Сдать сегодня"]);
  assert.deepEqual(s.payToday.map((o) => o.title), ["Оплата сегодня"]);
  assert.equal(s.total, 8);
});

test("message lists at most three items, escapes titles and says when nothing is urgent", () => {
  const today = "2026-12-24";
  const late = Array.from({ length: 5 }, (_, i) => order({ title: "Оплата <" + i + ">", delivered_at: "x", payment_date: "2026-12-1" + i, amount: 1000 }));
  const text = buildDigest(late, today);
  assert.match(text, /^<b>24 декабря · Pocket CRM<\/b>/);
  assert.match(text, /Просрочено оплат: 5 на 5 000 ₽/);
  assert.match(text, /Оплата &lt;0&gt; — 1 000 ₽, ждали 10\.12/);
  assert.match(text, /• и ещё 2/);
  assert.doesNotMatch(text, /<0>/);
  const calm = buildDigest([order({ due_date: "2027-01-10" })], today);
  assert.match(calm, /Срочного на сегодня нет/);
  assert.match(calm, /Воронка: переговоры 0 · в работе 1 · ждём оплату 0 · завершено 0/);
  assert.equal(buildDigest([], today), null);
  assert.equal(buildDigest([order({ deleted_at: "x" })], today), null);
});

test("linking saves the verified chat, moves it from another account and confirms in Telegram", async () => {
  const app = setup({ subscriptions: [{ owner_id: B, chat_id: 42, enabled: true, last_sent_on: null }] });
  assert.equal((await app.call({ action: "status" }, app.as(A))).body.state, "not_linked");
  const linked = await app.call({ action: "link", initData: initData({ id: 42 }) }, app.as(A));
  assert.equal(linked.status, 200);
  assert.equal(linked.body.state, "enabled");
  assert.deepEqual(app.tables.telegram_digest_subscriptions.map((r) => [r.owner_id, r.chat_id]), [[A, 42]]);
  assert.equal(app.messages.length, 1);
  assert.equal(app.messages[0].chat_id, 42);
  assert.equal(app.messages[0].reply_markup.inline_keyboard[0][0].web_app.url, "https://crm.example.com/app/");
});

test("forged or missing Telegram data never creates a subscription", async () => {
  const app = setup();
  assert.equal((await app.call({ action: "link", initData: initData({ id: 42 }, undefined, "1:x") }, app.as(A))).body.error, "telegram_invalid");
  assert.equal((await app.call({ action: "link" }, app.as(A))).body.error, "telegram_required");
  assert.equal((await app.call({ action: "link", initData: initData({ id: 42 }) })).status, 401);
  assert.equal(app.tables.telegram_digest_subscriptions.length, 0);
  assert.equal(app.messages.length, 0);
});

test("preview sends only the caller's own orders", async () => {
  const app = setup({
    subscriptions: [{ owner_id: A, chat_id: 1, enabled: true }, { owner_id: B, chat_id: 2, enabled: true }],
    orders: [order({ title: "Мой заказ", due_date: "2026-12-24" }), order({ owner_id: B, title: "Чужой заказ", due_date: "2026-12-24" })],
  });
  const result = await app.call({ action: "preview" }, app.as(A));
  assert.equal(result.status, 200);
  assert.equal(app.messages.length, 1);
  assert.equal(app.messages[0].chat_id, 1);
  assert.match(app.messages[0].text, /Мой заказ/);
  assert.doesNotMatch(app.messages[0].text, /Чужой заказ/);
});

test("preview and run require an enabled subscription or the cron secret", async () => {
  const app = setup({ subscriptions: [{ owner_id: A, chat_id: 1, enabled: false }] });
  assert.equal((await app.call({ action: "preview" }, app.as(A))).body.error, "not_linked");
  assert.equal((await app.call({ action: "run" })).status, 403);
  assert.equal((await app.call({ action: "run" }, { "x-digest-secret": "wrong" })).status, 403);
  assert.equal((await app.call({ action: "run" }, app.as(A))).status, 403);
  assert.equal(app.messages.length, 0);
});

test("daily run sends each enabled account once per day and skips empty accounts", async () => {
  const app = setup({
    subscriptions: [
      { owner_id: A, chat_id: 1, enabled: true, last_sent_on: "2026-12-23" },
      { owner_id: B, chat_id: 2, enabled: true, last_sent_on: null },
      { owner_id: "c3f2f5aa-1111-4222-8333-944444444444", chat_id: 3, enabled: false, last_sent_on: null },
    ],
    orders: [order({ title: "Сдать сегодня", due_date: "2026-12-24" })],
  });
  const cron = { "x-digest-secret": "cron-secret" };
  const first = await app.call({ action: "run" }, cron);
  assert.deepEqual(first.body, { today: "2026-12-24", sent: 1, skipped: 1, blocked: 0, failed: 0 });
  assert.deepEqual(app.messages.map((m) => m.chat_id), [1]);
  const again = await app.call({ action: "run" }, cron);
  assert.equal(again.body.sent, 0);
  assert.equal(app.messages.length, 1);
  app.setClock(NOW + 86400000);
  assert.equal((await app.call({ action: "run" }, cron)).body.sent, 1);
});

test("a user who blocked the bot is switched off instead of retried every day", async () => {
  const app = setup({
    subscriptions: [{ owner_id: A, chat_id: 1, enabled: true, last_sent_on: null }],
    orders: [order({ due_date: "2026-12-24" })],
    telegram: () => ({ ok: false, status: 403, description: "Forbidden: bot was blocked by the user" }),
  });
  const run = await app.call({ action: "run" }, { "x-digest-secret": "cron-secret" });
  assert.equal(run.body.blocked, 1);
  assert.equal(app.tables.telegram_digest_subscriptions[0].enabled, false);
});

test("a failed send keeps the account due today, so the next run retries it", async () => {
  let down = true;
  const app = setup({
    subscriptions: [{ owner_id: A, chat_id: 1, enabled: true, last_sent_on: "2026-12-23" }],
    orders: [order({ due_date: "2026-12-24" })],
    telegram: () => (down ? { ok: false, status: 502 } : { ok: true }),
  });
  const cron = { "x-digest-secret": "cron-secret" };
  assert.equal((await app.call({ action: "run" }, cron)).body.failed, 1);
  assert.equal(app.tables.telegram_digest_subscriptions[0].last_sent_on, "2026-12-23");
  down = false;
  assert.equal((await app.call({ action: "run" }, cron)).body.sent, 1);
  assert.equal(app.tables.telegram_digest_subscriptions[0].last_sent_on, "2026-12-24");
});

test("amounts that arrive as strings are added and formatted as rubles", () => {
  const text = buildDigest([order({ title: "A", amount: "9500.00", delivered_at: "x", payment_date: "2026-12-20" }),
    order({ title: "B", amount: "500.50", delivered_at: "x", payment_date: "2026-12-21" })], "2026-12-24");
  assert.match(text, /Просрочено оплат: 2 на 10 000,5 ₽/);
  assert.match(text, /A — 9 500 ₽/);
});

test("Telegram outage is reported without disabling the subscription", async () => {
  const app = setup({
    subscriptions: [{ owner_id: A, chat_id: 1, enabled: true }],
    orders: [order({ due_date: "2026-12-24" })],
    telegram: () => ({ ok: false, status: 502 }),
  });
  assert.equal((await app.call({ action: "preview" }, app.as(A))).body.error, "telegram_unavailable");
  assert.equal(app.tables.telegram_digest_subscriptions[0].enabled, true);
});

test("missing configuration returns a controlled response", async () => {
  const handler = createDigestHandler({ SUPABASE_URL: supabase });
  const r = await handler(new Request(edge, { method: "POST", body: "{}" }));
  assert.equal(r.status, 503);
  assert.deepEqual(await r.json(), { error: "not_configured" });
});
