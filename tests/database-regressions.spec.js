import { test, expect, ids, schema, asUser, rejected, createOrder, updateOrder, mark, eventTypes } from "./helpers/database.js";

async function attempt(db, action) {
  await db.exec("SAVEPOINT invalid_action");
  try { await action(); return null; }
  catch (error) { return error; }
  finally { await db.exec("ROLLBACK TO SAVEPOINT invalid_action; RELEASE SAVEPOINT invalid_action"); }
}

test("DB-01: an event must not reference another account's client", async ({ db }) => {
  const error = await attempt(db, () => db.query("INSERT INTO public.events (type,local_day,client_id) VALUES ('client_created','2026-12-09',$1)", [ids.otherClient]));
  expect(error, "A cross-account client reference must be rejected by RLS").toMatchObject({ code: "42501" });
  const o = await createOrder(db);
  await rejected(db, "INSERT INTO public.events (type,local_day,order_id,client_id) VALUES ('order_updated','2026-12-09',$1,$2)", [o.id, ids.otherClient], "42501");
  await db.query("INSERT INTO public.events (type,local_day,client_id) VALUES ('client_created','2026-12-09',$1)", [ids.client]);
  await db.query("SELECT public.log_app_open('2026-12-09')");
  expect((await db.query("SELECT client_id FROM public.events WHERE type='client_created'")).rows).toEqual([{ client_id: ids.client }]);
});

test("DB-02: update RPC must reject negotiation combined with delivery or payment", async ({ db }) => {
  const o = await createOrder(db, { status: "active" });
  await updateOrder(db, o.id, { delivered: true, paid: true });
  const error = await attempt(db, () => updateOrder(db, o.id, { status: "negotiation" }));
  expect(error?.code, "A delivered/paid order cannot return to negotiations").toMatch(/^(23514|P0001)$/);
});

test("DB-03: quick delivery must not bypass the negotiation step", async ({ db }) => {
  const o = await createOrder(db);
  const error = await attempt(db, () => mark(db, o.id, "delivered"));
  expect(error?.code, "Delivery must not be recorded before starting work").toMatch(/^(23514|P0001)$/);
});

test("DB-04: reapplying schema must make a previously public attachments bucket private", async ({ db }) => {
  const path = ids.alice + "/order/brief.txt";
  await db.query("INSERT INTO storage.objects (bucket_id,name) VALUES ('attachments',$1)", [path]);
  await db.exec("RESET ROLE");
  await db.exec("UPDATE storage.buckets SET public=true,file_size_limit=100000000 WHERE id='attachments'");
  await db.exec("INSERT INTO storage.buckets (id,name,public) VALUES ('unrelated','unrelated',true)");
  await db.exec(schema);
  await asUser(db, ids.alice);
  const bucket = (await db.query("SELECT public,file_size_limit FROM storage.buckets WHERE id='attachments'")).rows[0];
  expect(bucket).toEqual({ public: false, file_size_limit: 10485760 });
  expect((await db.query("SELECT name FROM storage.objects")).rows).toEqual([{ name: path }]);
  expect((await db.query("SELECT public FROM storage.buckets WHERE id='unrelated'")).rows[0].public).toBe(true);
});

for (const flags of [{ delivered: true, paid: false }, { delivered: false, paid: true }, { delivered: true, paid: true }]) {
  test(`DB-02: negotiation rejects delivered=${flags.delivered}/paid=${flags.paid}, but clearing both marks permits it`, async ({ db }) => {
    const o = await createOrder(db, { status: "active" });
    const marked = await updateOrder(db, o.id, flags);
    const events = await eventTypes(db, o.id);
    for (const patch of [{ status: "negotiation" }, { status: "negotiation", ...flags }]) {
      const error = await attempt(db, () => updateOrder(db, o.id, patch));
      expect(error).toMatchObject({ code: "P0001", message: "stage_conflict" });
    }
    expect((await db.query("SELECT * FROM public.orders WHERE id=$1", [o.id])).rows[0]).toEqual(marked);
    expect(await eventTypes(db, o.id)).toEqual(events);
    const cleared = await updateOrder(db, o.id, { status: "negotiation", delivered: false, paid: false });
    expect(cleared).toMatchObject({ status: "negotiation", delivered_at: null, delivered_on: null, paid_at: null, paid_on: null });
  });
}

test("DB-02: direct table writes cannot bypass the negotiation invariant", async ({ db }) => {
  const o = await createOrder(db);
  for (const field of ["delivered_at", "delivered_on", "paid_at", "paid_on"]) {
    await rejected(db, `UPDATE public.orders SET ${field}='2026-12-09' WHERE id=$1`, [o.id], "23514");
  }
  await rejected(db, "INSERT INTO public.orders (request_id,client_id,title,amount,due_date,payment_date,status,paid_at) VALUES (gen_random_uuid(),$1,'Invalid',1,'2026-12-10','2026-12-10','negotiation',now())", [ids.client], "23514");
  expect((await db.query("SELECT status,paid_at,delivered_at FROM public.orders")).rows).toEqual([{ status: "negotiation", paid_at: null, delivered_at: null }]);
});

test("DB-03: quick payment requires delivery; prepayment through the editor still works", async ({ db }) => {
  const o = await createOrder(db);
  for (const kind of ["paid", "delivered"]) {
    expect(await attempt(db, () => mark(db, o.id, kind))).toMatchObject({ code: "P0001", message: "stage_conflict" });
  }
  await mark(db, o.id, "started");
  const events = await eventTypes(db, o.id);
  expect(await attempt(db, () => mark(db, o.id, "paid"))).toMatchObject({ code: "P0001", message: "stage_conflict" });
  expect(await eventTypes(db, o.id)).toEqual(events);
  expect(await attempt(db, () => mark(db, o.id, null))).toMatchObject({ code: "P0001", message: "unknown_kind" });
  const prepaid = await updateOrder(db, o.id, { paid: true });
  expect(prepaid.delivered_at).toBeNull();
  const done = await mark(db, o.id, "delivered");
  expect(done.paid_at).toEqual(prepaid.paid_at);
  expect(done.paid_on).toEqual(prepaid.paid_on);
  expect(done.delivered_at).not.toBeNull();
  expect(await mark(db, o.id, "delivered", "2026-12-12")).toEqual(done);
  expect(await mark(db, o.id, "paid", "2026-12-12")).toEqual(done);
  expect(await mark(db, o.id, "started")).toEqual(done);
  expect((await eventTypes(db, o.id)).filter(t => t === "payment_marked")).toHaveLength(1);
  expect((await eventTypes(db, o.id)).filter(t => t === "order_delivered")).toHaveLength(1);
});

for (const [flags, next, preserved] of [
  [{ paid: true }, "delivered", "paid"],
  [{ delivered: true }, "paid", "delivered"]
]) {
  test(`DB-02/03: schema preserves legacy ${preserved} negotiation data and the next valid action repairs its stage`, async ({ db }) => {
    const o = await createOrder(db, { status: "active" });
    const marked = await updateOrder(db, o.id, flags);
    await db.exec("RESET ROLE; ALTER TABLE public.orders DROP CONSTRAINT orders_stage_marks_check");
    await db.query("UPDATE public.orders SET status='negotiation' WHERE id=$1", [o.id]);
    await db.exec(schema);
    await asUser(db, ids.alice);
    const legacy = (await db.query("SELECT * FROM public.orders WHERE id=$1", [o.id])).rows[0];
    expect(legacy).toEqual({ ...marked, status: "negotiation" });
    const repaired = await mark(db, o.id, next);
    expect(repaired.status).toBe("active");
    expect(repaired[`${preserved}_at`]).toEqual(marked[`${preserved}_at`]);
    expect(repaired[`${preserved}_on`]).toEqual(marked[`${preserved}_on`]);
    expect(repaired.delivered_at).not.toBeNull();
    expect(repaired.paid_at).not.toBeNull();
  });
}
