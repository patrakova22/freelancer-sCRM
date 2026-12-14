import { test, expect, createOrder, eventTypes, mark } from "./helpers/database.js";

test("creating a repeated order persists it separately and leaves the completed order intact", async ({ db }) => {
  const original = await createOrder(db, { status: "active", source: "exchange" });
  await mark(db, original.id, "delivered");
  const completed = await mark(db, original.id, "paid");
  const repeatedFields = {
    request: "00000000-0000-4000-8000-000000000022",
    client: completed.client_id, title: completed.title, amount: completed.amount,
    due: "2026-12-17", payment: "2026-12-20", note: completed.note, status: "active", source: "chat"
  };
  const duplicate = await createOrder(db, repeatedFields);
  expect(duplicate.id).not.toBe(completed.id);
  expect(duplicate).toMatchObject({
    client_id: completed.client_id, title: completed.title, amount: completed.amount,
    due_date: new Date(repeatedFields.due), payment_date: new Date(repeatedFields.payment),
    paid_at: null, paid_on: null, delivered_at: null, delivered_on: null, attachments: []
  });
  expect(await createOrder(db, repeatedFields)).toEqual(duplicate);
  expect((await db.query("SELECT * FROM public.orders WHERE id = $1", [completed.id])).rows).toEqual([completed]);
  expect((await db.query("SELECT id FROM public.orders")).rows).toHaveLength(2);
  expect(await eventTypes(db, duplicate.id)).toEqual(["order_created"]);
});
