import { test, expect, ids, schema, asUser, rejected, createOrder, updateOrder } from './helpers/database.js';

test('RPC inherits source for old clients, accepts explicit source and preserves it when omitted on update', async ({ db }) => {
  await db.query("UPDATE clients SET source='exchange' WHERE id=$1", [ids.client]);
  const inherited = (await db.query("SELECT * FROM create_order($1,$2,'x',100,'2026-12-10','2026-12-11','','active','[]','2026-12-09')", [ids.request, ids.client])).rows[0];
  expect(inherited.source).toBe('exchange');
  expect((await updateOrder(db, inherited.id, { source: 'chat' })).source).toBe('chat');
  expect((await updateOrder(db, inherited.id)).source).toBe('chat');
  const explicit = await createOrder(db, { request: '00000000-0000-4000-8000-000000000022', source: 'referral' });
  expect(explicit.source).toBe('referral');
  expect((await createOrder(db, { source: 'other' })).source).toBe('chat');
  expect((await db.query('SELECT source FROM clients WHERE id=$1', [ids.client])).rows[0].source).toBe('exchange');
});

test('database rejects invalid source and cross-account edits', async ({ db }) => {
  const o = await createOrder(db, { source: 'chat' });
  await rejected(db, 'UPDATE orders SET source=$1 WHERE id=$2', ['bad', o.id], '23514');
  await rejected(db, 'UPDATE orders SET source=NULL WHERE id=$1', [o.id], '23502');
  await rejected(db, "SELECT * FROM update_order($1,$2,'x',100,'2026-12-10','2026-12-11','','active','[]',false,false,'2026-12-09','bad')", [o.id, ids.client], '23514');
  await asUser(db, ids.bob);
  expect((await db.query("UPDATE orders SET source='other' WHERE id=$1 RETURNING *", [o.id])).rows).toEqual([]);
});

test('schema upgrades orders without source once and preserves choices on reapplication', async ({ db }) => {
  const o = await createOrder(db);
  await db.query("UPDATE clients SET source='exchange' WHERE id=$1", [ids.client]);
  await db.exec('RESET ROLE');
  await db.exec('ALTER TABLE orders DROP COLUMN source');
  await db.exec(schema);
  expect((await db.query('SELECT source FROM orders WHERE id=$1', [o.id])).rows[0].source).toBe('exchange');
  await db.query("UPDATE orders SET source='chat' WHERE id=$1", [o.id]);
  await db.exec(schema);
  expect((await db.query('SELECT source FROM orders WHERE id=$1', [o.id])).rows[0].source).toBe('chat');
});
