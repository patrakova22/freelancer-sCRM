import { test, expect, ids, schema, asUser, rejected, createOrder, updateOrder, mark, eventTypes } from "./helpers/database.js";

test("RLS tests actually run as a non-owner role without superuser or bypass privileges", async ({ db }) => {
  const role = (await db.query("SELECT current_user AS name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")).rows[0];
  expect(role).toEqual({ name: "authenticated", rolsuper: false, rolbypassrls: false });
  expect((await db.query("SELECT owner_id FROM public.clients")).rows).toEqual([{ owner_id: ids.alice }]);
});

test("schema can be reapplied without losing rows, policies or RPC functionality", async ({ db }) => {
  const first = await createOrder(db);
  await db.exec("RESET ROLE");
  await db.exec(schema);
  await asUser(db, ids.alice);
  expect((await createOrder(db)).id).toBe(first.id);
  expect(await eventTypes(db, first.id)).toEqual(["order_created"]);
  expect((await db.query("SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('clients','orders','events') ORDER BY relname")).rows.every(r => r.relrowsecurity)).toBe(true);
});

test("anonymous role cannot read private tables or create orders through RPC", async ({ db }) => {
  await asUser(db, null);
  for (const table of ["clients", "orders", "events"]) await rejected(db, `SELECT * FROM public.${table}`, [], "42501");
  await rejected(db, "SELECT * FROM public.create_order($1,$2,'x',1,'2026-12-10','2026-12-10','','active','[]','2026-12-09')", [ids.request, ids.client], "42501");
});

test("two accounts see only their own clients, orders and events, including through RPC", async ({ db }) => {
  const aliceOrder = await createOrder(db);
  await asUser(db, ids.bob);
  expect((await db.query("SELECT id FROM public.clients")).rows).toEqual([{ id: ids.otherClient }]);
  expect((await db.query("SELECT * FROM public.orders")).rows).toEqual([]);
  expect((await db.query("SELECT * FROM public.events")).rows).toEqual([]);
  const bobOrder = await createOrder(db, { client: ids.otherClient });
  expect(bobOrder.id).not.toBe(aliceOrder.id);
  await rejected(db, "SELECT * FROM public.mark_order($1,'paid','2026-12-09')", [aliceOrder.id], "P0001");
  await rejected(db, "SELECT * FROM public.update_order($1,$2,'x',1,'2026-12-10','2026-12-10','','active','[]',false,false,'2026-12-09')", [aliceOrder.id, ids.otherClient], "P0001");
  await asUser(db, ids.alice);
  expect((await db.query("SELECT id FROM public.orders")).rows).toEqual([{ id: aliceOrder.id }]);
});

test("RLS rejects spoofed owners, ownership changes and orders linked to another account's client", async ({ db }) => {
  await rejected(db, "INSERT INTO public.clients (owner_id,name) VALUES ($1,'Spoof')", [ids.bob], "42501");
  await rejected(db, "UPDATE public.clients SET owner_id=$1 WHERE id=$2", [ids.bob, ids.client], "42501");
  await rejected(db, "INSERT INTO public.orders (request_id,client_id,title,amount,due_date,payment_date) VALUES ($1,$2,'x',1,'2026-12-10','2026-12-10')", [ids.request, ids.otherClient], "42501");
  const o = await createOrder(db);
  await rejected(db, "UPDATE public.orders SET client_id=$1 WHERE id=$2", [ids.otherClient, o.id], "42501");
  await rejected(db, "UPDATE public.orders SET owner_id=$1 WHERE id=$2", [ids.bob, o.id], "42501");
  expect((await db.query("UPDATE public.clients SET name='Hacked' WHERE id=$1 RETURNING *", [ids.otherClient])).rows).toEqual([]);
});

test("events cannot impersonate an owner or reference someone else's order and are immutable to clients", async ({ db }) => {
  await asUser(db, ids.bob);
  const foreign = await createOrder(db, { client: ids.otherClient });
  await asUser(db, ids.alice);
  await rejected(db, "INSERT INTO public.events (type,local_day,owner_id) VALUES ('app_opened','2026-12-09',$1)", [ids.bob], "42501");
  await rejected(db, "INSERT INTO public.events (type,local_day,order_id) VALUES ('payment_marked','2026-12-09',$1)", [foreign.id], "42501");
  await db.query("SELECT public.log_app_open('2026-12-09')");
  await rejected(db, "UPDATE public.events SET local_day='2026-12-10'", [], "42501");
  for (const table of ["clients", "orders", "events"]) await rejected(db, `DELETE FROM public.${table}`, [], "42501");
});

test("repeated create uses one order/event and preserves the first payload", async ({ db }) => {
  const first = await createOrder(db);
  const retry = await createOrder(db, { title: "Different", amount: 1 });
  expect(retry.id).toBe(first.id);
  expect(retry).toMatchObject({ title: "Landing", amount: 12500, note: "Note", owner_id: ids.alice });
  expect(await eventTypes(db, first.id)).toEqual(["order_created"]);
  expect((await db.query("SELECT count(*)::int AS n FROM public.orders")).rows[0].n).toBe(1);
});

test("mark RPCs are idempotent and preserve original actual dates on retry", async ({ db }) => {
  const o = await createOrder(db);
  for (const kind of ["started", "delivered", "paid"]) {
    const first = await mark(db, o.id, kind);
    const retry = await mark(db, o.id, kind, "2026-12-10");
    expect(retry).toEqual(first);
  }
  expect(await eventTypes(db, o.id)).toEqual(["order_created", "order_delivered", "order_started", "payment_marked"]);
  await rejected(db, "SELECT * FROM public.mark_order($1,'invalid','2026-12-09')", [o.id], "P0001");
});

test("update RPC records state changes, supports prepayment, null-as-unchanged and clearing both actual dates", async ({ db }) => {
  const o = await createOrder(db);
  const paid = await updateOrder(db, o.id, { paid: true });
  expect(paid.paid_at).not.toBeNull();
  expect(paid.delivered_at).toBeNull();
  const unchanged = await updateOrder(db, o.id, { day: "2026-12-11" });
  expect(unchanged.paid_on).toEqual(paid.paid_on);
  expect(unchanged.paid_at).toEqual(paid.paid_at);
  await updateOrder(db, o.id, { delivered: true });
  const cleared = await updateOrder(db, o.id, { delivered: false, paid: false });
  expect(cleared).toMatchObject({ delivered_at: null, delivered_on: null, paid_at: null, paid_on: null, note: null });
  const types = await eventTypes(db, o.id);
  expect(types.filter(t => t === "payment_marked")).toHaveLength(1);
  expect(types.filter(t => t === "order_started")).toHaveLength(1);
  expect(types).toContain("payment_unmarked");
  expect(types).toContain("delivery_unmarked");
  expect(types.filter(t => t === "order_updated")).toHaveLength(4);
});

test("daily opening is deduplicated per account and local date", async ({ db }) => {
  for (const day of ["2026-12-09", "2026-12-09", "2026-12-10"]) await db.query("SELECT public.log_app_open($1)", [day]);
  expect((await db.query("SELECT count(*)::int AS n FROM public.events")).rows[0].n).toBe(2);
  await asUser(db, ids.bob);
  await db.query("SELECT public.log_app_open('2026-12-09')");
  expect((await db.query("SELECT count(*)::int AS n FROM public.events")).rows[0].n).toBe(1);
});

test("RPC failure rolls back the order together with its event", async ({ db }) => {
  await rejected(db, "SELECT * FROM public.create_order($1,$2,'x',1,'2026-12-10','2026-12-10','','active','[]',NULL)", [ids.request, ids.client], "23502");
  expect((await db.query("SELECT * FROM public.orders")).rows).toEqual([]);
  expect((await db.query("SELECT * FROM public.events")).rows).toEqual([]);
});

for (const [field, value] of [["name", " "], ["name", "x".repeat(81)], ["contact", "x".repeat(121)], ["note", "x".repeat(501)], ["source", "unknown"], ["kind", "unknown"]]) {
  test(`client constraint rejects ${field}=${value.length > 10 ? `length ${value.length}` : JSON.stringify(value)}`, async ({ db }) => {
    await rejected(db, `UPDATE public.clients SET ${field}=$1 WHERE id=$2`, [value, ids.client], "23514");
  });
}

for (const [field, value] of [["amount", 0], ["amount", 100000000], ["title", " "], ["title", "x".repeat(121)], ["status", "done"], ["note", "x".repeat(501)], ["attachments", JSON.stringify(Array(21).fill({ type: "link" }))]]) {
  test(`order constraint rejects ${field}=${String(value).length > 20 ? "oversized value" : JSON.stringify(value)}`, async ({ db }) => {
    const o = await createOrder(db);
    await rejected(db, `UPDATE public.orders SET ${field}=$1 WHERE id=$2`, [value, o.id], "23514");
  });
}

test("valid boundary values, 20 attachments and enum values are accepted", async ({ db }) => {
  await db.query("UPDATE public.clients SET name=$1,contact=$2,note=$3,kind='company',source='referral' WHERE id=$4", ["x".repeat(80), "x".repeat(120), "x".repeat(500), ids.client]);
  const o = await createOrder(db, { title: "x".repeat(120), amount: 99999999, attachments: Array(20).fill({ type: "link", url: "https://example.test/" }) });
  expect(o.amount).toBe(99999999);
  expect(o.attachments).toHaveLength(20);
  await db.query("UPDATE public.orders SET amount=1 WHERE id=$1", [o.id]);
});

test("Storage policies isolate read/write/delete, reject another bucket and reject moving to someone else's folder", async ({ db }) => {
  const own = ids.alice + "/order/brief.txt", foreign = ids.bob + "/order/brief.txt";
  await db.query("INSERT INTO storage.objects (bucket_id,name) VALUES ('attachments',$1)", [own]);
  expect((await db.query("UPDATE storage.objects SET name=name WHERE name=$1 RETURNING name", [own])).rows).toEqual([{ name: own }]);
  await rejected(db, "INSERT INTO storage.objects (bucket_id,name) VALUES ('attachments',$1)", [foreign], "42501");
  await rejected(db, "INSERT INTO storage.objects (bucket_id,name) VALUES ('other',$1)", [own], "42501");
  await rejected(db, "UPDATE storage.objects SET name=$1 WHERE name=$2", [foreign, own], "42501");
  await asUser(db, ids.bob);
  expect((await db.query("SELECT * FROM storage.objects")).rows).toEqual([]);
  expect((await db.query("DELETE FROM storage.objects WHERE name=$1 RETURNING *", [own])).rows).toEqual([]);
  await asUser(db, ids.alice);
  expect((await db.query("DELETE FROM storage.objects WHERE name=$1 RETURNING *", [own])).rows).toHaveLength(1);
  expect((await db.query("SELECT public,file_size_limit FROM storage.buckets WHERE id='attachments'")).rows[0]).toEqual({ public: false, file_size_limit: 10485760 });
});
