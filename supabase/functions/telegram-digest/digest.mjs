// Ежедневная сводка по заказам в Telegram.
// Приложение вызывает функцию с токеном пользователя (status, link, preview, disable),
// планировщик Supabase — с секретом DIGEST_CRON_SECRET (run).
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const subsTable = "telegram_digest_subscriptions";
const utf8 = new TextEncoder();
const MAX_ITEMS = 3;
const INIT_DATA_TTL = 24 * 60 * 60; // секунд

class Failure extends Error {
  constructor(code, status = 400) {
    super(code);
    this.status = status;
  }
}

const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
async function hmac(key, message) {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? utf8.encode(key) : key,
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, utf8.encode(message)));
}
function sameText(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Проверка подписи Telegram Mini App: https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
export async function verifyInitData(initData, botToken, nowSeconds) {
  if (typeof initData !== "string" || !initData || initData.length > 4096 || !botToken) throw new Failure("telegram_required");
  const params = new URLSearchParams(initData);
  const received = params.get("hash");
  if (!received) throw new Failure("telegram_required");
  params.delete("hash");
  const check = [...params.entries()].map(([k, v]) => k + "=" + v).sort().join("\n");
  const secret = await hmac("WebAppData", botToken);
  if (!sameText(hex(await hmac(secret, check)), received.toLowerCase())) throw new Failure("telegram_invalid", 403);
  const authDate = Number(params.get("auth_date"));
  if (!Number.isFinite(authDate) || nowSeconds - authDate > INIT_DATA_TTL || authDate - nowSeconds > 300) throw new Failure("telegram_expired", 403);
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch {}
  if (!Number.isSafeInteger(user?.id) || user.id <= 0 || user.is_bot) throw new Failure("telegram_invalid", 403);
  return { id: user.id, firstName: typeof user.first_name === "string" ? user.first_name.slice(0, 64) : null };
}

// Дата «сегодня» в часовом поясе сводки, YYYY-MM-DD.
export function localDay(nowMs, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(nowMs));
  const get = (type) => parts.find((p) => p.type === type).value;
  return get("year") + "-" + get("month") + "-" + get("day");
}

// Те же правила этапов, что в index.html (stageOf / isTalk).
const isTalk = (o) => o.status === "negotiation" && !o.delivered_at && !o.paid_at;
export function stageOf(o) {
  if (isTalk(o)) return "talk";
  if (o.paid_at && o.delivered_at) return "done";
  if (o.delivered_at) return "wait";
  return "work";
}

export function summarize(orders, today) {
  // Как в приложении: удалённые заказы скрыты, заказы с пометкой is_demo видны пользователю и считаются.
  const live = orders.filter((o) => !o.deleted_at);
  const work = live.filter((o) => !isTalk(o));
  const byDate = (field) => (a, b) => a[field].localeCompare(b[field]) || a.title.localeCompare(b.title);
  const funnel = { talk: 0, work: 0, wait: 0, done: 0 };
  for (const o of live) funnel[stageOf(o)]++;
  const latePay = work.filter((o) => !o.paid_at && o.payment_date < today).sort(byDate("payment_date"));
  const lateDue = work.filter((o) => !o.delivered_at && o.due_date < today).sort(byDate("due_date"));
  const dueToday = work.filter((o) => !o.delivered_at && o.due_date === today).sort(byDate("title"));
  const payToday = work.filter((o) => !o.paid_at && o.payment_date === today).sort(byDate("title"));
  const sum = (list) => list.reduce((s, o) => s + (Number(o.amount) || 0), 0);
  return { total: live.length, funnel, latePay, latePaySum: sum(latePay), lateDue, dueToday, payToday, payTodaySum: sum(payToday) };
}

const esc = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const money = (n) => new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(Number(n) || 0).replace(/\u00a0/g, " ") + " ₽";
const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const longDate = (d) => Number(d.slice(8, 10)) + " " + MONTHS[Number(d.slice(5, 7)) - 1];
const shortDate = (d) => d.slice(8, 10) + "." + d.slice(5, 7);

function list(items, line) {
  const shown = items.slice(0, MAX_ITEMS).map((o) => "• " + line(o));
  if (items.length > MAX_ITEMS) shown.push("• и ещё " + (items.length - MAX_ITEMS));
  return shown.join("\n");
}

// Текст сообщения (parse_mode HTML). null — отправлять нечего (заказов нет).
export function buildDigest(orders, today) {
  const s = summarize(orders, today);
  if (!s.total) return null;
  const blocks = ["<b>" + longDate(today) + " · Pocket CRM</b>"];
  if (s.latePay.length) blocks.push("⚠️ Просрочено оплат: " + s.latePay.length + " на " + money(s.latePaySum) + "\n" +
    list(s.latePay, (o) => esc(o.title) + " — " + money(o.amount) + ", ждали " + shortDate(o.payment_date)));
  if (s.lateDue.length) blocks.push("⏰ Просрочено сдач: " + s.lateDue.length + "\n" +
    list(s.lateDue, (o) => esc(o.title) + " — срок был " + shortDate(o.due_date)));
  if (s.dueToday.length) blocks.push("📦 Сдать сегодня: " + s.dueToday.length + "\n" + list(s.dueToday, (o) => esc(o.title)));
  if (s.payToday.length) blocks.push("💰 Оплата ожидается сегодня: " + s.payToday.length + " на " + money(s.payTodaySum) + "\n" +
    list(s.payToday, (o) => esc(o.title) + " — " + money(o.amount)));
  if (blocks.length === 1) blocks.push("✅ Срочного на сегодня нет.");
  const f = s.funnel;
  blocks.push("Воронка: переговоры " + f.talk + " · в работе " + f.work + " · ждём оплату " + f.wait + " · завершено " + f.done);
  return blocks.join("\n\n");
}

export function createDigestHandler(env, request = fetch, now = Date.now) {
  const root = env.SUPABASE_URL?.replace(/\/$/, "");
  const service = env.SUPABASE_SERVICE_ROLE_KEY;
  const botToken = env.TELEGRAM_BOT_TOKEN;
  const cronSecret = env.DIGEST_CRON_SECRET;
  const timeZone = env.DIGEST_TIMEZONE || "Europe/Moscow";
  const site = new URL(env.DIGEST_APP_URL || "https://patrakova22.github.io/freelancer-sCRM/");
  const cors = {
    "Access-Control-Allow-Origin": site.origin,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
    "Cache-Control": "no-store",
  };
  const reply = (value, status = 200) => Response.json(value, { status, headers: cors });
  const configured = () => { if (!root || !service || !botToken) throw new Failure("not_configured", 503); };

  async function upstream(url, options = {}) {
    const response = await request(url, { ...options, signal: AbortSignal.timeout(12000) });
    return { status: response.status, ok: response.ok, data: await response.json().catch(() => null) };
  }

  // Функция работает с ключом service_role, поэтому каждый запрос явно фильтруется по owner_id.
  async function db(table, filters = {}, method = "GET", data, prefer) {
    const url = new URL(root + "/rest/v1/" + table);
    for (const [name, value] of Object.entries(filters)) url.searchParams.set(name, value);
    const result = await upstream(url, {
      method,
      headers: {
        apikey: service, Authorization: "Bearer " + service, "Content-Type": "application/json",
        Prefer: ["return=representation", prefer].filter(Boolean).join(","),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (!result.ok || !Array.isArray(result.data)) throw new Failure("storage_error", 503);
    return result.data;
  }

  async function authenticate(req) {
    const auth = req.headers.get("Authorization");
    if (!auth || !/^Bearer [^\s]+$/.test(auth)) throw new Failure("login_required", 401);
    const result = await upstream(root + "/auth/v1/user", { headers: { apikey: service, Authorization: auth } });
    if (result.status >= 500) throw new Failure("temporary_error", 503);
    if (!result.ok || !uuid.test(result.data?.id ?? "") || result.data.is_anonymous) throw new Failure("login_required", 401);
    return result.data.id;
  }

  const subscription = async (owner) => (await db(subsTable, { owner_id: "eq." + owner, limit: 1 }))[0];
  const publicState = (row) => ({ state: row?.enabled ? "enabled" : row ? "disabled" : "not_linked" });

  async function ordersOf(owner) {
    return db("orders", {
      owner_id: "eq." + owner, deleted_at: "is.null",
      select: "id,owner_id,title,amount,status,due_date,payment_date,delivered_at,paid_at", limit: "5000",
    });
  }

  // true — доставлено; "blocked" — пользователь остановил бота; иначе ошибка.
  async function send(chatId, text) {
    const result = await upstream("https://api.telegram.org/bot" + botToken + "/sendMessage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: [[{ text: "Открыть CRM", web_app: { url: site.href } }]] },
      }),
    });
    if (result.ok && result.data?.ok) return true;
    if (result.status === 403 || result.status === 400 && /chat not found/i.test(result.data?.description ?? "")) return "blocked";
    throw new Failure("telegram_unavailable", 502);
  }

  async function disable(owner) {
    await db(subsTable, { owner_id: "eq." + owner }, "PATCH", { enabled: false, updated_at: new Date(now()).toISOString() });
  }

  async function link(owner, initData) {
    const tgUser = await verifyInitData(initData, botToken, Math.floor(now() / 1000));
    const stamp = new Date(now()).toISOString();
    // Один чат получает сводку только одного аккаунта: новая привязка снимает старую.
    await db(subsTable, { chat_id: "eq." + tgUser.id, owner_id: "neq." + owner }, "DELETE");
    await db(subsTable, { on_conflict: "owner_id" }, "POST",
      { owner_id: owner, chat_id: tgUser.id, enabled: true, updated_at: stamp }, "resolution=merge-duplicates");
    const sent = await send(tgUser.id, "Утренняя сводка Pocket CRM включена. Сообщение будет приходить раз в день. Выключить её можно в профиле CRM.");
    if (sent === "blocked") { await disable(owner); throw new Failure("telegram_blocked", 409); }
    return publicState(await subscription(owner));
  }

  async function preview(owner) {
    const row = await subscription(owner);
    if (!row?.enabled) throw new Failure("not_linked", 409);
    const text = buildDigest(await ordersOf(owner), localDay(now(), timeZone)) ?? "Заказов пока нет. Добавьте первый заказ в CRM, и сводка начнёт приходить.";
    const sent = await send(row.chat_id, text);
    if (sent === "blocked") { await disable(owner); throw new Failure("telegram_blocked", 409); }
    return { ...publicState(row), sent: true };
  }

  async function run() {
    const today = localDay(now(), timeZone);
    const rows = await db(subsTable, { enabled: "eq.true", or: "(last_sent_on.is.null,last_sent_on.lt." + today + ")", select: "owner_id,chat_id,last_sent_on", limit: "500" });
    const result = { today, sent: 0, skipped: 0, blocked: 0, failed: 0 };
    for (const row of rows) {
      // Сначала «забираем» строку на сегодня: повторный запуск в тот же день её уже не увидит.
      const claimed = await db(subsTable, { owner_id: "eq." + row.owner_id, enabled: "eq.true", or: "(last_sent_on.is.null,last_sent_on.lt." + today + ")" },
        "PATCH", { last_sent_on: today });
      if (!claimed.length) { result.skipped++; continue; }
      try {
        const text = buildDigest(await ordersOf(row.owner_id), today);
        if (!text) { result.skipped++; continue; }
        const sent = await send(row.chat_id, text);
        if (sent === "blocked") { await disable(row.owner_id); result.blocked++; } else result.sent++;
      } catch {
        result.failed++;
        // Сообщение не ушло: возвращаем прежнюю дату, чтобы повторный запуск в этот день отправил сводку.
        await db(subsTable, { owner_id: "eq." + row.owner_id, last_sent_on: "eq." + today }, "PATCH",
          { last_sent_on: row.last_sent_on ?? null }).catch(() => {});
      }
    }
    return result;
  }

  return async function handle(req) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
    try {
      configured();
      const body = await req.json().catch(() => ({}));
      if (body.action === "run") {
        if (!cronSecret || !sameText(req.headers.get("x-digest-secret") ?? "", cronSecret)) throw new Failure("forbidden", 403);
        return reply(await run());
      }
      const owner = await authenticate(req);
      if (body.action === "status") return reply(publicState(await subscription(owner)));
      if (body.action === "link") return reply(await link(owner, body.initData));
      if (body.action === "preview") return reply(await preview(owner));
      if (body.action === "disable") { await disable(owner); return reply(publicState(await subscription(owner))); }
      throw new Failure("invalid_request");
    } catch (error) {
      const known = error instanceof Failure;
      return reply({ error: known ? error.message : "temporary_error" }, known ? error.status : 503);
    }
  };
}
