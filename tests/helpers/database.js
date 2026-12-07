import { test as base, expect } from "@playwright/test";
import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";

export const schema = await readFile(new URL("../../schema.sql", import.meta.url), "utf8");
export const ids = {
  alice: "00000000-0000-4000-8000-000000000001", bob: "00000000-0000-4000-8000-000000000002",
  client: "00000000-0000-4000-8000-000000000011", otherClient: "00000000-0000-4000-8000-000000000012",
  request: "00000000-0000-4000-8000-000000000021"
};

// Only Supabase-owned infrastructure is supplied here. Application tables,
// constraints, policies and RPCs are loaded verbatim from schema.sql.
// This models JWT identity and Storage SQL tables, not Auth/Storage HTTP services.
const bootstrap = `
CREATE ROLE authenticated NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE anon NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
GRANT USAGE ON SCHEMA public, auth TO authenticated, anon;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, anon;
CREATE SCHEMA storage;
CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean DEFAULT false, file_size_limit bigint);
CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets(id), name text NOT NULL, UNIQUE(bucket_id, name));
CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1)-1]
$$;
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA storage TO authenticated, anon;
GRANT ALL ON storage.objects TO authenticated;
GRANT SELECT ON storage.buckets TO authenticated;
`;

export const test = base.extend({
  engine: [async ({}, use) => {
    const pg = await PGlite.create();
    try {
      await pg.exec(bootstrap);
      await pg.exec(schema);
      await use(pg);
    } finally { await pg.close(); }
  }, { scope: "worker" }],
  db: async ({ engine: pg }, use) => {
    await pg.exec("BEGIN");
    try {
      await pg.query("INSERT INTO auth.users VALUES ($1), ($2)", [ids.alice, ids.bob]);
      await pg.query("INSERT INTO public.clients (id, owner_id, name) VALUES ($1, $2, 'Alice client'), ($3, $4, 'Bob client')", [ids.client, ids.alice, ids.otherClient, ids.bob]);
      await asUser(pg, ids.alice);
      await use(pg);
    } finally { await pg.exec("ROLLBACK"); }
  }
});
export { expect };

export async function asUser(pg, uid) {
  await pg.exec("RESET ROLE");
  await pg.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [uid || ""]);
  await pg.exec(uid ? "SET LOCAL ROLE authenticated" : "SET LOCAL ROLE anon");
}
export async function rejected(pg, sql, params, code) {
  // An expected SQL error aborts a transaction. Recover to a savepoint so later
  // assertions verify unchanged data, rather than a transaction-aborted error.
  await pg.exec("SAVEPOINT expected_rejection");
  let error;
  try { await pg.query(sql, params); } catch (caught) { error = caught; }
  finally { await pg.exec("ROLLBACK TO SAVEPOINT expected_rejection; RELEASE SAVEPOINT expected_rejection"); }
  expect(error, "The database must reject this statement").toBeDefined();
  expect(error.code).toBe(code);
}
export async function createOrder(pg, overrides = {}) {
  const o = { request: ids.request, client: ids.client, title: " Landing ", amount: 12500, due: "2026-12-10", payment: "2026-12-12", note: "  Note  ", status: "negotiation", attachments: [], day: "2026-12-09", ...overrides };
  return (await pg.query("SELECT * FROM public.create_order($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", [o.request, o.client, o.title, o.amount, o.due, o.payment, o.note, o.status, JSON.stringify(o.attachments), o.day, o.source ?? null])).rows[0];
}
export async function updateOrder(pg, id, overrides = {}) {
  const o = { client: ids.client, title: "Edited", amount: 12000, due: "2026-12-10", payment: "2026-12-12", note: "", status: "active", attachments: [], delivered: null, paid: null, day: "2026-12-10", ...overrides };
  return (await pg.query("SELECT * FROM public.update_order($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)", [id, o.client, o.title, o.amount, o.due, o.payment, o.note, o.status, JSON.stringify(o.attachments), o.delivered, o.paid, o.day, o.source ?? null])).rows[0];
}
export const mark = async (pg, id, kind, day = "2026-12-09") => (await pg.query("SELECT * FROM public.mark_order($1,$2,$3)", [id, kind, day])).rows[0];
export const eventTypes = async (pg, id) => (await pg.query("SELECT type FROM public.events WHERE order_id = $1 ORDER BY type", [id])).rows.map(r => r.type);
