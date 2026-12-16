import { readFile } from "node:fs/promises";
import { test, expect, ids, asUser, createOrder, rejected } from "./helpers/database.js";

test.beforeAll(async ({ engine }) => {
  await engine.exec("CREATE ROLE service_role NOLOGIN NOBYPASSRLS");
  const migration = await readFile(new URL("../supabase/order-deletion.sql", import.meta.url), "utf8");
  await engine.exec(migration);
  await engine.exec(migration);
});

test("the order disappears, its history remains, and only the server can complete the deletion", async ({ db }) => {
  const order = await createOrder(db);
  const lease = "00000000-0000-4000-8000-000000000033";
  const call = "select status from public.calendar_order_operation($1,$2,$3,$4,$5)";
  const run = async (owner, action) => (await db.query(call, [owner, order.id, lease, action, "2026-12-16"])).rows[0].status;

  await rejected(db, call, [ids.alice, order.id, lease, "acquire", "2026-12-16"], "42501");
  await rejected(db, "update public.orders set deleted_at=now() where id=$1", [order.id], "42501");
  await rejected(db, "insert into public.events (order_id,type,local_day) values ($1,'order_deleted','2026-12-16')", [order.id], "42501");
  await db.exec("SET LOCAL ROLE service_role");
  expect(await run(ids.bob, "acquire")).toBe("missing");
  expect(await run(ids.alice, "acquire")).toBe("acquired");
  expect(await run(ids.alice, "acquire")).toBe("busy");
  expect(await run(ids.alice, "delete")).toBe("deleted");
  expect(await run(ids.alice, "acquire")).toBe("missing");

  await asUser(db, ids.alice);
  expect((await db.query("select id from public.orders where id=$1", [order.id])).rows).toEqual([]);
  expect((await db.query("select order_title,type from public.events where order_id=$1 order by type", [order.id])).rows)
    .toEqual([{ order_title: "Landing", type: "order_created" }, { order_title: "Landing", type: "order_deleted" }]);
  await asUser(db, ids.bob);
  expect((await db.query("select id from public.events where order_id=$1", [order.id])).rows).toEqual([]);
});
