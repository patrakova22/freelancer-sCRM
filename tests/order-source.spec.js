import { test, expect } from './helpers/app.js';
import { local, cloud, client, order, db, calls, newOrder, fillOrder, saveOrder, openClient, nav, metricRows } from './helpers/crm.js';

test('new order defaults to client source, preserves manual choice and draft, and can be edited', async ({ page, app }) => {
  await local(app, page, { clients: [client({ source: 'exchange' }), client({ id: 'b', source: 'referral' })] });
  await newOrder(page);
  await expect(page.locator('#order-source')).toHaveValue('exchange');
  await page.locator('#order-client').selectOption('b');
  await expect(page.locator('#order-source')).toHaveValue('referral');
  await page.locator('#order-source').selectOption('chat');
  await page.locator('#order-client').selectOption('client-a');
  await expect(page.locator('#order-source')).toHaveValue('chat');
  await fillOrder(page);
  await page.reload(); await newOrder(page);
  await expect(page.locator('#order-source')).toHaveValue('chat');
  await saveOrder(page);
  expect((await db(page)).orders[0].source).toBe('chat');
  expect((await db(page)).clients[0].source).toBe('exchange');
  await openClient(page);
  await page.locator('#client-orders [data-edit]').click();
  await expect(page.locator('#order-source')).toHaveValue('chat');
  await page.locator('#order-source').selectOption('other');
  await saveOrder(page);
  await page.reload();
  expect((await db(page)).orders[0].source).toBe('other');
});

test('source metrics use each order even when all belong to one client', async ({ page, app }) => {
  await local(app, page, { clients: [client({ source: 'exchange' })], orders: [order({ source: 'chat', amount: 100 }), order({ id: 'b', source: 'referral', amount: 200 })] });
  await nav(page, 'metrics');
  expect((await metricRows(page, 'sources')).map(r => r.slice(1))).toEqual([
    ['0', '0%', '0 ₽'], ['1', '50%', '100 ₽'], ['1', '50%', '200 ₽'], ['0', '0%', '0 ₽']
  ]);
});

test('local backfill happens once and preserves explicit sources', async ({ page, app }) => {
  await local(app, page, { clients: [client({ source: 'exchange' })], orders: [order(), order({ id: 'b', source: 'chat' })] });
  expect((await db(page)).orders.map(o => o.source)).toEqual(['exchange', 'chat']);
  await page.evaluate(() => { const data = JSON.parse(localStorage.getItem('fcrm-local-v3')); data.clients[0].source = 'referral'; localStorage.setItem('fcrm-local-v3', JSON.stringify(data)); });
  await page.reload();
  expect((await db(page)).orders.map(o => o.source)).toEqual(['exchange', 'chat']);
});

test('cloud creation and editing send order source through RPC', async ({ page, app }) => {
  const saved = order({ source: 'chat' });
  await cloud(app, page, { clients: [client({ source: 'exchange' })] }, { replies: {
    create_order: [{ data: saved, rows: { clients: [client({ source: 'exchange' })], orders: [saved] } }],
    update_order: [{ data: { ...saved, source: 'referral' }, rows: { clients: [client()], orders: [{ ...saved, source: 'referral' }] } }]
  } });
  await newOrder(page); await fillOrder(page);
  await page.locator('#order-source').selectOption('chat'); await saveOrder(page);
  expect((await calls(page, 'create_order'))[0].payload.p_source).toBe('chat');
  await openClient(page); await page.locator('#client-orders [data-edit]').click();
  await expect(page.locator('#order-source')).toHaveValue('chat');
  await page.locator('#order-source').selectOption('referral'); await saveOrder(page);
  expect((await calls(page, 'update_order'))[0].payload.p_source).toBe('referral');
});
