import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Handlebars from "handlebars";
import { transportHistoryFixture, transportHistoryApp } from "./fixtures/transport-history.mjs";
import { transportSourceToken } from "../apps/domains/transport-context.js";
import { transportRelevantHolding } from "../data/transport/state.js";
import { transportHistoryPage, TRANSPORT_HISTORY_PAGE_SIZE } from "../apps/domains/transport-view.js";
import { transportHarness, transportRequest } from "./fixtures/transport-v2.mjs";

const f = transportHistoryFixture();
f.append(1000);
const orders = f.holding.special.transportV2.orders;
assert.equal(orders.length, 1000);
const snapshot = JSON.stringify(orders);
const token = () => transportSourceToken(f.data, f.holding);
const original = token();
orders[0].history.push({ kind: "view-only-archive-note" });
assert.equal(token(), original, "completed transport history is irrelevant to transport previews");
orders[0].history.pop();
const stages = orders[0].stages;
Object.defineProperty(orders[0], "stages", { configurable: true, get() { throw new Error("Old history must not be traversed."); } });
assert.equal(token(), original);
const app = await transportHistoryApp(f);
let context = await app._prepareContext({});
assert.equal(context.orders.length, TRANSPORT_HISTORY_PAGE_SIZE);
assert.equal(context.history.pages, 50);
assert.equal(context.orders[0].id, "history-999");
Object.defineProperty(orders[0], "stages", { configurable: true, writable: true, value: stages });
const seen = new Set();
for (let page = 0; page < 50; page++) {
  context = await app._prepareContext({});
  assert.equal(context.history.page, page + 1);
  for (const row of context.orders) { assert.ok(!seen.has(row.id)); seen.add(row.id); }
  if (context.history.next) await app._action(null, { dataset: { action: "transport-history-next" } });
}
assert.equal(seen.size, 1000, "all saved orders remain accessible by normal page actions");
await app._action(null, { dataset: { action: "transport-history-previous" } });
assert.equal((await app._prepareContext({})).history.page, 49);
assert.equal(JSON.stringify(orders), snapshot, "reading and pagination never rewrite the archive");

const unfinished = [
  { id: "active", status: "travelling" },
  { id: "return", status: "delivered", ownShipId: "ship", shipReleased: false, shipCostsReconciled: true },
  { id: "bill", status: "lost", ownShipId: "ship", shipReleased: false, shipCostsReconciled: false, fundingNeededCopper: 5 }
].map(extra => ({ ...structuredClone(orders[0]), ...extra }));
orders.push(...unfinished);
const render = Handlebars.compile(readFileSync(new URL("../../templates/transport-app.hbs", import.meta.url), "utf8"));
const mixed = await app._prepareContext({});
// Foundry registers a count helper which takes precedence over bare field names.
const schedule = render({
  ...mixed, hasRequest: true,
  selected: { stages: [{ count: 2, multiRun: true }] },
  orders: mixed.orders.slice(0, 1)
}, { helpers: { count: () => 0, checked: () => null } });
assert.match(schedule, /ходок: 2/);
assert.match(schedule, /Ходки \(2\)/);
const departures = mixed.orders[0].stages[0].departures;
assert.ok(departures.length > 0);
assert.ok(schedule.includes(`отправлений: ${departures.length} ·`));
assert.equal(mixed.activeCount, 3);
assert.equal(mixed.orders.findIndex(row => row.startsHistory), 3);
const html = render(mixed);
assert.match(html, /Незавершённые заказы · 3/);
assert.match(html, /История заказов · 1000/);
assert.match(html, /Страница 49 из 50 · показано 20/);
assert.equal(html.match(/data-action="transport-history-next"/g)?.length, 1);
const last = transportHistoryPage([...orders, { status: "cancelled" }], 50);
assert.equal(last.history.shown, 1);
assert.equal(last.activeCount, 3);
for (const page of [0, 25, 49]) {
  const view = transportHistoryPage(orders, page);
  for (const row of unfinished) assert.ok(view.orders.includes(row), "active cargo, return and unpaid adjustments stay on every page");
}
assert.deepEqual(transportRelevantHolding(f.holding).special.transportV2.orders.map(row => row.id), ["active", "return", "bill"]);
const prior = token();
unfinished[1].plan.shipReleaseQd = 99999;
assert.notEqual(token(), prior, "an outstanding vessel return is still part of the validation token");
const mutations = [
  () => { f.holding.storage.moneyCopper++; },
  () => { f.holding.storage.resources[0].qty++; },
  () => { f.holding.gm.playersCanUseStorage = false; },
  () => { f.ship.onboardCopper++; },
  () => { f.data.meta.transportV2.runs.push({ id: "other-holding-booking", reservedLoad: 100 }); },
  () => { f.data.catalog.transportV2.regularIntervalQd++; },
  () => { f.data.meta.sharedMarkets = { version: 1, stock: { test: 2 } }; }
];
for (const mutate of mutations) { const before = token(); mutate(); assert.notEqual(token(), before); }

// The separate revision check still rejects stale commands even when only archive data changed.
const h = transportHarness(), request = transportRequest(h.fixture());
const { operation } = await h.book(request, "history-revision-baseline");
const next = { ...operation, operationId: "history-stale-archive", expectedRevision: h.data.meta.revision,
  sourceToken: transportSourceToken(h.data, h.holding) };
h.data.meta.revision++;
const unchanged = structuredClone(h.data);
await assert.rejects(h.execute(next, { userId: "gm" }), /Данные изменились/);
assert.deepEqual(h.data, unchanged);
console.log("Transport history: 1000 real completed orders, no physical runs, bounded page preparation, full archive access, active obligations and stale-command protection passed.");
