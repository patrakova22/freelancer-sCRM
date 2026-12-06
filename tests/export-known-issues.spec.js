import { test, expect } from "./helpers/app.js";
import { local, client, order, event, nav } from "./helpers/crm.js";

test("CSV-01: exported untrusted titles must not be interpreted as spreadsheet formulas", async ({ page, app }) => {
  await local(app, page, { clients: [client()], orders: [order({ title: "=1+1" })], events: [event({ type: "order_created", order_id: "order-a", client_id: "client-a" })] });
  await nav(page, "metrics");
  const pending = page.waitForEvent("download");
  await page.locator('#view-metrics [data-action="export"]').click();
  const download = await pending, chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  const csv = Buffer.concat(chunks).toString();
  test.fail(process.env.CRM_STRICT_KNOWN_ISSUES !== "1", "CSV quotes do not neutralize spreadsheet formulas in user-supplied values.");
  expect(csv).not.toContain('"=1+1"');
});
