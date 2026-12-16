import assert from "node:assert/strict";
import test from "node:test";
import { createCalendarHandler, deadlineDates } from "../supabase/functions/google-calendar/calendar.mjs";

const app = "https://crm.example.com/app/";
const supabase = "https://crm.supabase.co";
const edge = supabase + "/functions/v1/google-calendar";
const A = "7369c5e0-7de1-4920-9c89-7929ae801dfd";
const B = "a262d4ee-fe15-4f4a-9c6a-9d6c7848826a";
const orderId = "bed8c6b3-892d-402e-a867-88c40ada648a";
const secondOrder = "39b30fa4-2651-42eb-967b-477abef0ec88";
const calendarScope = "https://www.googleapis.com/auth/calendar.events.owned";
const env = {
  SUPABASE_URL: supabase, SUPABASE_ANON_KEY: "test-anon-key", SUPABASE_SERVICE_ROLE_KEY: "test-service-key", GOOGLE_CALENDAR_APP_URL: app,
  GOOGLE_CALENDAR_CLIENT_ID: "test-client", GOOGLE_CALENDAR_CLIENT_SECRET: "test-secret",
  GOOGLE_CALENDAR_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
};

function setup({ config = {}, missingOrderService = false } = {}) {
  const links = [], connections = [], intents = [], orders = [
    { owner_id: A, id: orderId, title: "Тестовый дедлайн", due_date: "2026-12-31" },
    { owner_id: B, id: secondOrder, title: "Второй дедлайн", due_date: "2027-01-02" },
  ];
  const tables = { orders, google_calendar_connections: connections, google_calendar_oauth: intents, google_calendar_events: links };
  const events = new Map(), revoked = new Set(), operations = [], leases = new Map();
  let timestamp = Date.parse("2026-12-13T10:00:00Z");
  let dropNextInsert = false, googleFailed = false;
  let delayInsert;
  const response = (data, status = 200) => Response.json(data, { status });
  async function transport(input, options) {
    const url = new URL(input);
    if (url.origin === supabase && url.pathname === "/auth/v1/user") {
      const owner = { A, B }[options.headers.Authorization?.slice(7)];
      return owner ? response({ id: owner }) : response({}, 401);
    }
    if (url.origin === supabase) {
      if (url.pathname === "/rest/v1/rpc/calendar_order_operation") {
        if (missingOrderService) return response({}, 404);
        assert.equal(options.headers.Authorization, "Bearer test-service-key");
        const { p_owner, p_order, p_lease, p_action } = JSON.parse(options.body);
        const order = orders.find(item => item.id === p_order && item.owner_id === p_owner && !item.deleted_at);
        if (!order) return response([{ status: "missing" }]);
        const lease = leases.get(p_order);
        if (p_action === "acquire") {
          if (lease) return response([{ status: "busy" }]);
          leases.set(p_order, p_lease);
          return response([{ status: "acquired" }]);
        }
        if (lease !== p_lease) return response([{ status: "busy" }]);
        leases.delete(p_order);
        if (p_action === "release") return response([{ status: "released" }]);
        assert.equal(p_action, "delete");
        order.deleted_at = true;
        return response([{ status: "deleted" }]);
      }
      const table = url.pathname.split("/").at(-1);
      const list = tables[table];
      assert.ok(list, url.href);
      let visibleRows = list;
      if (table === "orders") {
        const owner = { A, B }[options.headers.Authorization?.slice(7)];
        if (!owner || options.headers.apikey !== "test-anon-key" || options.method !== "GET") return response({}, 403);
        visibleRows = list.filter((row) => row.owner_id === owner && !row.deleted_at);
      } else {
        assert.equal(options.headers.Authorization, "Bearer test-service-key");
      }
      const filters = [...url.searchParams].filter(([key]) => !["limit", "select", "on_conflict"].includes(key));
      const matches = visibleRows.filter((row) => filters.every(([key, value]) => {
        if (key === "or") return !row.sync_until || row.sync_until < value.split("sync_until.lt.")[1].slice(0, -1);
        if (value.startsWith("eq.")) return String(row[key]) === value.slice(3);
        if (value.startsWith("neq.")) return String(row[key]) !== value.slice(4);
        if (value.startsWith("in.(")) return value.slice(4, -1).split(",").includes(row[key]);
        if (value.startsWith("gt.")) return row[key] > value.slice(3);
        throw new Error(value);
      }));
      if (options.method === "GET") return response(matches);
      if (options.method === "DELETE") {
        for (const row of matches) list.splice(list.indexOf(row), 1);
        return response(matches);
      }
      const data = JSON.parse(options.body);
      if (options.method === "PATCH") return response(matches.map((row) => Object.assign(row, data)));
      const keys = url.searchParams.get("on_conflict").split(",");
      const existing = list.find((row) => keys.every((key) => row[key] === data[key]));
      if (existing && options.headers.Prefer.includes("ignore-duplicates")) return response([]);
      if (existing) return response([Object.assign(existing, data)]);
      if (list === connections) Object.assign(data, { version: crypto.randomUUID(), state: "disconnected" });
      list.push(data);
      return response([data]);
    }
    if (url.hostname === "oauth2.googleapis.com") {
      if (options.body.get("grant_type") === "authorization_code") {
        const subject = options.body.get("code");
        assert.ok(options.body.get("code_verifier"));
        return response({ access_token: "access-" + subject, refresh_token: "refresh-" + subject, scope: calendarScope });
      }
      const refresh = options.body.get("refresh_token");
      const subject = refresh.slice(8);
      return revoked.has(subject) ? response({ error: "invalid_grant" }, 400)
        : response({ access_token: "access-" + subject });
    }
    if (url.hostname === "openidconnect.googleapis.com") {
      const sub = options.headers.Authorization.slice(14);
      return response({ sub, email: sub + "@example.com", email_verified: true });
    }
    assert.equal(url.hostname, "www.googleapis.com");
    const google = options.headers.Authorization.slice(14);
    const id = url.pathname.endsWith("/events") ? null : url.pathname.split("/").at(-1);
    const body = options.body ? JSON.parse(options.body) : null;
    const eventKey = google + ":" + (id || body.id);
    const event = events.get(eventKey);
    operations.push([google, options.method, eventKey]);
    if (googleFailed) return response({}, 503);
    if (options.method === "GET") return response(event || {}, event ? 200 : 404);
    if (options.method === "POST") {
      if (delayInsert) await delayInsert;
      if (events.has(eventKey)) return response({}, 409);
      const created = { ...body, status: "confirmed", etag: '"1"', htmlLink: (google === "googleA" ? "https://www.google.com" : "https://calendar.google.com") + "/calendar/event?eid=" + body.id };
      events.set(eventKey, created);
      if (dropNextInsert) { dropNextInsert = false; throw new Error("lost_response"); }
      return response(created);
    }
    assert.equal(options.headers["If-Match"], event.etag);
    if (options.method === "DELETE") {
      events.delete(eventKey);
      return new Response(null, { status: 204 });
    }
    Object.assign(event, body, { etag: '"2"' });
    return response(event);
  }

  const handler = createCalendarHandler({ ...env, ...config }, transport, () => timestamp);
  const post = (who, action, input = {}, origin = new URL(app).origin) => handler(new Request(edge, {
    method: "POST", headers: { Origin: origin, Authorization: "Bearer " + who },
    body: JSON.stringify({ action, ...input }),
  }));
  const browserSecret = Buffer.alloc(32, 3).toString("base64url");
  async function begin(who, secret = browserSecret) {
    const result = await post(who, "start", { browserSecret: secret });
    assert.equal(result.status, 200);
    const url = new URL((await result.json()).url);
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    return url.searchParams.get("state");
  }
  async function result(state, subject) {
    const url = new URL(edge);
    url.searchParams.set("state", state);
    url.searchParams.set(subject ? "code" : "error", subject || "access_denied");
    const response = await handler(new Request(url));
    assert.equal(response.status, 303);
    const target = new URL(response.headers.get("location"));
    assert.equal(target.origin, new URL(app).origin);
    assert.equal(target.searchParams.get("calendar_return"), state);
    assert.equal(target.searchParams.has("code"), false);
  }
  async function connect(who, google) {
    const state = await begin(who);
    await result(state, google);
    const reply = await post(who, "finish", { state, browserSecret });
    assert.equal(reply.status, 200);
    assert.equal((await reply.json()).email, google + "@example.com");
  }
  return {
    handler, post, begin, result, connect, browserSecret, orders, links, connections, events, revoked, operations,
    advance: (ms) => { timestamp += ms; },
    dropInsertResponse: () => { dropNextInsert = true; },
    setGoogleFailure: (value) => { googleFailed = value; },
    holdInsert: (value) => { delayInsert = value; },
  };
}

test("all-day dates stay in their calendar day at month, leap-day, and year boundaries", () => {
  assert.deepEqual(deadlineDates("2026-12-31"), { start: { date: "2026-12-31" }, end: { date: "2027-01-01" } });
  assert.equal(deadlineDates("2028-02-29").end.date, "2028-03-01");
  assert.throws(() => deadlineDates("2027-02-29"), /invalid_date/);
  assert.throws(() => deadlineDates(null), /invalid_date/);
});

test("OAuth binds callback to the original CRM account and browser; success is single use", async () => {
  const { post, begin, result, browserSecret, connections } = setup();
  const state = await begin("A");
  await result(state, "googleA");
  await result(state, "other");
  const payload = { state, browserSecret };
  assert.equal((await post("B", "finish", payload)).status, 409);
  assert.equal((await post("A", "finish", { ...payload, browserSecret: "z".repeat(43) })).status, 409);
  const reply = await post("A", "finish", payload);
  assert.equal((await reply.json()).email, "googleA@example.com");
  assert.equal((await post("A", "finish", payload)).status, 409);
  assert.ok(connections[0].refresh_secret.includes("."));
  assert.equal(connections[0].refresh_secret.includes("refresh-googleA"), false);
  assert.equal((await post("A", "status", {}, "https://unrelated.example")).status, 403);
  assert.equal((await post("bad", "status")).status, 401);
});

test("cancelled, expired, and superseded OAuth attempts leave the profile disconnected", async () => {
  const { begin, result, post, browserSecret, advance } = setup();
  const denied = await begin("A");
  await result(denied);
  assert.equal((await (await post("A", "finish", { state: denied, browserSecret })).json()).error, "consent_denied");
  const superseded = await begin("A");
  const state = await begin("A");
  await result(superseded, "googleA");
  assert.equal((await post("A", "finish", { state: superseded, browserSecret })).status, 409);
  advance(601000);
  await result(state, "googleA");
  assert.equal((await post("A", "finish", { state, browserSecret })).status, 409);
  assert.equal((await (await post("A", "status")).json()).state, "disconnected");
});

test("writes only the owner's orders to their own Google account; repeat and date edits reuse the event", async () => {
  const { connect, post, orders, links, events } = setup();
  await connect("A", "googleA");
  await connect("B", "googleB");
  assert.equal((await post("B", "sync", { orderId })).status, 404);
  assert.equal((await post("A", "order", { orderId })).status, 200);
  const first = await (await post("A", "sync", { orderId })).json();
  assert.equal(first.change, "created");
  assert.equal((await (await post("A", "sync", { orderId })).json()).change, "unchanged");
  assert.equal((await (await post("B", "sync", { orderId: secondOrder })).json()).change, "created");
  orders[0].due_date = "2027-01-02";
  const updated = await (await post("A", "sync", { orderId })).json();
  assert.equal(updated.change, "updated");
  assert.equal(updated.url, first.url);
  assert.equal(events.size, 2);
  assert.equal(links[0].due_date, "2027-01-02");
  assert.ok([...events.keys()].some((key) => key.startsWith("googleB:")));
});

test("a lost response, temporary Google failure and single-flight writes recover without duplicates", async () => {
  const { connect, post, events, operations, holdInsert, dropInsertResponse, setGoogleFailure } = setup();
  await connect("A", "googleA");
  let release;
  holdInsert(new Promise((resolve) => { release = resolve; }));
  dropInsertResponse();
  const one = post("A", "sync", { orderId });
  while (!operations.some((entry) => entry[1] === "POST")) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await (await post("A", "sync", { orderId })).json()).error, "event_retry");
  assert.equal((await (await post("A", "delete", { orderId, day: "2026-12-13" })).json()).error, "event_retry");
  release();
  assert.equal((await one).status, 503);
  setGoogleFailure(true);
  assert.equal((await post("A", "sync", { orderId })).status, 502);
  setGoogleFailure(false);
  assert.equal((await (await post("A", "sync", { orderId })).json()).change, "unchanged");
  assert.equal(events.size, 1);
  assert.equal(operations.filter((entry) => entry[1] === "POST").length, 1);
});

test("disconnect and revocation remove credentials and preserve links for the same Google account", async () => {
  const { connect, post, links, connections, events, revoked } = setup();
  await connect("A", "googleA");
  const first = await (await post("A", "sync", { orderId })).json();
  assert.equal((await (await post("A", "disconnect")).json()).state, "disconnected");
  assert.equal(connections[0].refresh_secret, null);
  assert.equal(links.length, 1);
  await connect("A", "googleA");
  assert.equal((await (await post("A", "sync", { orderId })).json()).url, first.url);
  revoked.add("googleA");
  assert.equal((await (await post("A", "status", { verify: true })).json()).error, "calendar_revoked");
  assert.equal(connections[0].refresh_secret, null);
  assert.equal(events.size, 1);
  await connect("A", "googleB");
  assert.equal((await (await post("A", "order", { orderId })).json()).url, null);
  assert.equal((await (await post("A", "sync", { orderId })).json()).change, "created");
  assert.equal(events.size, 2);
  assert.equal(links.length, 2);
});

test("explicit sync restores an event Google marked as deleted", async () => {
  const { connect, post, events } = setup();
  await connect("A", "googleA");
  const first = await (await post("A", "sync", { orderId })).json();
  [...events.values()][0].status = "cancelled";
  const restored = await (await post("A", "sync", { orderId })).json();
  assert.equal(restored.change, "created");
  assert.notEqual(restored.url, first.url);
  assert.equal([...events.values()].filter((event) => event.status === "confirmed").length, 1);
});

test("deletion retries a calendar failure, removes only the linked event and is idempotent", async () => {
  const { connect, post, orders, events, setGoogleFailure } = setup();
  const deletion = { orderId, day: "2026-12-13" };
  await connect("A", "googleA");
  await post("A", "sync", { orderId });
  assert.equal(events.size, 1);
  assert.equal((await (await post("B", "delete", deletion)).json()).calendar, "already_deleted");
  assert.equal(events.size, 1);
  setGoogleFailure(true);
  assert.equal((await post("A", "delete", deletion)).status, 502);
  assert.equal(orders[0].deleted_at, undefined);
  setGoogleFailure(false);
  assert.equal((await (await post("A", "delete", deletion)).json()).calendar, "deleted");
  assert.equal(events.size, 0);
  assert.equal(orders[0].deleted_at, true);
  assert.equal((await (await post("A", "delete", deletion)).json()).calendar, "already_deleted");
  assert.equal((await post("A", "sync", { orderId })).status, 404);
});

test("disconnected account deletes only the CRM order", async () => {
  const { connect, post, orders, events, operations } = setup();
  await connect("A", "googleA");
  await post("A", "sync", { orderId });
  await post("A", "disconnect");
  const count = operations.length;
  assert.equal((await (await post("A", "delete", { orderId, day: "2026-12-13" })).json()).calendar, "skipped");
  assert.equal(orders[0].deleted_at, true);
  assert.equal(events.size, 1);
  assert.equal(operations.length, count);
});

test("deletion of an unlinked order needs authentication but no Google credentials", async () => {
  const { post, orders, operations } = setup({ config: {
    GOOGLE_CALENDAR_CLIENT_ID: "", GOOGLE_CALENDAR_CLIENT_SECRET: "", GOOGLE_CALENDAR_ENCRYPTION_KEY: ""
  } });
  const deletion = { orderId, day: "2026-12-13" };
  assert.equal((await post("bad", "delete", deletion)).status, 401);
  assert.equal((await post("A", "start")).status, 503);
  assert.equal((await (await post("A", "delete", deletion)).json()).calendar, "none");
  assert.equal(orders[0].deleted_at, true);
  assert.equal((await (await post("A", "delete", deletion)).json()).calendar, "already_deleted");
  assert.deepEqual(operations, []);
});

test("missing credentials never silently discard the order with a connected event", async () => {
  const { post, orders, connections, links } = setup({ config: { GOOGLE_CALENDAR_ENCRYPTION_KEY: "" } });
  connections.push({ owner_id: A, state: "connected", google_subject: "googleA" });
  links.push({ owner_id: A, order_id: orderId, google_subject: "googleA" });
  const response = await post("A", "delete", { orderId, day: "2026-12-13" });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "not_configured");
  assert.equal(orders[0].deleted_at, undefined);
});

test("missing order service is reported separately from Google failures", async () => {
  const { post, orders } = setup({ missingOrderService: true });
  const response = await post("A", "delete", { orderId, day: "2026-12-13" });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "order_service_unavailable");
  assert.equal(orders[0].deleted_at, undefined);
});

test("missing environment returns a controlled response", async () => {
  const handler = createCalendarHandler({});
  const result = await handler(new Request(edge, { method: "POST" }));
  assert.equal(result.status, 503);
  assert.equal((await result.json()).error, "not_configured");
});
