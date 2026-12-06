import { test, expect, ids, asUser, createOrder } from "./helpers/database.js";

test("client updates preserve identity and order links, allow clearing optional fields, and respect RLS", async ({ db }) => {
  const o = await createOrder(db);
  const original = (await db.query("SELECT * FROM public.clients WHERE id=$1", [ids.client])).rows[0];
  const edited = (await db.query("UPDATE public.clients SET name=$1,contact=$2,note=$3 WHERE id=$4 AND owner_id=$5 RETURNING *", ["Новое имя", "@contact", "Новая заметка", ids.client, ids.alice])).rows[0];
  expect(edited).toEqual({ ...original, name: "Новое имя", contact: "@contact", note: "Новая заметка" });
  expect((await db.query("SELECT id,client_id FROM public.orders")).rows).toEqual([{ id: o.id, client_id: ids.client }]);
  expect((await db.query("SELECT count(*)::int AS n FROM public.clients")).rows[0].n).toBe(1);
  expect((await db.query("SELECT type FROM public.events")).rows).toEqual([{ type: "order_created" }]);

  await asUser(db, ids.bob);
  const foreign = await db.query("UPDATE public.clients SET name='Подмена',contact=NULL,note=NULL WHERE id=$1 AND owner_id=$2 RETURNING *", [ids.client, ids.alice]);
  expect(foreign.rows).toEqual([]);
  await asUser(db, ids.alice);
  expect((await db.query("SELECT * FROM public.clients WHERE id=$1", [ids.client])).rows[0]).toEqual(edited);
  const cleared = (await db.query("UPDATE public.clients SET contact=NULL,note=NULL WHERE id=$1 RETURNING *", [ids.client])).rows[0];
  expect(cleared).toEqual({ ...edited, contact: null, note: null });
});
