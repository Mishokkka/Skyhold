import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { SkyholdData } from "../data/store.js";
import { transportFixture, transportRequest } from "./fixtures/transport-v2.mjs";
import { prepareMarketOutboundContext } from "../apps/market/outbound-context.js";
import { DisclosureState } from "../apps/common/disclosure-state.js";
import { focusMarketOutboundOrder } from "../apps/market/outbound-focus.js";

globalThis.foundry = { applications: { api: { ApplicationV2: class {
  async _prepareContext() { return {}; }
  async _onRender() {}
  render() { return this; }
}, HandlebarsApplicationMixin: (Base) => Base } } };
globalThis.game = { user: { id: "gm", isGM: true }, settings: { get: () => undefined }, modules: new Map() };
const { SkyholdMarketApp } = await import("../apps/market-app.js");
let data = { catalog: {} };
SkyholdData.view = () => data;
const quote = { marketId: "port", marketLabel: "Порт", outboundOffers: [
  { id: "wood", resourceId: "wood", name: "Древесина", demand: 12, unitPriceCopper: 10 }
] };

async function contextFor({ rows = [], orders = [], transportOrders = [], gm = true, quantities = {}, demand = quote } = {}) {
  globalThis.game.user = { id: gm ? "gm" : "player", isGM: gm, active: true };
  globalThis.game.users = { contents: [game.user, { id: "authority", isGM: true, active: true }] };
  globalThis.game.socket = { emit() {} };
  const holding = mergeHoldingDefaults({ id: "village", name: "Поселение", visibility: "public",
    gm: { playersCanUseStorage: true }, storage: { moneyCopper: 1000, resources: rows },
    special: { market: { outbound: { orders } }, transportV2: { version: 2, orders: transportOrders } } });
  const outbound = prepareMarketOutboundContext({ holding, quote: demand, quantities,
    routes: [{ id: "courier", ok: true, freightCopper: 1, deliveryQd: 2 }] });
  const app = new SkyholdMarketApp({ holdingId: holding.id });
  app.outboundQuantities = { ...quantities };
  app.requestRender = () => {};
  app._marketSnapshot = () => ({ data, holding, markets: [], market: demand ? { label: "Порт" } : null, quote: null, outbound });
  const before = JSON.stringify(holding);
  const context = await app._prepareContext({});
  assert.equal(JSON.stringify(holding), before, "Opening or folding a market cannot change world data");
  return { context, app };
}

for (const gm of [true, false]) {
  for (const rows of [[], [{ resourceId: "wood", qty: 8, forSale: false }], [{ resourceId: "wood", qty: 0, forSale: true }]]) {
    const { context } = await contextFor({ rows, gm });
    assert.equal(context.outboundHasForSaleStock, false);
    assert.equal(context.outboundShowSection, false, "No marked positive stock and no orders means no sale footer");
    const hasUnmarked = rows.some((row) => row.qty > 0 && !row.forSale);
    assert.equal(context.outboundNeedsForSaleHint, hasUnmarked, "Unmarked visible stock shows a compact hint pointing to Storage");
  }
  const hiddenOnly = await contextFor({ rows: [{ resourceId: "wood", qty: 8, forSale: false, visibility: "gm" }], gm });
  assert.equal(hiddenOnly.context.outboundNeedsForSaleHint, gm, "Hidden GM-only stock never triggers the outbound hint for players");
  const rows = [{ id: "wood-a", resourceId: "wood", qty: 8, forSale: true }, { id: "wood-b", resourceId: "wood", roomId: "other", qty: 6, forSale: true }];
  const { context, app } = await contextFor({ rows, gm, quantities: { wood: 100 } });
  assert.equal(context.outboundHasForSaleStock, true);
  assert.equal(context.outboundShowSection, true);
  assert.equal(context.outboundStockCount, 1, "Multiple storage rows count as one kind of goods");
  assert.equal(context.outboundSelectedUnits, 12, "The draft remains capped by shared demand");
  assert.equal(app.outboundQuantities.wood, 12, "checkout submits the shown quantity after demand clamps the selection");
  assert.equal(context.outboundOffers[0].canSelect, true, "Authorized players can select stock for the shared checkout");
  assert.equal(context.outboundCanBook, true, "Authorized players can open transport checkout");
  const max = { dataset: { action: "market-outbound-quantity-step", resourceId: "wood", step: "12", available: "12" } };
  if (context.outboundOffers[0].canSelect) {
    app.outboundQuantities.wood = 1;
    await app._onClick({ target: { closest: () => max }, preventDefault() {} }, { contains: () => true });
    assert.equal(app.outboundQuantities.wood, 12, "Visible Max uses the existing capped quantity action");
  }

  const noDemand = await contextFor({ rows, gm, demand: { ...quote, outboundOffers: [] } });
  assert.equal(noDemand.context.outboundHasForSaleStock, true);
  assert.equal(noDemand.context.outboundHasOffers, false);
  assert.equal(noDemand.context.outboundUnavailableForSaleCount, 1);
  assert.equal(noDemand.context.outboundCanBook, false);

  const reserved = await contextFor({ gm, quantities: { wood: 2 },
    rows: [{ id: "reserved-row", resourceId: "wood", qty: 2, forSale: true, batches: [{ id: "batch", qty: 2 }] }],
    transportOrders: [{ id: "reserved-sale", status: "booked", direction: "outbound", dispatched: {},
      cargo: [{ rowId: "reserved-row", resourceId: "wood", batchId: "batch", qty: 2 }] }] });
  assert.equal(reserved.context.outboundHasForSaleStock, true, "Reserved stock remains marked for sale until dispatch");
  assert.equal(reserved.context.outboundOffers[0].available, 0);
  assert.equal(reserved.context.outboundOffers[0].canSelect, false, "Reserved stock cannot be selected twice");
  assert.equal(reserved.context.outboundHasSelection, false);
  assert.equal(reserved.context.hasOutboundOrders, undefined, "tracking lives in the transport window");
  assert.equal(reserved.context.outboundCanBook, false, "fully reserved selection cannot open a payable checkout");

  const knownCollision = { rowId: "shared-row", batchId: "shared-batch", qty: 3 };
  const freeWood = await contextFor({ gm, quantities: { wood: 4 },
    rows: [{ id: "shared-row", resourceId: "wood", qty: 4, forSale: true, batches: [{ id: "shared-batch", qty: 4 }] }],
    transportOrders: [
      { id: "pending-meat", status: "booked", direction: "outbound", cargo: [{ ...knownCollision, lotId: "meat", resourceId: "meat" }] },
      { id: "cancelled-wood", status: "cancelled", direction: "outbound", cargo: [{ ...knownCollision, lotId: "wood", resourceId: "wood" }] }
    ] });
  assert.equal(freeWood.context.outboundOffers[0].available, 4, "the reserve of missing meat does not reduce marketable wood");
  assert.equal(freeWood.context.outboundSelectedUnits, 4, "checkout uses the same free lots as the market and warehouse");
  assert.equal(freeWood.context.openTransportCount, 1, "cancelled orders do not count");
  const returning = await contextFor({ gm, transportOrders: [
    { status: "delivered", ownShipId: "ship", shipReleased: false, shipCostsReconciled: true },
    { status: "lost", fundingNeededCopper: 5 }, { status: "delivered" }
  ] });
  assert.equal(returning.context.openTransportCount, 2, "ship returns and unpaid costs remain open for both roles");

  for (const status of ["booked", "needsResolution", "delivered"]) {
    const { context: tracking } = await contextFor({ gm, orders: [{ id: "sale", status, riskStatus: status, marketLabel: "Порт", revenueCopper: 100 }] });
    assert.equal(tracking.outboundHasForSaleStock, false, "Existing orders do not expose an empty sale composer");
    assert.equal(tracking.outboundShowSection, false, "empty stock does not show the composer; tracking uses the permanent transport button");
    assert.equal(tracking.hasOutboundArchive, undefined);
    assert.equal(tracking.hasOutboundOrders, undefined);
  }
}

class Detail extends globalThis.EventTarget {
  constructor(key) { super(); this.dataset = { fblsDisclosure: key }; this.tagName = "DETAILS"; this.open = false; }
  focus() { this.focused = true; }
}
const states = new DisclosureState();
let composer = new Detail("market-outbound-compose");
states.bind({ querySelectorAll: () => [composer] });
assert.equal(composer.open, false, "A fresh sale starts collapsed");
composer.open = true;
composer.dispatchEvent(new Event("toggle"));
composer = new Detail("market-outbound-compose");
states.bind({ querySelectorAll: () => [composer] });
assert.equal(composer.open, true, "Quantity/insurance/market rerenders preserve the expanded composer");
composer.open = false;
states.bind({ querySelectorAll: () => [] });
composer = new Detail("market-outbound-compose");
states.bind({ querySelectorAll: () => [composer] });
assert.equal(composer.open, false, "An empty stock transition does not forget the user's collapsed state");
const root = { contains: () => true, querySelector: () => composer };
assert.equal(focusMarketOutboundOrder(root, ""), true);
assert.equal(composer.open, true, "Navigation from a ship opens the composer itself before focusing it");
assert.equal(composer.focused, true);
const orders = new Detail("market-outbound-orders");
const order = { dataset: { marketOutboundOrder: 'sale:"[]' }, parentElement: orders, focus() { this.focused = true; } };
assert.equal(focusMarketOutboundOrder({ contains: () => true, querySelectorAll: () => [order] }, 'sale:"[]'), true);
assert.equal(orders.open, true);
assert.equal(order.focused, true);
states.close();

class MarketRoot extends globalThis.EventTarget {
  constructor({ composer = null, orders = [], archive = false } = {}) {
    super();
    this.composer = composer;
    this.orders = orders;
    this.section = composer || orders.length || archive ? { focus() { this.focused = true; } } : null;
  }
  contains() { return true; }
  querySelector(selector) {
    if (selector === "[data-market-outbound-compose]") return this.composer;
    if (selector === "[data-market-outbound-section]") return this.section;
    return null;
  }
  querySelectorAll(selector) {
    if (selector === "[data-market-outbound-order]") return this.orders;
    if (selector === "details[data-gm-section], details[data-fbls-disclosure]") return this.composer ? [this.composer] : [];
    return [];
  }
}

const warnings = [];
globalThis.ui = { notifications: { warn: (message) => warnings.push(message) } };
for (const isGM of [true, false]) {
  const fixture = transportFixture();
  game.user = { id: isGM ? "gm" : "player", isGM };
  data = fixture.data;
  const app = new SkyholdMarketApp({ holdingId: fixture.holding.id });
  app.marketId = transportRequest(fixture, "a", {}, isGM).marketId;
  assert.equal(app._marketSnapshot().market.regionId, "a");
  app.quantities = { stale: 1 };
  app.outboundQuantities = { stale: 2 };
  app.merchantSelections = { stale: "guild" };
  const seq = app._quantityEditSeq;
  data = structuredClone(data);
  data.catalog.eventRegions.find((region) => region.value === "a").marketEnabled = false;
  app._showTransport = () => assert.fail("checkout must not switch markets");
  let render;
  app.requestRender = (options) => { render = options; };
  await app._onBuy();
  assert.match(warnings.pop(), /Выбранный рынок больше недоступен/);
  assert.deepEqual(render, { focus: false });
  assert.deepEqual([app.quantities, app.outboundQuantities, app.merchantSelections], [{}, {}, {}]);
  assert.equal(app._quantityEditSeq, seq + 1);
  assert.equal(app._marketSnapshot().market.regionId, "home");
}
data = { catalog: {} };
for (const gm of [true, false]) {
  for (const status of ["booked", "delivered"]) {
    const { context, app } = await contextFor({ gm, orders: [{ id: "existing-sale", status }] });
    app.element = new MarketRoot({ orders: status === "booked" ? [{ dataset: { marketOutboundOrder: "existing-sale" } }] : [], archive: status === "delivered" });
    app._focusOutbound = true;
    warnings.length = 0;
    await app._onRender(context, {});
    assert.equal(warnings.length, 1, "Existing sales/archive cannot stand in for a missing new-sale composer");
    assert.match(warnings[0], /Отметьте товары/);
    assert.equal(app.element.section.focused, undefined, "Do not focus unrelated tracking when new-sale navigation fails");
    await app._onRender(context, {});
    assert.equal(warnings.length, 1, "The navigation warning is consumed once");
  }
  const { context, app } = await contextFor({ gm, demand: null, rows: [{ resourceId: "wood", qty: 2, forSale: true }] });
  assert.equal(context.hasMarket, false);
  app.element = new MarketRoot();
  app._focusOutbound = true;
  warnings.length = 0;
  await app._onRender(context, {});
  assert.match(warnings[0], /Нет доступного рынка/, "An unreachable market must not be mistaken for unmarked stock");

  app._focusOutboundOrderId = "missing-sale";
  await app._onRender(context, {});
  assert.match(warnings[1], /Продажа уже недоступна/, "A missing referenced order keeps its distinct explanation");
}

const { app: renderedApp, context: renderedContext } = await contextFor({ rows: [{ resourceId: "wood", qty: 2, forSale: true }] });
renderedApp.element = new MarketRoot({ composer: new Detail("market-outbound-compose") });
renderedApp._focusOutbound = true;
warnings.length = 0;
await renderedApp._onRender(renderedContext, {});
assert.equal(renderedApp.element.composer.open, true);
assert.equal(warnings.length, 0);
renderedApp.element = new MarketRoot({ composer: new Detail("market-outbound-compose") });
await renderedApp._onRender(renderedContext, {});
assert.equal(renderedApp.element.composer.open, true, "The actual render hook restores the expanded composer");
renderedApp.element.composer.open = false;
renderedApp.element = new MarketRoot({ composer: new Detail("market-outbound-compose") });
await renderedApp._onRender(renderedContext, {});
assert.equal(renderedApp.element.composer.open, false, "The actual render hook also preserves an explicit collapse");

const template = readFileSync(new URL("../../templates/market-app.hbs", import.meta.url), "utf8");
assert.match(template, /\{\{#if outboundShowSection\}\}\s*<section[^>]+data-market-outbound-section/);
assert.match(template, /\{\{#if outboundHasForSaleStock\}\}\s*<details[^>]+data-market-outbound-compose/);
assert.match(template, /data-action="market-outbound-book"/);
assert.ok(template.includes('name="market-quantity-{{id}}"'));
assert.ok(template.includes('name="market-outbound-quantity-{{resourceId}}"'));
assert.equal(template.match(/data-market-can-order=/g)?.length, 2);
assert.ok(template.includes('data-market-id="{{marketId}}"'));
assert.doesNotMatch(template, /data-market-outbound-ship/, "ship selection belongs to transport checkout");
assert.ok(template.indexOf('data-action="market-transport-orders"') < template.indexOf("{{#if outboundShowSection}}"), "transport tracking is always reachable without for-sale stock");
assert.doesNotMatch(template.match(/<details[^>]+data-market-outbound-compose[^>]*>/)?.[0] ?? "", /\sopen(?:\s|>)/);

// UX-1: Live livestock inbound placement preview & effective room (pure vs mixed cart).
{
  const holding = mergeHoldingDefaults({
    id: "village", name: "Поселение", visibility: "public",
    gm: { playersCanUseStorage: true },
    buildings: { list: [{ id: "barn", name: "Амбар", constructionStatus: "built", status: "Построено", visibility: "public", functions: { storage: true }, storage: { capacity: 200 } }] }
  });
  const inboundQuote = {
    marketId: "port", marketLabel: "Порт",
    offers: [
      { id: "offer-sheep", sourceOfferId: "src-sheep", providerId: "p1", providerLabel: "Фермер", resourceId: "live-sheep", name: "Овца", stock: 5, unit: "гол.", unitPriceCopper: 40, kind: "resource" },
      { id: "offer-wood", sourceOfferId: "src-wood", providerId: "p1", providerLabel: "Фермер", resourceId: "wood", name: "Древесина", stock: 10, unit: "ед.", unitPriceCopper: 5, kind: "material" }
    ]
  };
  const app = new SkyholdMarketApp({ holdingId: holding.id });
  app.targetRoomId = "barn";
  app.quantities = { "offer-sheep": 2 };
  app._marketSnapshot = () => ({ data, holding, markets: [{ id: "port", label: "Порт" }], market: { id: "port", label: "Порт" }, quote: inboundQuote, outbound: null });
  let sent = null;
  app._showTransport = async (opts) => { sent = opts; return opts; };
  const pureCtx = await app._prepareContext({});
  assert.equal(pureCtx.onlyLivestockSelected, true);
  assert.equal(pureCtx.mixedLivestockSelected, false);
  assert.equal(app.targetRoomId, "barn", "pure livestock selection must preserve the user's preferred room");
  await app._openTransport("inbound");
  assert.equal(sent.request.targetRoomId, "outdoors", "pure livestock checkout passes outdoors as targetRoomId");

  app.quantities = { "offer-sheep": 2, "offer-wood": 3 };
  const mixedCtx = await app._prepareContext({});
  assert.equal(mixedCtx.onlyLivestockSelected, false);
  assert.equal(mixedCtx.mixedLivestockSelected, true);
  assert.equal(mixedCtx.roomFieldLabel, "Помещение для остальных товаров");
  await app._openTransport("inbound");
  assert.equal(sent.request.targetRoomId, "barn", "mixed cart keeps chosen covered room for non-livestock goods");
}

// UX-2: Fractional quantity disables only the matching submit button and restores baseCanConfirm.
{
  const makeField = (value, selector, badInput = false) => {
    const hint = { hidden: true };
    const attrs = {};
    return {
      value,
      validity: { badInput },
      matches: (sel) => sel.split(",").map((s) => s.trim()).includes(selector),
      closest: (sel) => sel === ".fbls-market-quantity" ? { querySelector: () => hint } : null,
      setAttribute: (k, v) => { attrs[k] = v; },
      hint, attrs
    };
  };
  const inbound1 = makeField("1.5", "[data-market-quantity]");
  const inbound2 = makeField("2.5", "[data-market-quantity]");
  const outbound1 = makeField("2", "[data-market-outbound-quantity]");
  const buyButton = { disabled: false, dataset: { marketCanConfirm: "true" } };
  const outboundButton = { disabled: false, dataset: { marketCanConfirm: "true" } };
  const root = {
    querySelector: (sel) => sel === "[data-action='market-buy']" ? buyButton : sel === "[data-action='market-outbound-book']" ? outboundButton : null,
    querySelectorAll: (sel) => sel === "[data-market-quantity]" ? [inbound1, inbound2] : sel === "[data-market-outbound-quantity]" ? [outbound1] : []
  };
  const app = new SkyholdMarketApp({ holdingId: "village" });
  app._invalidQuantity(inbound1, root);
  assert.equal(inbound1.hint.hidden, false);
  assert.equal(buyButton.disabled, true, "fractional inbound quantity disables buy button immediately");
  assert.equal(outboundButton.disabled, false, "inbound invalid input must not disable outbound button");
  inbound1.value = "2";
  app._invalidQuantity(inbound1, root);
  assert.equal(buyButton.disabled, true, "fixing only one of two invalid fields keeps buy button disabled");
  inbound2.value = "3";
  app._invalidQuantity(inbound2, root);
  assert.equal(buyButton.disabled, false, "fixing all invalid fields restores enabled state when baseCanConfirm is true");
  buyButton.dataset.marketCanConfirm = "false";
  app._invalidQuantity(inbound2, root);
  assert.equal(buyButton.disabled, true, "fixing invalid input must not enable button when baseCanConfirm is false");
}

// PR #68: outboundNeedsForSaleHint uses shared canReadStorageRow (respects GM-only row visibility & trimmed GM roomId).
{
  const hiddenRowInOutdoors = [{ id: "gm-wood", resourceId: "wood", qty: 5, roomId: "outdoors", visibility: "gm", forSale: false }];
  const paddedHiddenRoom = [{ id: "vault-wood", resourceId: "wood", qty: 5, roomId: " gm-vault ", visibility: "public", forSale: false }];
  const gmVault = [{ id: "gm-vault", name: "Секретное хранилище", visibility: "gm", constructionStatus: "built", functions: { storage: true }, storage: { capacity: 100 } }];
  for (const [label, rows, buildings] of [
    ["GM-only row in outdoors", hiddenRowInOutdoors, []],
    ["whitespace-padded GM roomId", paddedHiddenRoom, gmVault]
  ]) {
    for (const gm of [false, true]) {
      const { context } = await contextFor({ gm, rows });
      const app = new SkyholdMarketApp({ holdingId: "village" });
      const holding = mergeHoldingDefaults({
        id: "village", name: "Поселение", visibility: "public",
        gm: { playersCanUseStorage: true },
        buildings: { list: buildings },
        storage: { resources: rows }
      });
      app._marketSnapshot = () => ({ data, holding, markets: [{ id: "port", label: "Порт" }], market: { id: "port", label: "Порт" }, quote: null, outbound: context.outbound });
      const ctx = await app._prepareContext({});
      assert.equal(ctx.outboundNeedsForSaleHint, gm, `${label}: hint must be ${gm} for isGM=${gm}`);
    }
  }
}

// Async render guard: an outbound quantity edit arriving during item enrichment must not be wiped back to 0.
{
  const holding = mergeHoldingDefaults({
    id: "village", name: "Поселение", visibility: "public",
    gm: { playersCanUseStorage: true },
    storage: { moneyCopper: 1000, resources: [{ id: "wood-row", resourceId: "wood", qty: 20, forSale: true }] }
  });
  const app = new SkyholdMarketApp({ holdingId: holding.id });
  app.requestRender = () => {};
  app._marketSnapshot = () => ({
    data,
    holding,
    markets: [{ id: "port", label: "Порт" }],
    market: { id: "port", label: "Порт" },
    quote,
    outbound: prepareMarketOutboundContext({ holding, quote, quantities: app.outboundQuantities, isGM: false })
  });
  app._enrichMarketQuoteItems = async (value) => {
    app._setOutboundQuantity("wood", 10, 12);
    return value;
  };
  const ctx = await app._prepareContext({});
  assert.equal(app.outboundQuantities.wood, 10, "outbound quantity edited during async enrichment must survive _prepareContext");
  assert.equal(ctx.outboundOffers[0].qty, 10, "rendered outbound offer must reflect the latest edited quantity");
  assert.equal(ctx.outboundCanBook, true, "outbound checkout button must be enabled for the edited quantity");
}

for (const isGM of [false, true]) {
  game.user = { id: isGM ? "gm" : "player", isGM, active: true };
  const holding = mergeHoldingDefaults({ id: "village", visibility: "public", gm: { playersCanUseStorage: true },
    storage: { resources: [{ id: "wood-row", resourceId: "wood", qty: 20, forSale: true }] } });
  const app = new SkyholdMarketApp({ holdingId: holding.id });
  app.marketId = "port";
  app.requestRender = () => assert.fail("input alone must not request a full render");
  app._marketSnapshot = () => {
    const market = { id: app.marketId, label: app.marketId };
    const offers = [{ id: market.id, resourceId: "wood", stock: 12, unitPriceCopper: 5, name: market.label }];
    return { data, holding, markets: [market], market, quote: { ...quote, offers },
      transportAvailability: { ok: false, reason: data.reason },
      outbound: prepareMarketOutboundContext({ holding, quote, quantities: app.outboundQuantities, isGM }) };
  };
  const shell = { dataset: { marketId: "port" } };
  for (const outbound of [false, true]) {
    const selector = outbound ? "[data-market-outbound-quantity]" : "[data-market-quantity]";
    const action = outbound ? "market-outbound-book" : "market-buy";
    const button = { disabled: true, dataset: { marketCanOrder: "true", marketCanConfirm: "false" } };
    const field = { max: "12", dataset: { offerId: "port", resourceId: "wood" },
      matches: (sel) => sel.includes(selector), closest: (sel) => sel === "[data-market-id]" ? shell : null };
    const root = { querySelector: (sel) => sel === `[data-action='${action}']` ? button : null,
      querySelectorAll: (sel) => sel === selector ? [field] : [] };
    const input = (value) => { field.value = value; app._onInput({ target: field }, root); };
    const qty = () => outbound ? app.outboundQuantities.wood : app.quantities.port;
    input("10");
    assert.equal(button.disabled, false);
    const ctx = await app._prepareContext({});
    assert.equal((outbound ? ctx.outboundOffers : ctx.offers)[0].qty, 10);
    assert.equal(outbound ? ctx.outboundCanBook : ctx.canConfirm, true);
    input("1.5");
    assert.equal(button.disabled, true);
    assert.equal(qty(), 10);
    for (const empty of ["", "0", "-1"]) {
      input("99");
      assert.equal(qty(), 12);
      assert.equal(button.disabled, false);
      input(empty);
      assert.equal(qty(), 0);
      assert.equal(button.disabled, true);
    }
    button.dataset.marketCanOrder = "false";
    input("1");
    assert.equal(button.disabled, true, "input cannot bypass storage permissions");
  }
  app._enrichMarketQuoteItems = async (value) => {
    if (app.marketId === "port") app.marketId = "town";
    else if (!data.reason) data = { catalog: {}, reason: "updated" };
    return value;
  };
  data = { catalog: {} };
  const fresh = await app._prepareContext({});
  assert.equal(fresh.marketId, "town");
  assert.equal(fresh.marketLabel, "town");
  assert.equal(fresh.offers[0].id, "town");
  assert.equal(fresh.logisticsReason, "updated");
  const stale = { dataset: { resourceId: "wood", action: "market-outbound-clear" }, value: "8", max: "12",
    matches: () => true, closest: (sel) => sel === "[data-market-id]" ? shell : sel === "[data-market-provider]" ? null : stale };
  for (const handler of ["_onInput", "_onChange", "_onClick", "_onContextMenu"]) {
    app[handler]({ target: stale, preventDefault() {} }, { contains: () => true });
    assert.equal(app.outboundQuantities.wood, 1, `${handler} must ignore stale market controls`);
  }

  app.marketId = shell.dataset.marketId;
  app.requestRender = () => {};
  const provider = { closest: (sel) => sel === "[data-market-provider]" ? provider : sel === "[data-market-id]" ? shell : null };
  for (const marketId of ["town", "village"]) {
    provider.value = marketId;
    app._onChange({ target: provider }, { contains: (element) => element === provider });
    assert.equal(app.marketId, marketId, "rapid market changes must apply before the previous shell re-renders");
  }
}

console.log("Market outbound UI: conditional stock, GM/player controls, capped Max, independent tracking, retained folds, livestock room preview and fractional submit guard passed.");
