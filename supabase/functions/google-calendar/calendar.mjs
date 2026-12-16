const scope = "https://www.googleapis.com/auth/calendar.events.owned";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const nonce = /^[A-Za-z0-9_-]{43}$/;
const connTable = "google_calendar_connections";
const oauthTable = "google_calendar_oauth";
const eventTable = "google_calendar_events";
const oidc = "https://openidconnect.googleapis.com/v1/userinfo";
const googleToken = "https://oauth2.googleapis.com/token";
const calendarEvents = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

class Failure extends Error {
  constructor(code, status = 400) {
    super(code);
    this.status = status;
  }
}

const encode = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const decode = (value) => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
const utf8 = new TextEncoder();
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const digest = async (value) => new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(value)));
const hash = async (value) => encode(await digest(value));
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

async function seal(key, value, context) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const result = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(context) }, key, utf8.encode(value));
  return encode(iv) + "." + encode(new Uint8Array(result));
}

async function unseal(key, value, context) {
  const [iv, encrypted] = value.split(".");
  const result = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode(iv), additionalData: utf8.encode(context) }, key, decode(encrypted));
  return new TextDecoder().decode(result);
}

export function deadlineDates(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) throw new Failure("invalid_date");
  const start = new Date(date + "T00:00:00Z");
  if (!Number.isFinite(start.getTime()) || start.toISOString().slice(0, 10) !== date || date === "9999-12-31" || date.startsWith("0000")) throw new Failure("invalid_date");
  start.setUTCDate(start.getUTCDate() + 1);
  return { start: { date }, end: { date: start.toISOString().slice(0, 10) } };
}

export function createCalendarHandler(env, request = fetch, now = Date.now) {
  const root = env.SUPABASE_URL?.replace(/\/$/, "");
  const site = new URL(env.GOOGLE_CALENDAR_APP_URL || "https://patrakova22.github.io/freelancer-sCRM/");
  const callback = env.GOOGLE_CALENDAR_REDIRECT_URI || root + "/functions/v1/google-calendar";
  const service = env.SUPABASE_SERVICE_ROLE_KEY;
  const anon = env.SUPABASE_ANON_KEY;
  const client = env.GOOGLE_CALENDAR_CLIENT_ID;
  const oauthSecret = env.GOOGLE_CALENDAR_CLIENT_SECRET;
  const keyText = env.GOOGLE_CALENDAR_ENCRYPTION_KEY;
  const cors = {
    "Access-Control-Allow-Origin": site.origin,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
    "Cache-Control": "no-store",
  };
  let key;
  async function encryptionKey() {
    if (!client || !oauthSecret || !keyText) throw new Failure("not_configured", 503);
    const bytes = decode(keyText);
    if (bytes.length !== 32) throw new Failure("not_configured", 503);
    return key ??= crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  const reply = (value, status = 200) => Response.json(value, { status, headers: cors });

  async function upstream(url, options = {}) {
    const response = await request(url, { ...options, signal: AbortSignal.timeout(12000) });
    return { status: response.status, ok: response.ok, data: await response.json().catch(() => null) };
  }

  const dbUsing = (credentials) => async (table, filters = {}, method = "GET", data, resolution) => {
    const url = new URL(root + "/rest/v1/" + table);
    for (const [name, value] of Object.entries(filters)) url.searchParams.set(name, value);
    const result = await upstream(url, {
      method,
      headers: {
        ...credentials, "Content-Type": "application/json",
        Prefer: ["return=representation", resolution].filter(Boolean).join(","),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (table === "rpc/calendar_order_operation" && result.status === 404) throw new Failure("order_service_unavailable", 503);
    if (!result.ok || !Array.isArray(result.data)) throw new Failure("storage_error", 503);
    return result.data;
  };
  const db = dbUsing({ apikey: service, Authorization: "Bearer " + service });

  async function readOrder(owner, id, authorization) {
    if (!anon) throw new Failure("not_configured", 503);
    // Keep order reads subject to the same RLS policies as the CRM.
    const userDb = dbUsing({ apikey: anon, Authorization: authorization });
    const [order] = await userDb("orders", { id: "eq." + id, owner_id: "eq." + owner, select: "id,title,due_date", limit: 1 });
    return order;
  }

  async function connection(owner) {
    const [row] = await db(connTable, { owner_id: "eq." + owner, limit: 1 });
    return row;
  }

  function publicState(row) {
    return { state: row?.state ?? "disconnected", email: row?.state === "connected" ? row.google_email : null, version: row?.version ?? null };
  }

  async function authenticate(req) {
    const auth = req.headers.get("Authorization");
    if (!auth || !/^Bearer [^\s]+$/.test(auth)) throw new Failure("login_required", 401);
    const result = await upstream(root + "/auth/v1/user", { headers: { apikey: service, Authorization: auth } });
    if (result.status >= 500) throw new Failure("temporary_error", 503);
    if (!result.ok || !uuid.test(result.data?.id ?? "") || result.data.is_anonymous) throw new Failure("login_required", 401);
    return result.data.id;
  }

  async function token(fields) {
    const result = await upstream(googleToken, { method: "POST",
      body: new URLSearchParams({ client_id: client, client_secret: oauthSecret, ...fields }),
    });
    if (result.data?.error === "invalid_grant") throw new Failure("invalid_grant", 409);
    if (!result.ok || !result.data?.access_token) throw new Failure("google_unavailable", 502);
    return result.data;
  }

  async function start(owner, browserSecret, secretKey) {
    if (!nonce.test(browserSecret ?? "")) throw new Failure("invalid_request");
    await db(connTable, { on_conflict: "owner_id" }, "POST", { owner_id: owner }, "resolution=ignore-duplicates");
    const connected = await connection(owner);
    if (connected.state === "connected") throw new Failure("already_connected", 409);
    const state = random(), verifier = random();
    const stateHash = await hash(state);
    await db(oauthTable, { on_conflict: "owner_id" }, "POST", {
      owner_id: owner, state_hash: stateHash, browser_hash: await hash(browserSecret),
      connection_version: connected.version, pkce_secret: await seal(secretKey, verifier, stateHash + ":pkce"),
      expires_at: new Date(now() + 10 * 60 * 1000).toISOString(), result: "waiting", code_secret: null,
    }, "resolution=merge-duplicates");
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: client, redirect_uri: callback, response_type: "code", scope: "openid email " + scope,
      state, code_challenge: await hash(verifier), code_challenge_method: "S256", access_type: "offline",
      prompt: "consent select_account",
    }).toString();
    return { url: url.href };
  }

  async function callbackResponse(req, secretKey) {
    const params = new URL(req.url).searchParams;
    const state = params.get("state"), code = params.get("code");
    if (!nonce.test(state ?? "") || (!params.has("error") && (!code || code.length > 4096))) throw new Failure("invalid_callback");
    const stateHash = await hash(state);
    await db(oauthTable, { state_hash: "eq." + stateHash, result: "eq.waiting", expires_at: "gt." + new Date(now()).toISOString() }, "PATCH", {
      result: params.has("error") ? "denied" : "ready",
      code_secret: params.has("error") ? null : await seal(secretKey, code, stateHash + ":code"),
    });
    const target = new URL(site);
    target.searchParams.set("calendar_return", state);
    return new Response(null, { status: 303, headers: { Location: target.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }

  async function finish(owner, body, secretKey) {
    if (!nonce.test(body.state ?? "") || !nonce.test(body.browserSecret ?? "")) throw new Failure("expired_connection", 409);
    const stateHash = await hash(body.state);
    const [attempt] = await db(oauthTable, {
      owner_id: "eq." + owner, state_hash: "eq." + stateHash, browser_hash: "eq." + await hash(body.browserSecret),
      result: "in.(ready,denied)", expires_at: "gt." + new Date(now()).toISOString(),
    }, "DELETE");
    if (!attempt) throw new Failure("expired_connection", 409);
    if (attempt.result === "denied") throw new Failure("consent_denied", 409);
    let auth;
    try {
      auth = await token({ grant_type: "authorization_code", redirect_uri: callback,
        code: await unseal(secretKey, attempt.code_secret, stateHash + ":code"),
        code_verifier: await unseal(secretKey, attempt.pkce_secret, stateHash + ":pkce"),
      });
    } catch (error) {
      if (error.message === "invalid_grant") throw new Failure("expired_connection", 409);
      throw error;
    }
    if (!auth.refresh_token || !auth.scope?.split(" ").includes(scope)) throw new Failure("consent_incomplete", 409);
    const identity = await upstream(oidc, { headers: { Authorization: "Bearer " + auth.access_token } });
    const subject = identity.data?.sub;
    if (!identity.ok || typeof subject !== "string" || !/^[A-Za-z0-9_-]{1,255}$/.test(subject)) throw new Failure("google_unavailable", 502);
    const [row] = await db(connTable, {
      owner_id: "eq." + owner, version: "eq." + attempt.connection_version, state: "neq.connected",
    }, "PATCH", {
      version: crypto.randomUUID(), google_subject: subject,
      google_email: identity.data.email_verified === true ? identity.data.email ?? null : null, state: "connected",
      refresh_secret: await seal(secretKey, auth.refresh_token, owner + ":" + subject),
    });
    if (!row) throw new Failure("connection_changed", 409);
    return publicState(row);
  }

  async function detach(row, state) {
    const [updated] = await db(connTable, { owner_id: "eq." + row.owner_id, version: "eq." + row.version }, "PATCH", {
      refresh_secret: null, version: crypto.randomUUID(), state,
    });
    return updated;
  }

  async function activeToken(row, secretKey) {
    let access;
    try {
      access = await token({ grant_type: "refresh_token",
        refresh_token: await unseal(secretKey, row.refresh_secret, row.owner_id + ":" + row.google_subject),
      });
    } catch (error) {
      if (error.message !== "invalid_grant") throw error;
      const removed = await detach(row, "revoked");
      throw new Failure(removed ? "calendar_revoked" : "connection_changed", 409);
    }
    if (access.scope && !access.scope.split(" ").includes(scope)) {
      const removed = await detach(row, "revoked");
      throw new Failure(removed ? "calendar_revoked" : "connection_changed", 409);
    }
    if (access.refresh_token) {
      const updated = await db(connTable, { owner_id: "eq." + row.owner_id, version: "eq." + row.version,
        refresh_secret: "eq." + row.refresh_secret }, "PATCH", {
        refresh_secret: await seal(secretKey, access.refresh_token, row.owner_id + ":" + row.google_subject),
      });
      if (!updated.length && (await connection(row.owner_id))?.version !== row.version) throw new Failure("connection_changed", 409);
    }
    return access.access_token;
  }

  async function orderContext(owner, row, id, authorization) {
    if (!uuid.test(id ?? "")) throw new Failure("invalid_order");
    if (row?.state !== "connected") throw new Failure(row?.state === "revoked" ? "calendar_revoked" : "calendar_disconnected", 409);
    const order = await readOrder(owner, id, authorization);
    if (!order) throw new Failure("order_not_found", 404);
    const filter = { owner_id: "eq." + owner, google_subject: "eq." + row.google_subject, order_id: "eq." + order.id };
    const [link] = await db(eventTable, filter);
    return { order, filter, link };
  }

  function safeLink(raw) {
    if (!raw) return null;
    try {
      const url = new URL(raw);
      const allowed = url.origin === "https://calendar.google.com"
        || (url.origin === "https://www.google.com" && url.pathname.startsWith("/calendar/"));
      return allowed && !url.username && !url.password ? url.href : null;
    } catch { return null; }
  }

  function eventState(link, order) {
    return { url: safeLink(link?.event_url), eventDate: link?.due_date ?? null, savedDate: order.due_date };
  }

  async function orderOperation(owner, id, lease, action, day = null) {
    const [result] = await db("rpc/calendar_order_operation", {}, "POST", {
      p_owner: owner, p_order: id, p_lease: lease, p_action: action, p_day: day,
    });
    return result?.status;
  }

  async function withOrderLock(owner, id, work) {
    if (!uuid.test(id ?? "")) throw new Failure("invalid_order");
    const lease = crypto.randomUUID();
    const status = await orderOperation(owner, id, lease, "acquire");
    if (status === "missing") return null;
    if (status !== "acquired") throw new Failure("event_retry", 409);
    try {
      return await work(lease);
    } finally {
      // If the worker exits before cleanup, the lease expires.
      await orderOperation(owner, id, lease, "release").catch(() => {});
    }
  }

  async function syncOrder(owner, row, id, secretKey, authorization) {
    const result = await withOrderLock(owner, id, async () => {
      const currentConnection = await connection(owner);
      if (currentConnection?.version !== row?.version) throw new Failure("connection_changed", 409);
      const { order, filter, link } = await orderContext(owner, currentConnection, id, authorization);
      deadlineDates(order.due_date);
      const marker = hex(await digest(owner + ":" + row.google_subject + ":" + order.id));
      // Reserve the Google ID before writing, so a lost response can be retried.
      let savedLink = link;
      if (!savedLink) {
        [savedLink] = await db(eventTable, { on_conflict: "owner_id,google_subject,order_id" }, "POST", {
          owner_id: owner, google_subject: row.google_subject, order_id: order.id, event_id: marker,
        }, "resolution=ignore-duplicates");
      }
      if (!savedLink) throw new Failure("event_retry", 409);
      return writeEvent(owner, row, order, filter, savedLink, marker, secretKey);
    });
    if (!result) throw new Failure("order_not_found", 404);
    return result;
  }

  async function deleteLinkedEvent(owner, orderId, row, link, secretKey) {
    const access = await activeToken(row, secretKey);
    if ((await connection(owner))?.version !== row.version) throw new Failure("connection_changed", 409);
    const url = calendarEvents + "/" + encodeURIComponent(link.event_id);
    const headers = { Authorization: "Bearer " + access };
    const existing = await upstream(url, { method: "GET", headers });
    if ([404, 410].includes(existing.status) || existing.data?.status === "cancelled") return "deleted";
    if (!existing.ok) throw new Failure("google_unavailable", 502);
    const marker = hex(await digest(owner + ":" + row.google_subject + ":" + orderId));
    if (existing.data?.id !== link.event_id || existing.data?.extendedProperties?.private?.crmDeadline !== marker) {
      throw new Failure("event_conflict", 409);
    }
    if (!existing.data.etag) throw new Failure("event_retry", 409);
    const removed = await upstream(url, { method: "DELETE", headers: { ...headers, "If-Match": existing.data.etag } });
    if (removed.status === 412) throw new Failure("event_retry", 409);
    if (!removed.ok && ![404, 410].includes(removed.status)) throw new Failure("google_unavailable", 502);
    return "deleted";
  }

  async function deleteOrder(owner, id, day) {
    deadlineDates(day);
    return await withOrderLock(owner, id, async (lease) => {
      const row = await connection(owner);
      const links = await db(eventTable, { owner_id: "eq." + owner, order_id: "eq." + id });
      const link = row?.state === "connected" && links.find((item) => item.google_subject === row.google_subject);
      let calendar = links.length ? "skipped" : "none";
      if (link) {
        try {
          calendar = await deleteLinkedEvent(owner, id, row, link, await encryptionKey());
          if (links.length > 1) calendar = "skipped";
        } catch (error) {
          if (error.message !== "calendar_revoked") throw error;
          // Consent was revoked. Honor CRM-only deletion with a clear result.
          calendar = "skipped";
        }
      }
      const result = await orderOperation(owner, id, lease, "delete", day);
      if (result !== "deleted") throw new Failure("event_retry", 409);
      return { calendar };
    }) ?? { calendar: "already_deleted" };
  }

  async function writeEvent(owner, row, order, filter, link, marker, secretKey) {
    const dates = deadlineDates(order.due_date);
    const access = await activeToken(row, secretKey);
    if ((await connection(owner))?.version !== row.version) throw new Failure("connection_changed", 409);
    const eventRequest = (url, method = "GET", event, etag) => upstream(url, {
      method, headers: { Authorization: "Bearer " + access, "Content-Type": "application/json",
        ...(etag ? { "If-Match": etag } : {}) },
      body: event === undefined ? undefined : JSON.stringify(event),
    });
    const googleError = async (result) => {
      const reasons = result.data?.error?.errors ?? [];
      if (result.status === 401 || reasons.some((e) => e.reason === "insufficientPermissions")) {
        const removed = await detach(row, "revoked");
        throw new Failure(removed ? "calendar_revoked" : "connection_changed", 409);
      }
      if (result.status === 403 && !result.data?.error?.errors?.some((e) => /limit|quota/i.test(e.reason ?? ""))) throw new Failure("calendar_permission", 409);
      if ([409, 412, 429].includes(result.status)) throw new Failure("event_retry", 409);
      throw new Failure("google_unavailable", 502);
    };
    const eventBody = { ...dates, summary: order.title, extendedProperties: { private: { crmDeadline: marker } } };
    let eventUrl = calendarEvents + "/" + link.event_id;
    let result = await eventRequest(eventUrl);
    if (result.status === 410 || result.data?.status === "cancelled") {
      const [replacement] = await db(eventTable, { ...filter, event_id: "eq." + link.event_id }, "PATCH", {
        event_id: hex(crypto.getRandomValues(new Uint8Array(32))), due_date: null, event_url: null,
      });
      if (!replacement) throw new Failure("event_retry", 409);
      link = replacement;
      eventUrl = calendarEvents + "/" + link.event_id;
      result = { status: 404 };
    }
    let change = "unchanged";
    if (result.status === 404) {
      result = await eventRequest(calendarEvents, "POST", { ...eventBody, id: link.event_id });
      if (result.status === 409) result = await eventRequest(eventUrl);
      else if (result.ok) change = "created";
    }
    if (!result.ok) await googleError(result);
    let event = result.data;
    if (event?.status === "cancelled") throw new Failure("event_retry", 409);
    if (event?.id !== link.event_id || event.extendedProperties?.private?.crmDeadline !== marker) throw new Failure("event_conflict", 409);
    if (event.start?.date !== dates.start.date || event.end?.date !== dates.end.date || event.summary !== order.title) {
      if (!event.etag) throw new Failure("event_retry", 409);
      const updated = await eventRequest(eventUrl, "PATCH", { ...dates, summary: order.title }, event.etag);
      if (!updated.ok) await googleError(updated);
      event = updated.data;
      change = "updated";
    }
    const eventLink = safeLink(event?.htmlLink);
    if (!eventLink || event?.id !== link.event_id || event.start?.date !== order.due_date || event.end?.date !== dates.end.date) throw new Failure("event_retry", 409);
    const [saved] = await db(eventTable, { ...filter, event_id: "eq." + link.event_id }, "PATCH", {
      due_date: order.due_date, event_url: eventLink,
    });
    if (!saved) throw new Failure("event_retry", 409);
    if ((await connection(owner))?.version !== row.version) throw new Failure("connection_changed", 409);
    return { ...eventState(saved, order), change };
  }

  return async (req) => {
    try {
      if (req.method === "OPTIONS") {
        return new Response(null, { status: req.headers.get("Origin") === site.origin ? 204 : 403, headers: cors });
      }
      if (!root || !service) throw new Failure("not_configured", 503);
      if (req.method === "GET") return await callbackResponse(req, await encryptionKey());
      if (req.method !== "POST") throw new Failure("invalid_request", 405);
      if (req.headers.get("Origin") !== site.origin) throw new Failure("origin_not_allowed", 403);
      const owner = await authenticate(req);
      const rawBody = await req.text();
      if (rawBody.length > 4096) throw new Failure("invalid_request");
      let body;
      try { body = JSON.parse(rawBody); } catch { throw new Failure("invalid_request"); }
      if (!body || typeof body !== "object") throw new Failure("invalid_request");
      if (body.action === "delete") return reply(await deleteOrder(owner, body.orderId, body.day));
      const secretKey = await encryptionKey();
      if (body.action === "start") return reply(await start(owner, body.browserSecret, secretKey));
      if (body.action === "finish") return reply(await finish(owner, body, secretKey));
      const row = await connection(owner);
      if (body.action === "status") {
        if (row?.state === "connected" && body.verify === true) await activeToken(row, secretKey);
        return reply(publicState(row));
      }
      if (body.action === "disconnect") {
        if (!row || row.state !== "connected") return reply(publicState(row));
        const updated = await detach(row, "disconnected");
        if (!updated) throw new Failure("connection_changed", 409);
        return reply(publicState(updated));
      }
      if (body.action === "sync") return reply(await syncOrder(owner, row, body.orderId, secretKey, req.headers.get("Authorization")));
      if (body.action === "order") {
        const { order, link } = await orderContext(owner, row, body.orderId, req.headers.get("Authorization"));
        return reply(eventState(link, order));
      }
      throw new Failure("invalid_request");
    } catch (error) {
      return error instanceof Failure
        ? reply({ error: error.message }, error.status)
        : reply({ error: "temporary_error" }, 503);
    }
  };
}
