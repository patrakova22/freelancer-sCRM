import { test, expect, ids, schema, asUser, createOrder, updateOrder, mark } from "./helpers/database.js";

// Reproductions, not successful security checks. Mark only the final assertion
// as expected to fail, so unrelated setup failures still fail the test run.
// Strict mode removes the annotations for a failing bug-reproduction run.
function knownIssue(reason) {
  test.fail(process.env.CRM_STRICT_KNOWN_ISSUES !== "1", reason);
}
async function attempt(db, action) {
  await db.exec("SAVEPOINT invalid_action");
  try { await action(); return null; }
  catch (error) { return error; }
  finally { await db.exec("ROLLBACK TO SAVEPOINT invalid_action; RELEASE SAVEPOINT invalid_action"); }
}

test("DB-01: an event must not reference another account's client", async ({ db }) => {
  const error = await attempt(db, () => db.query("INSERT INTO public.events (type,local_day,client_id) VALUES ('client_created','2026-12-09',$1)", [ids.otherClient]));
  knownIssue("events_insert checks order ownership, but does not check client_id ownership.");
  expect(error, "A cross-account client reference must be rejected by RLS").toMatchObject({ code: "42501" });
});

test("DB-02: update RPC must reject negotiation combined with delivery or payment", async ({ db }) => {
  const o = await createOrder(db, { status: "active" });
  await updateOrder(db, o.id, { delivered: true, paid: true });
  const error = await attempt(db, () => updateOrder(db, o.id, { status: "negotiation" }));
  knownIssue("The UI rejects this transition, but update_order accepts it directly.");
  expect(error?.code, "A delivered/paid order cannot return to negotiations").toMatch(/^(23514|P0001)$/);
});

test("DB-03: quick delivery must not bypass the negotiation step", async ({ db }) => {
  const o = await createOrder(db);
  const error = await attempt(db, () => mark(db, o.id, "delivered"));
  knownIssue("mark_order checks ownership, but does not validate the current stage.");
  expect(error?.code, "Delivery must not be recorded before starting work").toMatch(/^(23514|P0001)$/);
});

test("DB-04: reapplying schema must make a previously public attachments bucket private", async ({ db }) => {
  await db.exec("RESET ROLE");
  await db.exec("UPDATE storage.buckets SET public=true WHERE id='attachments'");
  await db.exec(schema);
  await asUser(db, ids.alice);
  const bucket = (await db.query("SELECT public FROM storage.buckets WHERE id='attachments'")).rows[0];
  knownIssue("ON CONFLICT DO NOTHING preserves an existing public bucket. This test does not inspect production settings.");
  expect(bucket.public).toBe(false);
});
