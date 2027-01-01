import assert from "node:assert/strict";
import { prepareShipsContext, prepareShipWindowContext } from "../apps/ships-context.js";
import { createShipViewState } from "../apps/ships-view-state.js";
import { shipOperationIntent, ShipEventDomain } from "../apps/domains/events/ship-events.js";
import { formatShipMoney } from "../core/ship-gold.js";
import { worldMarketFixture } from "./world-ship-market-characterization-check.mjs";
import { advanceWorldShips, departWorldShip, homeRelocationShortageCopper, remitWorldShipFunds, worldShipTimelineQd } from "../engines/ships/world-voyage.js";
import { advanceWorldShipEconomy } from "../engines/ships/world-economy.js";
import { SHIP_REMITTANCE_CHANNELS, maxWorldShipRemittanceCopper, quoteWorldShipRelocation, quoteWorldShipRemittance, quoteWorldShipReturn, worldShipRemittanceFeeCopper } from "../engines/ships/world-market.js";
import { buildShipRemittanceFormState, evaluateShipRemittanceDraft, shipRemittanceFinances, shipRemittanceUnavailableReason } from "../apps/domains/ship-remittance-preview.js";
import { shipMoneySummary } from "../engines/ships/summary.js";
import { createShipOperationExecutor } from "../apps/ship-operation-executor.js";
import { advanceTransportShipments } from "../workflows/transport/orders.js";
import { createTransportOperationExecutor } from "../apps/transport-operation-executor.js";
import { transportSourceToken } from "../apps/domains/transport-context.js";
import { shipRemovalBlocker } from "../engines/ships/removal.js";
import { SkyholdData } from "../data/store.js";

globalThis.game = { user: { id: "gm", isGM: true } };
let { data, holding, ship } = worldMarketFixture();
holding.visibility = "public";
const blockedMarket = { catalog: { get marketEconomy() { throw new Error("overview touched market inventory"); } } };
const overview = prepareShipsContext(holding, { data: blockedMarket });
assert.equal(overview.detailMode, false);
assert.equal(overview.rows.length, 1);
assert.equal(overview.rows[0].walletGold, undefined, "legacy walletGold display field is retired");
assert.equal(overview.rows[0].walletText, "0 М");
assert.equal(overview.fleetAccounting.tracked, false);
assert.equal(overview.rows[0].offers, undefined);
assert.equal(overview.rows[0].crewOptions, undefined);
assert.equal(overview.rows[0].outingReport, undefined);
holding.people.list.push({ id: "other-sailor", name: "Другой матрос" }, { id: "dead", name: "Погибший", dead: true });
ship.crewResidentIds.push("dead");
holding.special.ships.list.push({ id: "other", crewResidentIds: ["other-sailor"], navigationMode: "world", location: { kind: "home" } });
const detail = prepareShipWindowContext(holding, { data, shipId: ship.id });
assert.equal(detail.rows.length, 1, "one window must only prepare its selected ship");
assert.equal(detail.rows[0].crewOptions.find((row) => row.id === "other-sailor").disabled, true);
assert.equal(detail.rows[0].crewOptions.find((row) => row.id === "dead").disabled, false, "a selected dead member must remain explicitly removable");
assert.deepEqual(shipOperationIntent({ type: "reroll-world", holding, ship, button: { closest: () => null } }), {
  type: "reroll-world", holdingId: holding.id, shipId: ship.id, locationKind: "home", locationId: holding.id
});

const viewState = createShipViewState();
function checkboxRoot(checked) {
  const listeners = {};
  const input = { type: "checkbox", checked, value: "sailor", dataset: { shipDraft: "resident-sailor" }, closest: (selector) =>
    selector === "[data-ship-draft]" ? input : selector === "[data-ship-draft-scope]" ? { dataset: { shipDraftScope: `crew:${ship.id}` } } : { dataset: { shipHoldingRoot: holding.id } } };
  return { input, listeners, querySelectorAll: (selector) => selector === "[data-ship-draft]" ? [input] : [], addEventListener: (type, fn) => { listeners[type] = fn; } };
}
const first = checkboxRoot(false);
viewState.bind(first); first.input.checked = true; first.listeners.change({ target: first.input });
const rerender = checkboxRoot(false); viewState.bind(rerender);
assert.equal(rerender.input.checked, true, "checkbox state survives a refresh");
viewState.clearOperation({ type: "crew", holdingId: holding.id, shipId: ship.id });
const saved = checkboxRoot(false); viewState.bind(saved);
assert.equal(saved.input.checked, false, "after save the authoritative roster wins");

// Reproduce ApplicationV2's opening order: an intrinsic frame is inserted,
// _onRender runs, and only then is the shared position object applied.
class OpeningApplication {
  constructor() {
    this.position = { left: 100, top: 100, ...this.constructor.DEFAULT_OPTIONS.position };
    this.bounds = { left: 0, top: 0, width: 180, height: 32 };
    this.element = {
      querySelectorAll: () => [], querySelector: () => null,
      addEventListener() {}, removeEventListener() {},
      getBoundingClientRect: () => ({ ...this.bounds })
    };
  }
  async _prepareContext() { return {}; }
  async _onRender() {}
  setPosition(position) {
    Object.assign(this.position, position);
    Object.assign(this.bounds, this.position);
    return this.position;
  }
  render(options) {
    this.lastRender = (async () => {
      options.isFirstRender = !this.rendered;
      if (options.isFirstRender) options.position = this.position;
      this.rendered = true;
      await this._onRender({}, options);
      if (options.position) this.setPosition(options.position);
      return this;
    })();
    return this.lastRender;
  }
}
globalThis.window = { addEventListener() {}, removeEventListener() {} };
globalThis.foundry = { applications: { api: { ApplicationV2: OpeningApplication, HandlebarsApplicationMixin: (Base) => Base } },
  utils: { setProperty: (object, key, value) => { object[key] = value; } } };
const shipHelpers = new Map();
globalThis.Handlebars = { registerHelper: (name, helper) => shipHelpers.set(name, helper) };
const { SkyholdShipApp } = await import("../apps/ship-app.js");
assert.equal(shipHelpers.get("fblsShipMoney")(1234), "12 З 3 С 4 М");
assert.equal(shipHelpers.get("fblsShipMoney")(-250), "−2 З 5 С");
assert.match(shipHelpers.get("fblsShipMoneyHtml")(1234), /fbls-coin is-gold[\s\S]*12[\s\S]*is-silver[\s\S]*3[\s\S]*is-copper[\s\S]*4/);
assert.match(shipHelpers.get("fblsShipMoneyHtml")(550, { hash: { signed: true } }), /fbls-money-sign">\+<\/span>/);
assert.equal(shipHelpers.has("fblsShipGold"), false, "retired fblsShipGold helper must not stay registered");
assert.equal(shipHelpers.get("fblsShipGoldInput")(1234), "12.34");
for (const isGM of [true, false]) {
  game.user.isGM = isGM;
  const opening = SkyholdShipApp.open({ holdingId: `opening-${isGM}`, shipId: ship.id });
  await opening.lastRender;
  assert.equal(opening.bounds.width, 880, "initial intrinsic header width must not replace ship window width");
  assert.equal(opening.bounds.height, 680, "initial intrinsic header height must not replace ship window height");
  opening.setPosition({ width: 740, height: 560 });
  opening._syncWindowFrameState();
  opening.setPosition({ left: 210, top: 150 });
  SkyholdShipApp.open({ holdingId: `opening-${isGM}`, shipId: ship.id });
  await opening.lastRender;
  assert.equal(opening.bounds.width, 740, "reopening an existing window preserves the user's size");
  assert.equal(opening.bounds.height, 560);
  assert.equal(opening.bounds.left, 210);
  opening._unbindWindowFrameSync();
}
SkyholdShipApp.instances.clear();
game.user.isGM = true;
const app = new SkyholdShipApp({ holdingId: holding.id, shipId: ship.id });
const panels = ["orders", "crew", "finance", "settings"].map((id) => ({ dataset: { shipPanel: id }, hidden: id !== "orders", scrollTop: 37 }));
const tabButtons = panels.map((panel) => ({ dataset: { shipWindowTab: panel.dataset.shipPanel }, classList: { toggle() {} }, setAttribute(key, value) { this[key] = value; } }));
const panelRoot = { querySelectorAll: (selector) => selector === "[data-ship-panel]" ? panels : tabButtons };
assert.equal(app._selectShipPanel("crew", panelRoot), true);
assert.equal(app.activeShipPanel, "crew");
assert.deepEqual(panels.map((panel) => panel.hidden), [true, false, true, true]);
assert.equal(panels[0].scrollTop, 37, "switching panels retains each panel's scroll without rendering or clearing drafts");
assert.equal(tabButtons[1]["aria-pressed"], "true");
assert.deepEqual(tabButtons.map(button => button.tabIndex), [-1, 0, -1, -1], "only the selected section enters the Tab sequence");
assert.equal(app._selectShipPanel("unknown", panelRoot), false);
let keyPrevented = 0, tabFocused = null;
panelRoot.contains = button => tabButtons.includes(button);
for (const button of tabButtons) {
  button.closest = () => button;
  button.focus = () => { tabFocused = button.dataset.shipWindowTab; };
  button.click = () => app._selectShipPanel(button.dataset.shipWindowTab, panelRoot);
}
app._onShipTabKey({ key: "End", target: tabButtons[1], preventDefault: () => keyPrevented++ }, panelRoot);
assert.equal(app.activeShipPanel, "settings");
assert.equal(tabFocused, "settings");
app._onShipTabKey({ key: "ArrowRight", target: tabButtons[3], preventDefault: () => keyPrevented++ }, panelRoot);
assert.equal(app.activeShipPanel, "orders", "arrow navigation wraps through the existing click path");
assert.equal(keyPrevented, 2);
const searchRows = ["Зелёный пояс Ткани", "Ассур Пассажиры"].map(text => ({ hidden: false, selected: true, getAttribute: () => text }));
const searchEmpty = { hidden: true };
const searchRoot = { querySelectorAll: () => searchRows, querySelector: () => searchEmpty };
app.orderSearch = "  ЗЕЛЕНЫЙ ";
app._filterShipRows("order", searchRoot);
assert.deepEqual(searchRows.map(row => row.hidden), [false, true], "search folds case and ё/е without changing selected orders");
assert.ok(searchRows.every(row => row.selected));
assert.equal(searchEmpty.hidden, true);
app.orderSearch = "неизвестный груз";
app._filterShipRows("order", searchRoot);
assert.equal(searchEmpty.hidden, false);
app.orderSearch = "";
app._filterShipRows("order", searchRoot);
assert.ok(searchRows.every(row => !row.hidden), "clearing a query restores the whole board");
let renders = 0, commits = 0;
const errors = [];
const warnings = [];
globalThis.ui = { notifications: { error: (message) => errors.push(message), warn: (message) => warnings.push(message) } };
app.requestRender = () => { renders += 1; };
SkyholdData.view = () => data;
SkyholdData.transaction = async (callback) => {
  const draft = structuredClone(data);
  const result = callback(draft);
  draft.meta.revision += 1; data = draft; commits += 1; return result;
};
const event = (revision, value) => ({ preventDefault() {}, currentTarget: {
  dataset: { field: "holdings.999.special.ships.list.999.name" }, value,
  closest: () => ({ dataset: { shipRevision: revision } })
} });
await app._onShipFieldChange(event(0, "Устаревшая правка"));
assert.equal(commits, 0);
assert.match(warnings.at(-1), /Данные изменились/);
assert.deepEqual(errors, [], "revision conflicts must not log a Foundry error");
await app._onShipFieldChange(event(1, "Новое имя"));
assert.equal(commits, 1, "stable ids, not stale list indices, identify the edited ship");
assert.equal(data.holdings[0].special.ships.list[0].name, "Новое имя");
data.holdings[0].special.ships.list[0].activeVoyage = { id: "voyage" };
await app._onShipFieldChange(event(2, "Во время рейса"));
assert.equal(commits, 1);
assert.match(errors.at(-1), /активного рейса/);
game.user.isGM = false;
await app._onShipFieldChange(event(2, "Игрок"));
assert.equal(commits, 1);
assert.equal(renders, 3);
app.activeShipPanel = "settings";
const playerContext = await app._prepareContext({});
assert.deepEqual(playerContext.holding, { id: holding.id, name: holding.name }, "player ship window receives only the holding identity");
assert.equal(playerContext.shipWindowTabs.some((tab) => tab.id === "settings"), false);
assert.equal(playerContext.shipPanels.orders, true, "losing GM permission returns to a visible panel");
const upkeepEvent = (revision, checked) => ({ preventDefault() {}, currentTarget: {
  type: "checkbox", checked, dataset: { field: "holdings.999.special.ships.list.999.homeUpkeepEnabled" },
  closest: () => ({ dataset: { shipRevision: revision } })
} });
await app._onShipFieldChange(upkeepEvent(2, false));
assert.equal(commits, 1, "players cannot toggle home upkeep");
game.user.isGM = true;
await app._onShipFieldChange(upkeepEvent(1, false));
assert.equal(commits, 1, "stale toggles must be rejected");
await app._onShipFieldChange(upkeepEvent(2, false));
assert.equal(commits, 2, "GM may configure future home upkeep even during a voyage");
assert.equal(data.holdings[0].special.ships.list[0].homeUpkeepEnabled, false);
assert.equal(data.holdings[0].special.ships.list[0].homeUpkeepCopperPerDay, 0);
const disabledContext = await app._prepareContext({});
assert.deepEqual(disabledContext.holding, { id: holding.id, name: holding.name }, "GM settings receive the home holding name without raw records");
assert.equal(disabledContext.shipsContext.rows[0].homeUpkeepEnabled, false);
data.holdings[0].special.ships.list[0].activeVoyage = null;
data.holdings[0].special.ships.list[0].status = "docked";
data.holdings[0].special.ships.list[0].location.kind = "home";
const numericEvent = (revision, tail, value) => ({ preventDefault() {}, currentTarget: {
  type: "number", value: String(value), dataset: { field: `holdings.999.special.ships.list.999.${tail}` },
  closest: () => ({ dataset: { shipRevision: revision } })
} });
await app._onShipFieldChange(numericEvent(3, "speedKmPerDay", 160));
assert.equal(data.holdings[0].special.ships.list[0].speedKmPerDay, 160);
const capacity = data.holdings[0].special.ships.list[0].capacityLoadPoints;
await app._onShipFieldChange(numericEvent(4, "hiddenCapacityLoadPoints", capacity + 1));
assert.match(errors.at(-1), /Тайники/);
assert.equal(data.holdings[0].special.ships.list[0].hiddenCapacityLoadPoints <= capacity, true);
await app._onShipFieldChange(numericEvent(4, "capacityLoadPoints", capacity + 500));
assert.equal(data.holdings[0].special.ships.list[0].capacityLoadPoints, capacity + 500);
// The actual ship button must surface a failed lazy stylesheet load without an unhandled rejection.
{
  const clicks = [], loading = new SkyholdShipApp({ holdingId: holding.id, shipId: ship.id });
  loading.element.addEventListener = (type, handler) => { if (type === "click") clicks.push(handler); };
  loading.element.contains = () => true;
  await loading._onRender({}, {});
  const originalError = console.error, originalNotifications = ui.notifications;
  const logs = [];
  console.error = (...args) => logs.push(args);
  globalThis.document = { querySelector: () => null,
    createElement: () => ({ dataset: {}, events: {}, addEventListener(type, handler) { this.events[type] = handler; }, remove() {} }),
    head: { append(link) { globalThis.queueMicrotask(() => link.events.error()); } } };
  let timeout;
  try {
    await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("lazy load failure was not reported")), 2000);
      ui.notifications = { error: resolve };
      const button = { dataset: { action: "ship-open-transport" } };
      clicks.at(-1)({ type: "click", target: { closest: () => button }, preventDefault() {} });
    });
    assert.match(logs[0][1].message, /Failed to load stylesheet/);
  } finally {
    clearTimeout(timeout); console.error = originalError; ui.notifications = originalNotifications; delete globalThis.document;
  }
}

// Foreign relocation and port-bill blocks report exact remaining shortfall rather than total price.
{
  const f = worldMarketFixture();
  f.ship.status = "away";
  f.ship.location = { kind: "market", id: "a", regionId: "a", label: "a" };
  f.ship.portBilling = { scope: "market", sinceQd: 0, lastCalculatedQd: 0, dailyCopper: 10, carriedCopper: 0, chargedCopper: 0 };
  const offer = quoteWorldShipRelocation(f.data, f.holding, f.ship, "b");
  f.ship.onboardCopper = offer.quote.operatingCopper - 1;
  const blockedRelocation = departWorldShip(f.holding, f.ship, { operationId: "short-relocate", offer, clockQd: 0 });
  assert.equal(blockedRelocation.ok, false);
  assert.equal(blockedRelocation.requiredCopper, offer.quote.operatingCopper);
  assert.equal(blockedRelocation.shortageCopper, 1, "relocation shortfall subtracts available onboard cash");

  f.ship.onboardCopper = 15;
  const blockedBill = departWorldShip(f.holding, f.ship, { operationId: "short-bill", offer, clockQd: 8 });
  assert.equal(blockedBill.ok, false);
  assert.equal(blockedBill.pendingPortBillCopper, 20);
  assert.equal(blockedBill.shortageCopper, 5, "port-bill shortfall accounts for partially funded onboard wallet");
}
// PR #68: home idle runway display and GM-only home-route setup hint when current region has no air routes.
{
  const priorView = SkyholdData.view;
  const priorGM = game.user.isGM;
  try {
    const f = worldMarketFixture();
    f.ship.status = "docked";
    f.ship.location = { kind: "home", id: f.holding.id, regionId: "isolated", label: "Лапута" };
    f.holding.overview.region = "isolated";
    f.ship.homeUpkeepEnabled = true;
    f.ship.homeUpkeepCopperPerDay = 800;
    f.ship.onboardCopper = 55000;
    f.holding.storage.moneyCopper = 15000;
    f.data.catalog.transportV2 = { version: 2, edges: [] };
    SkyholdData.view = () => f.data;
    const runwayApp = new SkyholdShipApp({ holdingId: f.holding.id, shipId: f.ship.id });
    game.user.isGM = true;
    const gmCtx = await runwayApp._prepareContext({});
    const gmShip = gmCtx.shipsContext.rows[0];
    assert.match(gmShip.homeIdleRunwayText, /~\d+ дн\. с борта/, "home upkeep shows estimated idle days from onboard wallet");
    assert.match(gmShip.homeIdleRunwayTooltip, /вместе с казной дома/, "tooltip explains combined runway with settlement treasury");
    assert.equal(gmShip.needsHomeRouteSetup, true, "GM sees home-point setup guidance when current region has no reachable air ports");
    game.user.isGM = false;
    const playerCtx = await runwayApp._prepareContext({});
    assert.equal(playerCtx.shipsContext.rows[0].needsHomeRouteSetup, false, "players must not see GM-only home-point setup prompt");
  } finally {
    SkyholdData.view = priorView;
    game.user.isGM = priorGM;
  }
}

// PR #68: ship remittance from foreign port (courier & bank channels, delay, fee, exact cash conservation, permissions, replay, hidden port masking).
{
  const priorView = SkyholdData.view;
  const priorGM = game.user.isGM;
  try {
    const f = worldMarketFixture();
    f.holding.visibility = "public";
    f.holding.gm.playersCanManageShips = true;
    f.holding.storage.moneyCopper = 1000;
    f.ship.status = "away";
    f.ship.location = { kind: "market", id: "a", regionId: "a", label: "Порт А" };
    f.ship.timelineQd = 0;
    f.ship.onboardCopper = 20000;
    f.ship.portBilling = { scope: "market", sinceQd: 0, lastCalculatedQd: 0, dailyCopper: 20, carriedCopper: 0, chargedCopper: 0 };
    const users = { gm: { id: "gm", isGM: true }, player: { id: "player", isGM: false } };
    let stored = structuredClone(f.data);
    const skipped = Symbol("skip");
    const execute = createShipOperationExecutor({
      getUser: (id) => users[id],
      skip: (value) => ({ [skipped]: true, value }),
      updateHolding: async (holdingId, updater) => {
        const draft = structuredClone(stored);
        const h = draft.holdings.find((row) => row.id === holdingId);
        const out = await updater(h, draft);
        if (out?.[skipped]) return out.value;
        draft.meta.revision++;
        stored = draft;
        return out;
      }
    });

    // Bank channel blocked when no open banks exist in catalog
    await assert.rejects(execute({
      type: "remit-home", operationId: "remit-no-bank", holdingId: f.holding.id, shipId: f.ship.id,
      expectedRevision: stored.meta.revision, channel: "bank", amountCopper: 2000, locationKind: "market", locationId: "a"
    }, { userId: "player", remote: true }), /нет открытых банков/);

    // Courier below minimum (1 З = 100 М) is rejected
    await assert.rejects(execute({
      type: "remit-home", operationId: "remit-courier-too-small", holdingId: f.holding.id, shipId: f.ship.id,
      expectedRevision: stored.meta.revision, channel: "courier", amountCopper: 99, locationKind: "market", locationId: "a"
    }, { userId: "player", remote: true }), /Минимальная сумма.*Посыльный.*1 З/);

    // Courier exact minimum (1 З = 100 М) quotes with minimum fee 10 М
    const minCourierQuote = quoteWorldShipRemittance(stored, stored.holdings[0], stored.holdings[0].special.ships.list[0], {
      channel: "courier", amountCopper: 100, isGM: false
    });
    assert.equal(minCourierQuote.feeCopper, 10, "courier at 1 З applies minimum fee 10 М");
    assert.equal(minCourierQuote.totalDebitCopper, 110);

    // Courier channel works for authorized player (5% fee = 100 on 2000, debit 2100)
    const courierOp = {
      type: "remit-home", operationId: "remit-courier-1", holdingId: f.holding.id, shipId: f.ship.id,
      expectedRevision: stored.meta.revision, channel: "courier", amountCopper: 2000, locationKind: "market", locationId: "a"
    };
    const courierRes = await execute(courierOp, { userId: "player", remote: true });
    assert.equal(courierRes.ok, true);
    assert.equal(courierRes.feeCopper, 100, "courier fee is 5% of remitted amount");
    assert.equal(courierRes.totalDebitCopper, 2100);
    assert.equal(courierRes.onboardCopper, 17900);
    assert.ok(courierRes.delayQd >= 4, "remittance has positive distance delay");
    assert.equal(stored.holdings[0].storage.moneyCopper, 1000, "treasury is not credited before delivery date");

    // Exact replay with same operationId does not double-debit
    const replayRes = await execute(courierOp, { userId: "player", remote: true });
    assert.equal(replayRes.replay, true);
    assert.equal(stored.holdings[0].special.ships.list[0].onboardCopper, 17900);
    assert.equal(stored.holdings[0].special.ships.list[0].remittances.length, 1);

    // Removal blocked while remittance is in transit
    const shipAfterSend = stored.holdings[0].special.ships.list[0];
    assert.match(shipRemovalBlocker(stored.holdings[0], shipAfterSend), /пересланных/);

    // Player without playersCanManageShips is forbidden
    stored.holdings[0].gm.playersCanManageShips = false;
    await assert.rejects(execute({
      type: "remit-home", operationId: "remit-forbidden", holdingId: f.holding.id, shipId: f.ship.id,
      expectedRevision: stored.meta.revision, channel: "courier", amountCopper: 500, locationKind: "market", locationId: "a"
    }, { userId: "player", remote: true }), /Нет права/);
    stored.holdings[0].gm.playersCanManageShips = true;

    // Hidden GM bank stays invisible to players, visible to GM; public bank unlocks 3% bank remittance (min 100 З = 10000 М) for player
    stored.catalog.banks = [{ id: "gm-bank", name: "Тайный банк", active: true, visibility: "gm" }];
    await assert.rejects(execute({
      type: "remit-home", operationId: "remit-gm-bank-player", holdingId: f.holding.id, shipId: f.ship.id,
      expectedRevision: stored.meta.revision, channel: "bank", amountCopper: 10000, locationKind: "market", locationId: "a"
    }, { userId: "player", remote: true }), /нет открытых банков/);
    stored.catalog.banks.push({ id: "pub-bank", name: "Купеческий банк", active: true, visibility: "public" });
    await assert.rejects(execute({
      type: "remit-home", operationId: "remit-bank-too-small", holdingId: f.holding.id, shipId: f.ship.id,
      expectedRevision: stored.meta.revision, channel: "bank", amountCopper: 9999, locationKind: "market", locationId: "a"
    }, { userId: "player", remote: true }), /Минимальная сумма.*Банковский перевод.*100 З/);
    assert.throws(() => remitWorldShipFunds(structuredClone(stored.holdings[0]), structuredClone(stored.holdings[0].special.ships.list[0]), {
      operationId: "remit-direct-bank-too-small",
      quote: { channel: "bank", channelLabel: "Банковский перевод", amountCopper: 5000, feeCopper: 150, delayQd: 4, from: { kind: "market", id: "a", regionId: "a", label: "Порт А" }, distanceKm: 100 },
      clockQd: 0
    }), /Минимальная сумма.*100 З/);
    const bankRes = await execute({
      type: "remit-home", operationId: "remit-bank-1", holdingId: f.holding.id, shipId: f.ship.id,
      expectedRevision: stored.meta.revision, channel: "bank", amountCopper: 10000, locationKind: "market", locationId: "a"
    }, { userId: "player", remote: true });
    assert.equal(bankRes.feeCopper, 300, "bank fee is 3% of remitted amount");
    assert.equal(bankRes.totalDebitCopper, 10300);
    assert.equal(bankRes.onboardCopper, 7600);
    assert.ok(bankRes.delayQd <= courierRes.delayQd, "bank remittance is at least as fast as courier");

    // Pending remittance view masks hidden GM port names for players (visibility lives on country)
    stored.catalog.marketEconomy ??= {};
    stored.catalog.marketEconomy.countries = [
      ...(stored.catalog.marketEconomy.countries ?? []),
      { id: "secret-realm", name: "Тайное королевство", visibility: "gm" }
    ];
    const portRegion = stored.catalog.eventRegions.find((r) => r.value === "a");
    if (portRegion) {
      portRegion.countryId = "secret-realm";
      portRegion.label = "Тайная бухта";
    }
    stored.holdings[0].special.ships.list[0].location.label = "Тайная бухта";
    for (const r of stored.holdings[0].special.ships.list[0].remittances) r.from.label = "Тайная бухта";
    SkyholdData.view = () => stored;
    const viewApp = new SkyholdShipApp({ holdingId: f.holding.id, shipId: f.ship.id });
    game.user.isGM = false;
    const playerPending = (await viewApp._prepareContext({})).shipsContext.rows[0].pendingRemittances;
    assert.equal(playerPending.length, 2);
    assert.equal(playerPending[0].fromLabel, "Скрытый рынок", "hidden country port must resolve to exact 'Скрытый рынок' for players");
    assert.equal(playerPending[1].fromLabel, "Скрытый рынок");

    // Advancing world ship economy delivers both remittances exactly once and logs internal transfer without leaking hidden port name
    const targetQd = Math.max(courierRes.arrivalQd, bankRes.arrivalQd);
    const report = { work: [], skipped: [], ledger: [], treasury: { spent: 0 } };
    const delivered = advanceWorldShipEconomy(stored.holdings[0], targetQd, report, (r, entry) => r.ledger.push(entry));
    assert.equal(delivered.remittances.length, 2);
    assert.equal(stored.holdings[0].storage.moneyCopper, 1000 + 2000 + 10000, "exact remitted funds credited to settlement treasury");
    const transferEntries = report.ledger.filter((e) => e.meta?.internalTransfer && e.qty > 0);
    assert.ok(transferEntries.length >= 2);
    assert.doesNotMatch(report.work.join("\n"), /Тайная бухта/, "hidden port name must not leak into tenday report.work");
    assert.doesNotMatch(transferEntries.map((e) => e.note).join("\n"), /Тайная бухта/, "hidden port name must not leak into storage transfer note");
    // Repeated advance does not credit again
    const repeat = advanceWorldShipEconomy(stored.holdings[0], targetQd + 4, report, (r, entry) => r.ledger.push(entry));
    assert.equal(repeat.remittances.length, 0);
    assert.equal(stored.holdings[0].storage.moneyCopper, 13000);

    // PR #68 Astra audit finding #2: lagging ship timelineQd=0 while settlement lastQd=40 sends remittance at lastQd=40 (never retroactively),
    // and catchUpShip delivery appends an internal transfer entry to holding.storage.log without leaking port name.
    stored.holdings[0].gm.calendaria = { ...(stored.holdings[0].gm.calendaria ?? {}), lastQd: 40 };
    stored.holdings[0].special.ships.list[0].timelineQd = 0;
    stored.holdings[0].special.ships.list[0].portBilling = { scope: "market", sinceQd: 40, lastCalculatedQd: 40, dailyCopper: 20, carriedCopper: 0, chargedCopper: 0 };
    const laggedFleet = stored.holdings[0].special.ships;
    const lockKey = `${f.ship.id}|market:a|0`;
    laggedFleet.worldOfferLocks = { [lockKey]: true };
    const laggedRes = await execute({
      type: "remit-home", operationId: "remit-lagged-clock", holdingId: f.holding.id, shipId: f.ship.id,
      expectedRevision: stored.meta.revision, channel: "courier", amountCopper: 1000, locationKind: "market", locationId: "a"
    }, { userId: "player", remote: true });
    assert.equal(laggedRes.arrivalQd, 40 + laggedRes.delayQd, "new remittance starts from current settlement date, not lagging ship timeline");
    assert.equal(laggedRes.deliveredRemittances, undefined, "new remittance is not retroactively delivered on send");
    assert.equal(stored.holdings[0].storage.moneyCopper, 13000, "treasury unchanged until remittance arrivalQd");
    const inTransitRow = stored.holdings[0].special.ships.list[0].remittances.find((row) => row.id === "remit-lagged-clock");
    assert.equal(inTransitRow?.status, "in-transit");
    // A transfer pays accrued port debt, but is not a decision to wait out the ship's remaining travel days.
    const afterTransfer = stored.holdings[0].special.ships;
    assert.equal(afterTransfer.list[0].timelineQd, 0);
    assert.equal(afterTransfer.list[0].portBilling.lastCalculatedQd, 40);
    assert.ok(afterTransfer.worldOfferLocks[lockKey]);
    assert.equal(inTransitRow?.sentAtQd, 40);
    const board = prepareShipWindowContext(stored.holdings[0], { data: stored, shipId: f.ship.id });
    assert.equal(board.period, 0);
    assert.equal(board.rows[0].worldOffersGenerated, true);

    // Advance settlement clock past arrivalQd and trigger catchUpShip via return-home: delivers once and logs into holding.storage.log.
    stored.holdings[0].gm.calendaria.lastQd = laggedRes.arrivalQd + 4;
    stored.holdings[0].special.ships.list[0].portBilling.lastCalculatedQd = laggedRes.arrivalQd + 4;
    const logCountBefore = (stored.holdings[0].storage.log ?? []).length;
    const returnRes = await execute({
      type: "return-home", operationId: "remit-catchup-return", holdingId: f.holding.id, shipId: f.ship.id,
      expectedRevision: stored.meta.revision, locationKind: "market", locationId: "a"
    }, { userId: "gm", remote: false });
    assert.equal(returnRes.ok, true);
    assert.ok(stored.holdings[0].storage.moneyCopper >= 14000, "catchUpShip delivers due remittance to treasury");
    const deliveredLogEntries = (stored.holdings[0].storage.log ?? []).slice(logCountBefore)
      .filter((row) => row.operationId === "remit-lagged-clock:deliver");
    assert.equal(deliveredLogEntries.length, 1, "catchUpShip writes exactly one storage log entry for delivered remittance");
    assert.equal(deliveredLogEntries[0].kind, "transfer");
    assert.equal(deliveredLogEntries[0].qty, 1000);
    assert.doesNotMatch(deliveredLogEntries[0].note, /Тайная бухта/, "catchUpShip storage log note must not leak hidden port name");

    // PR #83 CodeRabbit Major + Minor: lagging remit-home -> return-home -> advanceWorldShips(40) must neither
    // double-bill the post-return interval nor close the outing with completedAtQd < startedAtQd.
    {
      const fLag = worldMarketFixture();
      fLag.data.meta = { ...(fLag.data.meta ?? {}), revision: 1 };
      fLag.holding.visibility = "public";
      fLag.holding.gm.playersCanManageShips = true;
      fLag.holding.gm.calendaria = { ...(fLag.holding.gm.calendaria ?? {}), lastQd: 40 };
      fLag.holding.storage.moneyCopper = 10000;
      fLag.ship.status = "away";
      fLag.ship.location = { kind: "market", id: "a", regionId: "a", label: "Порт А" };
      fLag.ship.timelineQd = 0;
      fLag.ship.onboardCopper = 5000;
      fLag.ship.homeUpkeepCopperPerDay = 12;
      fLag.ship.idleUpkeepCopperPerDay = 20;
      fLag.ship.portBilling = { scope: "market", sinceQd: 0, lastCalculatedQd: 0, dailyCopper: 20, carriedCopper: 0, chargedCopper: 0 };
      delete fLag.ship.currentOuting;
      delete fLag.ship.lastOuting;
      const lagFinance = shipRemittanceFinances(fLag.holding, fLag.ship);
      assert.deepEqual([lagFinance.immediateDebtCopper, lagFinance.projectedDebtCopper], [0, 200]);
      const awaiting = shipRemittanceFinances(fLag.holding, { ...fLag.ship,
        activeVoyage: { awaitingOutcome: true, outcome: { expenseCopper: 600 } } });
      assert.equal(awaiting.futureDebtCopper, 800, "the preview and confirmation must include the unpaid voyage outcome");
      const ahead = shipRemittanceFinances(fLag.holding, { ...fLag.ship, timelineQd: 48 });
      assert.deepEqual([ahead.immediateDebtCopper, ahead.projectedDebtCopper], [240, 240]);
      for (const pendingPortBillCopper of [0, 87]) {
        const pending = shipRemittanceFinances(fLag.holding, { ...fLag.ship, portBilling: null, pendingPortBillCopper });
        assert.deepEqual([pending.immediateDebtCopper, pending.projectedDebtCopper], [pendingPortBillCopper, pendingPortBillCopper]);
      }
      let lagStored = structuredClone(fLag.data);
      const executeLag = createShipOperationExecutor({
        getUser: (id) => users[id],
        skip: (value) => ({ [skipped]: true, value }),
        updateHolding: async (holdingId, updater) => {
          const draft = structuredClone(lagStored);
          const h = draft.holdings.find((row) => row.id === holdingId);
          const out = await updater(h, draft);
          if (out?.[skipped]) return out.value;
          draft.meta.revision++;
          lagStored = draft;
          return out;
        }
      });
      const remitLag = await executeLag({
        type: "remit-home", operationId: "lag-remit-0", holdingId: fLag.holding.id, shipId: fLag.ship.id,
        expectedRevision: lagStored.meta.revision, channel: "courier", amountCopper: 1000, locationKind: "market", locationId: "a"
      }, { userId: "player", remote: true });
      assert.equal(remitLag.ok, true);
      assert.equal(remitLag.paidPortBillCopper, 0, "lagging ship at timelineQd=0 must not pre-pay foreign layover through settlementQd=40");
      assert.equal(remitLag.arrivalQd, 40 + remitLag.delayQd, "remittance transit still starts from settlement date 40 QD");
      const lagShipAfterRemit = lagStored.holdings[0].special.ships.list[0];
      assert.equal(lagShipAfterRemit.timelineQd, 0);
      assert.equal(lagShipAfterRemit.currentOuting.startedAtQd, 0, "partial outing anchors to ship timeline, not future settlement date");
      const returnLag = await executeLag({
        type: "return-home", operationId: "lag-return-0", holdingId: fLag.holding.id, shipId: fLag.ship.id,
        expectedRevision: lagStored.meta.revision, locationKind: "market", locationId: "a"
      }, { userId: "player", remote: true });
      assert.equal(returnLag.ok, true);
      const lagHolding = lagStored.holdings[0];
      const lagShipReturned = lagHolding.special.ships.list[0];
      const returnArrivalQd = returnLag.arrivalQd;
      assert.ok(returnArrivalQd > 0 && returnArrivalQd < 40, "test expects lagging return arrival strictly before 40 QD");
      assert.equal(lagShipReturned.location.kind, "home");
      assert.equal(lagShipReturned.portBilling.scope, "home");
      assert.equal(lagShipReturned.portBilling.sinceQd, returnArrivalQd);
      assert.ok(lagShipReturned.lastOuting.completedAtQd >= lagShipReturned.lastOuting.startedAtQd,
        "completed outing must never finish before startedAtQd");
      assert.equal(lagShipReturned.lastOuting.completedAtQd, returnArrivalQd);
      const foreignIdleReceipts = (lagShipReturned.worldLedger ?? []).filter((row) => row.id?.includes(":idle:market:"));
      assert.equal(foreignIdleReceipts.length, 0, "no foreign layover charged for interval spent returning home");
      const expectedHomeUpkeep = Math.ceil(lagShipReturned.portBilling.dailyCopper * (40 - returnArrivalQd) / 4);
      const treasuryBeforeCatchUp = lagHolding.storage.moneyCopper;
      const advanced = advanceWorldShips(lagHolding, 40, { shipId: fLag.ship.id });
      assert.equal(advanced.expenses.length, 1);
      assert.equal(advanced.expenses[0].amountCopper, expectedHomeUpkeep, "only post-return home interval is billed through 40 QD");
      assert.equal(lagHolding.storage.moneyCopper, treasuryBeforeCatchUp - expectedHomeUpkeep);

      // Genuine accrued debt up to shipClockQd=8 is still collected once on remit-home, never doubled on return-home.
      const fAccrued = worldMarketFixture();
      fAccrued.holding.gm.calendaria = { ...(fAccrued.holding.gm.calendaria ?? {}), lastQd: 40 };
      fAccrued.ship.status = "away";
      fAccrued.ship.location = { kind: "market", id: "a", regionId: "a", label: "Порт А" };
      fAccrued.ship.timelineQd = 8;
      fAccrued.ship.onboardCopper = 5000;
      fAccrued.ship.portBilling = { scope: "market", sinceQd: 0, lastCalculatedQd: 40, dailyCopper: 20, carriedCopper: 15, chargedCopper: 0 };
      const accrued = shipRemittanceFinances(fAccrued.holding, fAccrued.ship);
      assert.deepEqual([accrued.immediateDebtCopper, accrued.projectedDebtCopper, accrued.futureDebtCopper], [55, 215, 160]);
      const accruedQuote = quoteWorldShipRemittance(fAccrued.data, fAccrued.holding, fAccrued.ship, {
        channel: "courier", amountCopper: 1000, isGM: false
      });
      const accruedRemit = remitWorldShipFunds(fAccrued.holding, fAccrued.ship, {
        operationId: "lag-remit-8", quote: accruedQuote, clockQd: 40
      });
      assert.equal(accruedRemit.paidPortBillCopper, 55, "remit-home settles genuine carried + 0..8 QD debt (15 + 40)");
      assert.equal(fAccrued.ship.portBilling.chargedCopper, 55);
      const retOffer8 = quoteWorldShipReturn(fAccrued.data, fAccrued.holding, fAccrued.ship);
      const onboardBeforeReturn8 = fAccrued.ship.onboardCopper;
      const depart8 = departWorldShip(fAccrued.holding, fAccrued.ship, { operationId: "lag-return-8", offer: retOffer8, clockQd: 8 });
      assert.equal(depart8.ok, true);
      assert.equal(fAccrued.ship.onboardCopper, onboardBeforeReturn8 - retOffer8.quote.operatingCopper,
        "return-home at 8 QD must not re-charge the 0..8 QD port debt already settled by remit-home");
    }

    // PR #68 Astra audit finding #4: actual ShipEventDomain._onShipOperation confirmation dialog passes returnOffer and warns below reserve on ordinary foreign dock.
    const fReserve = worldMarketFixture();
    fReserve.data.meta = { ...(fReserve.data.meta ?? {}), revision: 1 };
    fReserve.holding.visibility = "public";
    fReserve.holding.gm.playersCanManageShips = true;
    fReserve.ship.status = "away";
    fReserve.ship.location = { kind: "market", id: "a", regionId: "a", label: "Порт А" };
    fReserve.ship.onboardCopper = 5000;
    fReserve.ship.portBilling = { scope: "market", sinceQd: 0, lastCalculatedQd: 0, dailyCopper: 20, carriedCopper: 0, chargedCopper: 0 };
    const retOffer = quoteWorldShipReturn(fReserve.data, fReserve.holding, fReserve.ship);
    const reserveSummary = shipMoneySummary(fReserve.holding, fReserve.ship, { returnOffer: retOffer, clockQd: 0 });
    assert.equal(reserveSummary.reserveKnown, true, "ordinary foreign port dock must know its return+idle reserve when returnOffer is supplied");
    assert.ok(reserveSummary.reserveCopper > 0, "foreign port reserve includes return trip + idle margin");
    const priorFoundry = globalThis.foundry;
    const priorUi = globalThis.ui;
    const priorUsers = game.users;
    const priorSocket = game.socket;
    let capturedConfirm = null;
    const errors = [];
    const warns = [];
    try {
      SkyholdData.view = () => fReserve.data;
      game.users = [{ id: "gm", isGM: true, active: true }, { id: "player", isGM: false, active: true }];
      game.socket = { emit() {} };
      globalThis.ui = { notifications: { error: (msg) => errors.push(msg), warn: (msg) => warns.push(msg) } };
      globalThis.foundry = {
        ...(priorFoundry ?? {}),
        applications: {
          ...(priorFoundry?.applications ?? {}),
          api: {
            ...(priorFoundry?.applications?.api ?? {}),
            DialogV2: {
              confirm: async (cfg) => { capturedConfirm = cfg; return false; }
            }
          }
        }
      };
      const fakeCard = {
        dataset: { shipCard: fReserve.ship.id, shipHolding: fReserve.holding.id, shipRevision: String(fReserve.data.meta.revision) },
        querySelector: (sel) => sel === "[data-ship-remit-channel]" ? { value: "courier" }
          : sel === "[data-ship-remit-amount]" ? { value: "47" } : null
      };
      const fakeButton = {
        dataset: { action: "ship-remit-home" },
        disabled: false,
        closest: (sel) => sel === "[data-ship-card]" ? fakeCard : null
      };
      const fakeApp = {
        _holdingById: () => fReserve.holding,
        _busyShips: new Set(),
        _shipRetries: new Map(),
        requestRender() {},
        ...ShipEventDomain
      };
      // Test as authorized player (not GM) to verify both managerOperation gate and returnOffer reserve warning.
      game.user.isGM = false;
      await fakeApp._onShipOperation({ preventDefault() {}, currentTarget: fakeButton });
      assert.deepEqual(errors, [], `unexpected ship-remit-home error: ${errors.join("; ")}`);
      assert.deepEqual(warns, [], `unexpected ship-remit-home warning: ${warns.join("; ")}`);
      assert.ok(capturedConfirm, "ship-remit-home must open confirmation dialog for authorized player");
      assert.match(capturedConfirm.content, /меньше рекомендуемого запаса/,
        "confirmation dialog for ordinary foreign port dock must warn when remittance dips below return+idle reserve");
      assert.match(capturedConfirm.content, /Комиссия \(5%\)/, "confirmation dialog uses unified 'Комиссия' terminology");
      assert.doesNotMatch(capturedConfirm.content, /Пошлина/i, "confirmation dialog must not call remittance fee 'Пошлина'");
      fReserve.data.catalog.banks = [{ id: "public", name: "Банк", active: true, visibility: "public" }];
      fReserve.ship.timelineQd = 0;
      fReserve.holding.gm.calendaria = { lastQd: 4 };
      fReserve.ship.portBilling.dailyCopper = 7221;
      fReserve.ship.onboardCopper = 16128;
      fakeCard.querySelector = selector => selector === "[data-ship-remit-channel]" ? { value: "bank" } : { value: "100" };
      await fakeApp._onShipOperation({ preventDefault() {}, currentTarget: fakeButton });
      assert.match(capturedConfirm.content, /58 З 2 С 8 М.*после счетов стоянки.*Дефицит на начисленные счета стоянки: .*13 З 9 С 3 М/);
      fReserve.ship.activeVoyage = { awaitingOutcome: true, outcome: { expenseCopper: 600 } };
      await fakeApp._onShipOperation({ preventDefault() {}, currentTarget: fakeButton });
      assert.match(capturedConfirm.content, /Дефицит на начисленные счета стоянки и рейса: .*19 З 9 С 3 М/);
      delete fReserve.ship.activeVoyage;
      const bankQuote = quoteWorldShipRemittance(fReserve.data, fReserve.holding, fReserve.ship, { channel: "bank", amountCopper: 10000, isGM: false });
      const result = remitWorldShipFunds(fReserve.holding, fReserve.ship, { operationId: "bank-deficit", quote: bankQuote, clockQd: 4 });
      assert.equal(result.paidPortBillCopper, 0);
      assert.equal(fReserve.ship.onboardCopper, 5828);
      const home = worldMarketFixture();
      home.holding.visibility = "public";
      home.holding.gm.playersCanManageShips = true;
      home.ship.onboardCopper = 3;
      const offer = quoteWorldShipRelocation(home.data, home.holding, home.ship, "a");
      home.holding.storage.moneyCopper = offer.quote.recommendedBudgetCopper + offer.quote.preparationCopper - 3 - 17;
      SkyholdData.view = () => home.data;
      fakeApp._holdingById = () => home.holding;
      fakeCard.dataset.shipCard = home.ship.id;
      fakeCard.querySelector = sel => sel === "[data-ship-relocation-port]" ? { value: "a" } : null;
      fakeButton.dataset.action = "ship-relocate-world";
      capturedConfirm = null;
      const message = `В казне поселения не хватает ${formatShipMoney(17)}.`;
      for (const isGM of [true, false]) {
        game.user.isGM = isGM;
        await fakeApp._onShipOperation({ preventDefault() {}, currentTarget: fakeButton });
        assert.deepEqual(errors, [], "expected relocation shortage must not notify as error");
        assert.deepEqual(warns.splice(0), [message], "expected relocation shortage must notify as warn");
        assert.equal(capturedConfirm, null);
      }
      assert.throws(() => departWorldShip(home.holding, home.ship, { operationId: "short-home", offer, clockQd: 0 }),
        { code: "INSUFFICIENT_FUNDS", shortage: 17, message: "Insufficient funds", userMessage: message });
      home.holding.gm.calendaria.lastQd = 4;
      home.ship.portBilling = { scope: "home", sinceQd: 0, lastCalculatedQd: 0, dailyCopper: 10, carriedCopper: 0, chargedCopper: 0 };
      // When ship timelineQd lags behind settlement lastQd, executor departs at worldShipTimelineQd (0), so no debt accrues yet.
      home.ship.timelineQd = 0;
      home.holding.storage.moneyCopper = offer.quote.recommendedBudgetCopper + offer.quote.preparationCopper - 3;
      assert.equal(homeRelocationShortageCopper(home.holding, home.ship, offer.quote), 0,
        "pre-departure shortage must use worldShipTimelineQd instead of settlement lastQd");
      capturedConfirm = null;
      game.user.isGM = true;
      await fakeApp._onShipOperation({ preventDefault() {}, currentTarget: fakeButton });
      assert.deepEqual(errors, [], "lagging ship clock must not falsely block relocation dialog");
      assert.deepEqual(warns, [], "lagging ship clock must not warn when ship timelineQd has no unpaid debt");
      assert.ok(capturedConfirm, "relocation confirmation opens when ship timelineQd has no unpaid debt");
      {
        const draft = structuredClone(home.holding);
        const draftShip = draft.special.ships.list[0];
        const departed = departWorldShip(draft, draftShip, {
          operationId: "lagging-clock", offer, clockQd: worldShipTimelineQd(draft, draftShip)
        });
        assert.equal(departed.ok, true, "executor departure succeeds at worldShipTimelineQd with zero extra copper");
      }
      // Once ship timelineQd catches up to 4, 10 copper of port debt accrues and is included in the full departure shortage.
      home.ship.timelineQd = 4;
      const offerAt4 = quoteWorldShipRelocation(home.data, home.holding, home.ship, "a");
      const baseShortTreasury = offerAt4.quote.recommendedBudgetCopper + offerAt4.quote.preparationCopper - 3 - 17;
      const fullDebtPlusDepartureShortage = (10 - 3 - 2) + offerAt4.quote.recommendedBudgetCopper + (offerAt4.quote.preparationCopper ?? 0);
      for (const [treasury, expected] of [[baseShortTreasury, 27], [2, fullDebtPlusDepartureShortage]]) {
        home.holding.storage.moneyCopper = treasury;
        capturedConfirm = null;
        const before = structuredClone(home.data);
        for (const isGM of [true, false]) {
          game.user.isGM = isGM;
          await fakeApp._onShipOperation({ preventDefault() {}, currentTarget: fakeButton });
          assert.deepEqual(errors, [], "relocation shortage with unpaid port debt must not notify as error");
          assert.deepEqual(warns.splice(0), [`В казне поселения не хватает ${formatShipMoney(expected)}.`]);
          assert.equal(capturedConfirm, null);
          assert.deepEqual(home.data, before);
        }
        const draft = structuredClone(home.holding);
        const depart = () => departWorldShip(draft, draft.special.ships.list[0], { operationId: "home-debt", offer: offerAt4, clockQd: 4 });
        if (treasury === 2) {
          assert.equal(depart().shortageCopper, 5, "direct departWorldShip still reports unpaid port debt shortage");
        } else {
          assert.throws(depart, { code: "INSUFFICIENT_FUNDS", shortage: expected });
        }
        const funded = structuredClone(home.holding);
        funded.storage.moneyCopper += expected;
        const fundedResult = departWorldShip(funded, funded.special.ships.list[0], { operationId: "home-debt-funded", offer: offerAt4, clockQd: 4 });
        assert.equal(fundedResult.ok, true, "adding the reported shortage lets departure succeed in one top-up");
        assert.equal(funded.storage.moneyCopper, 0);
      }
    } finally {
      globalThis.foundry = priorFoundry;
      globalThis.ui = priorUi;
      game.users = priorUsers;
      game.socket = priorSocket;
    }

    // PR #68 Astra re-check finding: transport settlement (advanceTransportShipments) and transport-ship-sync
    // must record delivered ship remittances as dedicated `${id}:deliver` entries and NOT lump them into residual transport transfer.
    const fTrans = worldMarketFixture();
    fTrans.data.meta = { ...(fTrans.data.meta ?? {}), revision: 1 };
    fTrans.holding.storage.moneyCopper = 1000;
    fTrans.holding.gm.calendaria = { ...(fTrans.holding.gm.calendaria ?? {}), lastQd: 20 };
    fTrans.ship.status = "away";
    fTrans.ship.location = { kind: "transit", id: "", regionId: "", label: "В пути" };
    fTrans.ship.timelineQd = 8;
    fTrans.ship.onboardCopper = 0;
    fTrans.ship.homeUpkeepEnabled = false;
    fTrans.ship.transportOrderId = "ord-own-ship-1";
    fTrans.ship.portBilling = { scope: "home", sinceQd: 8, lastCalculatedQd: 8, dailyCopper: 0, chargedCopper: 0, carriedCopper: 0 };
    fTrans.ship.remittances = [{
      id: "remit-via-transport", shipId: fTrans.ship.id, channel: "courier", channelLabel: "Посыльный",
      from: { kind: "market", id: "a", regionId: "a", label: "Тайная бухта" },
      distanceKm: 120, amountCopper: 1500, feeCopper: 75, totalDebitCopper: 1575,
      sentAtQd: 8, delayQd: 4, arrivalQd: 12, deliveredAtQd: null, status: "in-transit"
    }];
    fTrans.holding.special.transportV2 = {
      version: 2,
      orders: [{
        id: "ord-own-ship-1", direction: "inbound", status: "delivered", ownShipId: fTrans.ship.id,
        shipReleased: false, shipArrived: false, shipCostsReconciled: true, shipExpenseRecordedCopper: 0,
        shipOrigin: { kind: "home", id: fTrans.holding.id, regionId: "home", label: fTrans.holding.name },
        fundingNeededCopper: 0, insurancePaidCopper: 0, clockOffsetQd: 0, history: [],
        plan: { approachCopper: 0, shipReleaseQd: 16, stages: [] },
        money: { escrowCopper: 0, reserveCopper: 0, spentCopper: 0, refundedCopper: 0 },
        commercial: { marketLabel: "Рынок", targetRoomId: "outdoors" },
        stages: [{
          status: "arrived",
          service: { kind: "owned", companyId: `owned:${fTrans.ship.id}`, ownShipId: fTrans.ship.id, idleUpkeepCopperPerDay: 0, returnAtEnd: false },
          totalCopper: 0, receipts: [],
          runs: [{ id: "run-1", status: "completed", releaseQd: 16, releaseLocation: `${fTrans.holding.id}:holding` }]
        }]
      }]
    };
    const loggedTransportEntries = [];
    advanceTransportShipments(fTrans.data, fTrans.holding, 20, {
      _appendStorageLog: (_h, rows) => loggedTransportEntries.push(...rows)
    });
    assert.equal(fTrans.holding.storage.moneyCopper, 2500, "advanceTransportShipments credits delivered remittance");
    const remitEntry = loggedTransportEntries.find((e) => e.operationId === "remit-via-transport:deliver");
    assert.ok(remitEntry, "advanceTransportShipments records dedicated remittance delivery entry");
    assert.equal(remitEntry.qty, 1500);
    assert.doesNotMatch(remitEntry.note, /Тайная бухта/, "transport remittance entry does not leak port name");
    assert.equal(loggedTransportEntries.some((e) => e.name === "Возврат транспортного резерва и бортовых денег"), false,
      "remittance must not be lumped into residual transport reserve refund");

    // transport-ship-sync also logs delivered remittances via remittanceDeliveryStorageEntry
    fTrans.ship.remittances.push({
      id: "remit-via-sync", shipId: fTrans.ship.id, channel: "bank", channelLabel: "Банковский перевод",
      from: { kind: "market", id: "a", regionId: "a", label: "Тайная бухта" },
      distanceKm: 120, amountCopper: 800, feeCopper: 24, totalDebitCopper: 824,
      sentAtQd: 12, delayQd: 4, arrivalQd: 16, deliveredAtQd: null, status: "in-transit"
    });
    const syncLogged = [];
    const execTransport = createTransportOperationExecutor({
      getUser: () => ({ id: "gm", isGM: true }),
      workflow: () => ({ _appendStorageLog: (_h, rows) => syncLogged.push(...rows) }),
      transaction: async (updater) => updater(fTrans.data, { skip: (value) => value })
    });
    await execTransport({
      type: "transport-ship-sync", operationId: "sync-remit-1", holdingId: fTrans.holding.id, shipId: fTrans.ship.id,
      expectedRevision: fTrans.data.meta.revision, sourceToken: transportSourceToken(fTrans.data, fTrans.holding)
    }, { userId: "gm", remote: false });
    assert.equal(fTrans.holding.storage.moneyCopper, 3300);
    const syncEntry = syncLogged.find((e) => e.operationId === "remit-via-sync:deliver");
    assert.ok(syncEntry, "transport-ship-sync records dedicated remittance delivery entry");
    assert.equal(syncEntry.qty, 800);
    assert.doesNotMatch(syncEntry.note, /Тайная бухта/);
  } finally {
    SkyholdData.view = priorView;
    game.user.isGM = priorGM;
  }
}

// Ship remittance UX polish: channel minimums (1 З courier / 100 З bank), exact max-amount math, live preview, unavailable reasons & draft cleanup.
{
  assert.equal(SHIP_REMITTANCE_CHANNELS.courier.minAmountCopper, 100);
  assert.equal(SHIP_REMITTANCE_CHANNELS.bank.minAmountCopper, 10_000);
  assert.equal(maxWorldShipRemittanceCopper(109, "courier"), 99);
  assert.equal(maxWorldShipRemittanceCopper(110, "courier"), 100);
  assert.equal(maxWorldShipRemittanceCopper(2100, "courier"), 2000);
  assert.equal(maxWorldShipRemittanceCopper(10299, "bank"), 9999);
  assert.equal(maxWorldShipRemittanceCopper(10300, "bank"), 10000);
  for (const channel of ["courier", "bank"]) {
    for (const budget of [11, 109, 110, 111, 209, 210, 211, 2099, 2100, 2101, 10299, 10300, 10301, 50000]) {
      const maxAmt = maxWorldShipRemittanceCopper(budget, channel);
      if (maxAmt > 0) {
        assert.ok(maxAmt + worldShipRemittanceFeeCopper(maxAmt, channel) <= budget,
          `max remittance ${maxAmt} + fee must fit in budget ${budget} (${channel})`);
      }
      assert.ok((maxAmt + 1) + worldShipRemittanceFeeCopper(maxAmt + 1, channel) > budget,
        `max remittance ${maxAmt} must be tight for budget ${budget} (${channel})`);
    }
  }

  const emptyState = evaluateShipRemittanceDraft({ channel: "courier", rawAmount: "", walletCopper: 5000, portDebtCopper: 100, reserveCopper: 1000, reserveKnown: true });
  assert.equal(emptyState.valid, false);
  assert.equal(emptyState.tone, "muted");
  assert.equal(emptyState.canFillMax, true);
  assert.equal(emptyState.canFillAboveReserve, true);
  const withBills = buildShipRemittanceFormState({
    channels: [{ ...SHIP_REMITTANCE_CHANNELS.courier, available: true }],
    moneySummary: { walletCopper: 5000, portDebtCopper: 200, outcomeDueCopper: 600, reserveKnown: true, reserveCopper: 1000 },
    portDebtCopper: 100
  });
  assert.equal(withBills.initialPreview.maxAmountCopper, maxWorldShipRemittanceCopper(4200, "courier"));
  assert.equal(withBills.initialPreview.aboveReserveAmountCopper, maxWorldShipRemittanceCopper(3200, "courier"));
  assert.equal(withBills.initialPreview.physicalMaxGold, "46.66");
  assert.match(withBills.initialPreview.limitsText, /46\.66 З.*40\.00 З.*30\.47 З/);
  assert.equal(withBills.channels[0].aboveReserveAmountCopper, withBills.initialPreview.aboveReserveAmountCopper);
  const presets = ["above-reserve", "max"].map((shipRemitPreset) => ({ dataset: { action: "ship-remit-preset", shipRemitPreset } }));
  const amount = { value: "" }, submit = {}, clicks = [];
  const form = {
    dataset: { shipRemitWallet: "5000", shipRemitDebt: "100", shipRemitReserve: "1000", shipRemitReserveKnown: "1" },
    querySelectorAll: (selector) => selector === "[data-ship-remit-preset]" ? presets : [],
    querySelector: (selector) => selector === "[data-ship-remit-amount]" ? amount : selector === '[data-action="ship-remit-home"]' ? submit : null
  };
  const windowApp = new SkyholdShipApp({ holdingId: holding.id, shipId: ship.id });
  let operations = 0;
  windowApp._onShipOperation = () => { operations += 1; };
  windowApp.element.contains = () => true;
  windowApp.element.addEventListener = (type, handler) => { if (type === "click") clicks.push(handler); };
  windowApp.element.querySelector = (selector) => selector === "[data-ship-remit-form]" ? form : form.querySelector(selector);
  await windowApp._onRender({}, {});
  assert.equal(submit.disabled, true);
  assert.equal(amount.max, "46.66", "manual amount is capped by current funds, not the recommended reserve");
  form.dataset.shipRemitOutcome = "600";
  assert.equal(windowApp._syncRemittanceForm().maxAmountCopper, maxWorldShipRemittanceCopper(4300, "courier"));
  delete form.dataset.shipRemitOutcome;
  for (const [index, budget] of [3900, 4900].entries()) {
    const button = presets[index];
    assert.equal(button.disabled, false);
    clicks.at(-1)({ type: "click", target: { closest: () => button }, preventDefault() {} });
    const copper = Math.round(Number(amount.value) * 100);
    assert.ok(copper + worldShipRemittanceFeeCopper(copper, "courier") <= budget);
    assert.ok(copper + 1 + worldShipRemittanceFeeCopper(copper + 1, "courier") > budget);
    assert.equal(submit.disabled, false);
  }
  assert.equal(operations, 0);
  form.dataset.shipRemitWallet = "1000";
  windowApp._syncRemittanceForm();
  assert.deepEqual(presets.map((button) => button.disabled), [true, false]);
  form.dataset.shipRemitWallet = "100";
  windowApp._syncRemittanceForm();
  assert.deepEqual(presets.map((button) => button.disabled), [true, true]);
  assert.equal(submit.disabled, true);
  assert.match(emptyState.message, /Мин\. 1 З.*5% \(мин\. 1 С\)/);

  const belowCourier = evaluateShipRemittanceDraft({ channel: "courier", rawAmount: "0.99", walletCopper: 5000 });
  assert.equal(belowCourier.valid, false);
  assert.equal(belowCourier.tone, "error");
  assert.match(belowCourier.message, /Минимальная сумма.*1 З/);

  const belowBank = evaluateShipRemittanceDraft({ channel: "bank", rawAmount: "99.99", walletCopper: 20000 });
  assert.equal(belowBank.valid, false);
  assert.equal(belowBank.tone, "error");
  assert.match(belowBank.message, /Минимальная сумма.*100 З/);

  const lowWalletBank = evaluateShipRemittanceDraft({ channel: "bank", rawAmount: "100", walletCopper: 10299 });
  assert.equal(lowWalletBank.valid, false);
  assert.equal(lowWalletBank.tone, "warning");
  assert.equal(lowWalletBank.canFillMax, false);

  const okCourier = evaluateShipRemittanceDraft({ channel: "courier", rawAmount: "20", walletCopper: 5000, portDebtCopper: 100, reserveCopper: 1000, reserveKnown: true });
  assert.equal(okCourier.valid, true);
  assert.equal(okCourier.tone, "ok");
  assert.equal(okCourier.feeCopper, 100);
  assert.equal(okCourier.totalDebitCopper, 2100);
  assert.equal(okCourier.afterOnboardCopper, 2800);
  assert.equal(okCourier.belowReserve, false);
  assert.match(okCourier.message, /В казну: 20 З · комиссия 1 З · с борта 21 З/);

  const warnReserve = evaluateShipRemittanceDraft({ channel: "courier", rawAmount: "40", walletCopper: 5000, portDebtCopper: 100, reserveCopper: 1000, reserveKnown: true });
  assert.equal(warnReserve.valid, true);
  assert.equal(warnReserve.tone, "warning");
  assert.equal(warnReserve.belowReserve, true);
  assert.match(warnReserve.message, /ниже запаса/);

  const overBudget = evaluateShipRemittanceDraft({ channel: "courier", rawAmount: "49", walletCopper: 5000, portDebtCopper: 100 });
  assert.equal(overBudget.valid, false);
  assert.equal(overBudget.tone, "error");
  assert.match(overBudget.message, /Недостаточно средств на борту/);

  // Unavailable reasons in prepareShipWindowContext for player without permission, ship in transit, and ship at home
  const priorGM = game.user.isGM;
  const priorUsers = game.users;
  const priorSocket = game.socket;
  try {
    game.users = [{ id: "gm", isGM: true, active: true }, { id: "player", isGM: false, active: true }];
    game.socket = { emit() {} };
    const fUi = worldMarketFixture();
    fUi.holding.visibility = "public";
    fUi.holding.gm.playersCanManageShips = false;
    fUi.ship.status = "away";
    fUi.ship.location = { kind: "market", id: "a", regionId: "a", label: "Порт А" };
    fUi.ship.onboardCopper = 15000;
    game.user.isGM = false;
    const noPermRow = prepareShipWindowContext(fUi.holding, { data: fUi.data, shipId: fUi.ship.id }).rows[0];
    assert.equal(noPermRow.canRemitHome, false);
    assert.match(noPermRow.remittanceUnavailableReason, /не разрешил управление кораблями|правом на корабли/);

    fUi.holding.gm.playersCanManageShips = true;
    fUi.data.catalog.banks = [{ id: "pub-bank", name: "Купеческий банк", active: true, visibility: "public" }];
    const allowedRow = prepareShipWindowContext(fUi.holding, { data: fUi.data, shipId: fUi.ship.id }).rows[0];
    assert.equal(allowedRow.canRemitHome, true);
    assert.equal(allowedRow.remittanceUnavailableReason, "");
    assert.equal(allowedRow.remittanceChannels.find((c) => c.id === "courier").minAmountText, "1 З");
    assert.equal(allowedRow.remittanceChannels.find((c) => c.id === "bank").minAmountText, "100 З");
    assert.equal(allowedRow.remittanceChannels.find((c) => c.id === "courier").minFeeText, "1 С");
    fUi.ship.timelineQd = 0;
    fUi.holding.gm.calendaria = { lastQd: 4 };
    fUi.ship.portBilling = { scope: "market", sinceQd: 0, lastCalculatedQd: 0, dailyCopper: 7221, carriedCopper: 0, chargedCopper: 0 };
    const channel = { value: "courier" };
    const query = form.querySelector;
    form.querySelector = selector => selector === "[data-ship-remit-channel]" ? channel : query(selector);
    for (const [wallet, above, max] of [[26538, 7962, 18397], [16128, 0, 8482]]) {
      fUi.ship.onboardCopper = wallet;
      const snapshot = prepareShipWindowContext(fUi.holding, { data: fUi.data, shipId: fUi.ship.id }).rows[0].remittanceForm;
      assert.deepEqual([snapshot.portDebtCopper, snapshot.projectedDebtCopper], [0, 7221]);
      assert.equal(snapshot.initialPreview.maxAmountCopper, max);
      Object.assign(form.dataset, { shipRemitWallet: String(snapshot.walletCopper), shipRemitDebt: String(snapshot.portDebtCopper),
        shipRemitProjectedDebt: String(snapshot.projectedDebtCopper), shipRemitReserve: "10956" });
      const preview = windowApp._syncRemittanceForm();
      assert.deepEqual([preview.aboveReserveAmountCopper, preview.maxAmountCopper], [above, max]);
      assert.equal(presets[0].disabled, !above);
      for (const [index, copper] of [above, max].entries()) {
        if (!copper) continue;
        windowApp._applyRemittancePreset(presets[index]);
        assert.equal(Math.round(Number(amount.value) * 100), copper);
      }
    }
    channel.value = "bank";
    amount.value = "100";
    const manual = windowApp._syncRemittanceForm();
    assert.deepEqual([manual.valid, manual.canFillMax, manual.afterOnboardCopper, manual.availableAfterBills, manual.deficitCopper],
      [true, false, 5828, 0, 1393]);
    assert.match(manual.message, /дефицит на начисленные счета стоянки.*ниже запаса/);

    fUi.ship.activeVoyage = { id: "v-transit", awaitingOutcome: false, remainingQd: 4 };
    const transitRow = prepareShipWindowContext(fUi.holding, { data: fUi.data, shipId: fUi.ship.id }).rows[0];
    assert.equal(transitRow.canRemitHome, false);
    assert.match(transitRow.remittanceUnavailableReason, /стоянки в чужом порту/);

    assert.equal(shipRemittanceUnavailableReason({ isWorld: true, atHome: true, canRemitHome: false }), "",
      "ship at home uses direct home transfer instead of unavailable remittance notice");
  } finally {
    game.user.isGM = priorGM;
    game.users = priorUsers;
    game.socket = priorSocket;
  }

  // Ship view state clears remit draft after successful remit-home operation
  const remitViewState = createShipViewState();
  const remitListeners = {};
  const remitInput = {
    type: "number", value: "", dataset: { shipDraft: "remit-amount" },
    closest: (sel) => sel === "[data-ship-draft]" ? remitInput
      : sel === "[data-ship-draft-scope]" ? { dataset: { shipDraftScope: `remit:${ship.id}` } }
        : { dataset: { shipHoldingRoot: holding.id } }
  };
  const remitRoot = {
    querySelectorAll: (sel) => sel === "[data-ship-draft]" ? [remitInput] : [],
    addEventListener: (type, fn) => { remitListeners[type] = fn; }
  };
  remitViewState.bind(remitRoot);
  remitInput.value = "25.00";
  remitListeners.input({ target: remitInput });
  remitInput.value = "";
  remitViewState.bind(remitRoot);
  assert.equal(remitInput.value, "25.00", "remit amount draft survives rerender before submit");
  remitViewState.clearOperation({ type: "remit-home", holdingId: holding.id, shipId: ship.id });
  remitInput.value = "";
  remitViewState.bind(remitRoot);
  assert.equal(remitInput.value, "", "remit amount draft is cleared after successful remittance");

  // Remote GM update while player holds focus on Finance tab button must rerender immediately;
  // focus inside remit amount input defers and flushes on focusout.
  const previousDocument = globalThis.document;
  const tabButton = { tagName: "BUTTON", matches: () => false };
  const amountField = { tagName: "INPUT", type: "number", matches: (s) => s.includes("input") };
  const focusListeners = [];
  const fakeShipRoot = {
    contains: (node) => node === tabButton || node === amountField,
    addEventListener: (type, fn, opts) => {
      const entry = { type, fn, aborted: false };
      opts?.signal?.addEventListener?.("abort", () => { entry.aborted = true; });
      focusListeners.push(entry);
    }
  };
  const liveShipApp = new SkyholdShipApp({ holdingId: holding.id, shipId: ship.id });
  let liveShipRenders = 0;
  liveShipApp.element = fakeShipRoot;
  const scheduledRender = liveShipApp.requestRender.bind(liveShipApp);
  liveShipApp.requestRender = () => { liveShipRenders += 1; };
  const liveKey = `${holding.id}\u0000${ship.id}`;
  SkyholdShipApp.instances.set(liveKey, liveShipApp);
  try {
    globalThis.document = { activeElement: tabButton };
    SkyholdShipApp.rerenderOpen({ skipFocused: true });
    assert.equal(liveShipRenders, 1, "ship window focused on Finance tab button rerenders immediately on remote GM update");

    globalThis.document = { activeElement: amountField };
    SkyholdShipApp.rerenderOpen({ skipFocused: true });
    assert.equal(liveShipRenders, 1, "ship window focused inside numeric amount input defers remote rerender");
    for (const entry of [...focusListeners]) {
      if (entry.type === "focusout" && !entry.aborted) entry.fn({ relatedTarget: tabButton });
    }
    assert.equal(liveShipRenders, 2, "ship window flushes deferred remote rerender once focus leaves input");
    tabButton.getAttribute = name => name === "data-ship-window-tab" ? "finance" : null;
    const replacement = { focus() { document.activeElement = this; } };
    fakeShipRoot.querySelector = selector => selector === 'button[data-ship-window-tab="finance"]' ? replacement : null;
    for (const moved of [false, true]) {
      document.activeElement = tabButton;
      tabButton.isConnected = true;
      const other = { tagName: "INPUT" };
      liveShipApp.render = async () => {
        tabButton.isConnected = false;
        document.activeElement = moved ? other : null;
      };
      await scheduledRender({ focus: false });
      assert.equal(document.activeElement, moved ? other : replacement);
    }
  } finally {
    SkyholdShipApp.instances.delete(liveKey);
    globalThis.document = previousDocument;
  }
}
{
  const { createShipSocketApi } = await import("../data/ship-socket.js");
  const { registerSettings } = await import("../data/settings.js");
  const originalGame = globalThis.game;
  const settings = new Map(), refreshes = [];
  const meta = { revision: 3, storageCommit: { writeComplete: false } };
  globalThis.game = { user: { id: "player", isGM: false }, users: { contents: [{ id: "gm", active: true, isGM: true }] },
    socket: { emit() {} }, settings: { register: (_, key, options) => settings.set(key, options), get: () => meta } };
  try {
    registerSettings((revision) => refreshes.push(revision));
    const api = createShipSocketApi({ getShipRevision: () => meta.storageCommit.writeComplete ? meta.revision : 2 });
    let settled = false;
    const request = api.requestShipOperation({ operationId: "late" }).then(() => { settled = true; });
    const response = api.handleShipPayload({ type: "playerShipOperationResponse", requestId: "late", operationId: "late",
      userId: "player", gmId: "gm", command: { ok: true, operationId: "late", revision: 3 } }, "gm");
    settings.get("skyholdMeta").onChange();
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(settled, false);
    assert.deepEqual(refreshes, []);
    meta.storageCommit.writeComplete = true;
    for (const key of ["skyholdMeta", "skyholdHoldings", "skyholdCatalog"]) settings.get(key).onChange();
    await Promise.all([request, response, new Promise((resolve) => setTimeout(resolve, 75))]);
    assert.deepEqual(refreshes, [3]);
  } finally { globalThis.game = originalGame; }
}
console.log("Ship window: lightweight overview, selected detail, crew membership/drafts, GM reroll intent, stale settings guards, exact shortfalls and lazy load failure feedback passed.");
