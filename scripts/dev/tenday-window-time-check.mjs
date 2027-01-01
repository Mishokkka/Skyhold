import assert from "node:assert/strict";
import { SkyholdData } from "../data/store.js";

globalThis.foundry = { applications: { api: {
  ApplicationV2: class {
    async _prepareContext() { return {}; }
    async _onRender() {}
    render() { this.rendered = true; renders++; return this; }
    async close(options) { await Promise.resolve(); this.rendered = false; await this._onClose(options); }
    async _onClose() {}
  },
  HandlebarsApplicationMixin: (Base) => Base
} } };
const hooks = new Map();
let hookId = 0;
globalThis.Hooks = {
  on(name, callback) { const id = ++hookId; hooks.set(id, { name, callback }); return id; },
  off(name, id) { assert.equal(hooks.get(id)?.name, name); hooks.delete(id); }
};
const emit = (name) => { for (const hook of hooks.values()) if (hook.name === name) hook.callback(); };
const { SkyholdTendayApp, tendayStepLabel, controlCheckRows } = await import("../apps/tenday-app.js");
const { foodStockPreview, shipPortPreview } = await import("../apps/domains/tenday-preview.js");
const { FinanceEconomyDomain } = await import("../apps/domains/finance/economy-domain.js");
const { formatShipMoney } = await import("../core/ship-gold.js");
{
  const stock = { buildings: { list: [{ id: "hidden", visibility: "gm" }] }, storage: { resources: [
    { resourceId: "vegetables", qty: 6 }, { resourceId: "animal-feed", qty: 20 }, { resourceId: "food", qty: 3 },
    { resourceId: "food", qty: 4, noAutoConsume: true }, { resourceId: "milk", qty: 50, roomId: "hidden" }
  ] } };
  const deps = FinanceEconomyDomain._foodConsumptionDependencies();
  assert.deepEqual(foodStockPreview(stock, { isGM: false }, 5, deps),
    { readyFoodUnits: 3, rawFoodUnits: 6, excludedFoodUnits: 4, requiredFoodUnits: 5, warnRaw: true });
  assert.equal(foodStockPreview(stock, { isGM: false }, 5, deps, { availableBeforeConsumption: 5, eaten: 5 }).warnRaw, false,
    "planned food production covering ration suppresses false raw-ingredients warning");
  assert.equal(foodStockPreview(stock, { isGM: false }, 15, deps, { availableBeforeConsumption: 4, eaten: 15 }).warnRaw, false,
    "multi-tenday batch covered by cumulative eaten units suppresses false raw-ingredients warning");
  assert.equal(foodStockPreview(stock, { isGM: false }, 5, deps, { availableBeforeConsumption: 4, eaten: 4 }).warnRaw, true,
    "shortfall after production still warns about unused raw ingredients");
  assert.equal(foodStockPreview(stock, { isGM: true }, 3, deps).rawFoodUnits, 56);
  assert.equal(foodStockPreview(stock, { isGM: true }, 3, deps).warnRaw, false);
  const homeShip = { id: "home-boat", name: "Home", navigationMode: "world", onboardCopper: 500,
    location: { kind: "home", id: "h", label: "Home" }, pendingPortBillCopper: 0,
    portBilling: { sinceQd: 0, dailyCopper: 5, chargedCopper: 50, carriedCopper: 0 },
    worldLedger: [{ id: "home-boat:idle:home:0:40:0", externalDeltaCopper: -50 }] };
  assert.deepEqual(shipPortPreview({}, { special: { ships: { list: [homeShip] } }, gm: { calendaria: { lastQd: 40 } } }, {}, { isGM: true }), [],
    "calm docked ship at home without unpaid debt must not clutter preview attention");
  const ship = { id: "boat", name: "Boat", navigationMode: "world", onboardCopper: 5,
    location: { kind: "market", regionId: "private", label: "Secret" }, pendingPortBillCopper: 20,
    portBilling: { sinceQd: 0, dailyCopper: 2, chargedCopper: 0, carriedCopper: 0 } };
  const after = { special: { ships: { list: [ship] } }, gm: { calendaria: { lastQd: 40 } } };
  const markets = { catalog: { eventRegions: [{ value: "private", countryId: "hidden" }],
    marketEconomy: { countries: [{ id: "hidden", visibility: "gm" }] } } };
  const [warning] = shipPortPreview({}, after, markets, { isGM: false });
  assert.equal(warning.severity, "warning");
  assert.doesNotMatch(warning.title, /Secret/);
  assert.match(warning.text, /заблокирован/);
  assert.ok(warning.text.includes(`долг: ${formatShipMoney(20)}`));
  assert.match(shipPortPreview({}, after, markets, { isGM: true })[0].title, /Secret/);
  ship.pendingPortBillCopper = 0;
  ship.portBilling.chargedCopper = 20;
  ship.worldLedger = [{ id: "boat:idle:market:0:40:0", externalDeltaCopper: -20 }];
  const [low] = shipPortPreview({}, after, markets, { isGM: false });
  assert.match(low.text, /следующий десятник/);
  assert.ok(low.text.includes(`Спишется: ${formatShipMoney(20)}`));
  ship.onboardCopper = 1000;
  const [idle] = shipPortPreview({}, after, markets, { isGM: false });
  assert.equal(idle.severity, "warning");
  assert.ok(idle.text.includes(`Простой в чужом порту без рейса (${formatShipMoney(2)}/день)`));
  assert.ok(idle.text.includes(`Спишется: ${formatShipMoney(20)}`));
  after.special.market = { outbound: { orders: [{ ownShipId: ship.id, status: "active" }] } };
  assert.equal(shipPortPreview({}, after, markets, { isGM: false })[0].severity, "info");
  delete after.special.market;
  ship.onboardCopper = 5;
  ship.activeVoyage = { id: "v-await", awaitingOutcome: true };
  const [awaitingRow] = shipPortPreview({}, after, markets, { isGM: false });
  assert.ok(awaitingRow, "foreign-port ship awaiting voyage outcome must still show port-runway forecast");
  assert.match(awaitingRow.text, /следующий десятник/);
  ship.onboardCopper = 1000;
  const [awaitingFunded] = shipPortPreview({}, after, markets, { isGM: false });
  assert.equal(awaitingFunded.severity, "warning", "funded ship awaiting voyage outcome in foreign port still warns about daily layover");
  assert.ok(awaitingFunded.text.includes(`Простой в чужом порту (ожидает итогов рейса, ${formatShipMoney(2)}/день)`));
}
const { tendayWorkAttention, tendayProductionReportRows } = await import("../engines/production/projection.js");
assert.equal(tendayStepLabel({ clock: { beforePeriod: 1 }, qd: 40 }), "Десятник №2");
assert.equal(tendayStepLabel({ clock: { beforePeriod: 3 }, qd: 120 }, 2), "Десятник №5 · шаг 2 из 3");
const clinic = { buildingName: "Лазарет", label: "Лекарь", plannedQd: 18, workQd: 0, warnings: ["composition-missing"] };
const shortage = { ...clinic, sourceId: "clinic", functionId: "doctor", warnings: ["consumables"] };
const limited = { production: { operations: [shortage, { ...shortage, workQd: 12, completed: [{}] },
  { ...shortage, harvestedQty: 4 }, { ...shortage, completedCount: 2 }] } };
assert.match(tendayWorkAttention(limited)[1], /частично .*12\/18 QD, партий: 1.*на остаток не хватает расходников/);
const limitedRows = tendayProductionReportRows(limited);
assert.equal(limitedRows.skipped.length, 1);
assert.equal(limitedRows.partial.length, 3);
assert.match(limitedRows.partial[1], /собрано: 4/);
const periods = [{ operations: [shortage] }, { operations: [shortage, { ...shortage, sourceId: "other" }, clinic] }, { operations: [] }];
const attention = tendayWorkAttention({ production: { periods } }, 1);
assert.equal(attention.length, 3);
assert.equal(attention[0], "Лазарет — Лекарь: назначено 18 QD — не хватает расходников · в десятниках №2 и №3");
const legacy = { rolls: [3, 6], successes: 1, crimeDeficit: 2 };
assert.deepEqual(controlCheckRows(legacy, true).map((row) => row.text), ["3, 6 → шестёрок: 1"]);
const pools = { crime: { rolls: Array(8).fill(6), successes: 8 }, crimeDice: 8, crimeRiskPercent: 77, unrest: { rolls: [], successes: 0 }, unrestDice: 0 };
assert.deepEqual(controlCheckRows(pools, false).map((row) => row.text), ["8к6 · 77%", "Проверка не требуется"]);
assert.equal(controlCheckRows(pools, true)[0].details, Array(8).fill(6).join(", "));
const demandIdle = { buildingName: "Лавка", label: "Торговля", plannedQd: 12, workQd: 0, warnings: [], ready: { revenueMode: "internal-demand" } };
const demandSold = { ...demandIdle, workQd: 12 };
const output = { sourceId: "mill", functionId: "craft:logs", resourceId: "wood", qty: 2 };
const production = { operations: [clinic, { ...clinic, plannedQd: 0 }, { ...clinic, workQd: 18, warnings: [] }, demandIdle, demandSold],
  outputs: [...Array(6).fill(output), { ...output, functionId: "craft:other" }, { ...output, sourceId: "other" }] };
assert.deepEqual(tendayWorkAttention({ production }), [
  "Лазарет — Лекарь: назначено 18 QD — Не выполнен обязательный состав специалистов",
  "Лавка — Торговля: назначено 12 QD — нет продаж по внутреннему спросу"
]);
const grouped = tendayProductionReportRows({ production }, { groupOutputs: true }).produced;
assert.equal(grouped.length, 3);
assert.match(grouped[0].text, /\+12 \(6 партий\)/);
assert.equal(grouped[0].details.length, 6);
assert.equal(typeof grouped[1], "string");
assert.equal(tendayProductionReportRows({ production }).produced.length, 8);
for (const code of ["disabled", "noCapacity", "composition-missing", "consumables", "insufficientWork", "unfunded", "prerequisites"]) {
  const report = { production: { operations: [{ ...clinic, warnings: [code] }] } };
  assert.doesNotMatch([...tendayWorkAttention(report), ...tendayProductionReportRows(report).skipped].join(" "), new RegExp(code));
}
const data = { holdings: [{ id: "village", gm: { food: { rationUnitsPerResident: 10 } } }] };
SkyholdData.view = () => data;
let current = true, calculations = 0, renders = 0;
const workflow = {
  _tendayDependencyHash: () => "unchanged-data",
  _isPreparedTendayCurrent: () => current,
  async _prepareTendayOperation() {
    calculations++;
    return current ? { ok: true, operationId: `period-${calculations}`, dependencyHash: "unchanged-data" }
      : { ok: false, message: "Calendar is behind the target" };
  }
};
const { buildTendayOperationPayload, hydrateTendayOperation } = await import("../engines/tenday/operation-payload.js");
const history = new SkyholdTendayApp({ workflow, holdingId: "village" });
history.phase = "history";
const payload = buildTendayOperationPayload({ qd: 40, events: {
  entries: [{ index: 1, control: pools }], events: [{ title: "Кража", kind: "control", visibility: "public", gmText: "secret-note", effects: [] }]
} });
history.prepared = hydrateTendayOperation({ payload });
globalThis.game = { user: { isGM: true } };
const gmReport = await history._prepareContext({});
assert.equal(gmReport.eventPlans[0].checks[0].details, Array(8).fill(6).join(", "));
assert.equal(gmReport.eventResults[0].gmText, "secret-note");
assert.equal(gmReport.metrics.moneyAfter, "—", "a missing historical balance is not zero");
history.prepared.changeSet.money = { key: "money", label: "Казна", before: 10000, after: 9877, delta: -123, deltaText: "-123" };
const treasuryReport = await history._prepareContext({});
assert.equal(treasuryReport.metrics.moneyAfter, "98 З 7 С 7 М");
assert.equal(treasuryReport.metrics.moneyDelta, "−1 З 2 С 3 М");
assert.equal(treasuryReport.changeGroups.find(group => group.key === "core").rows.find(row => row.key === "money").deltaText,
  treasuryReport.metrics.moneyDelta);
assert.ok(treasuryReport.economySections.find(section => section.key === "treasury").rows[0].text.includes(treasuryReport.metrics.moneyAfter));
history.prepared.changeSet.money = { before: 0, after: 0 };
assert.equal((await history._prepareContext({})).metrics.moneyAfter, "0 М");
history.prepared.changeSet.money = { before: 0, after: 9877 };
assert.equal((await history._prepareContext({})).metrics.moneyDelta, "+98 З 7 С 7 М");
globalThis.game.user.isGM = false;
const playerReport = await history._prepareContext({});
assert.equal(playerReport.metrics.moneyAfter, "—");
assert.equal(playerReport.metrics.moneyClass, "is-neutral");
assert.ok(!JSON.stringify(playerReport).includes("98 З 7 С 7 М"));
assert.equal(playerReport.eventResults[0].title, "Кража");
assert.ok(!JSON.stringify(playerReport).includes("secret-note"));
assert.deepEqual(playerReport.eventPlans, []);
await history.close();
delete globalThis.game;
const app = new SkyholdTendayApp({ workflow, holdingId: "village" });
app.rendered = true;
app.requestRender = () => { renders++; };
await app.prepare();
const prepared = app.prepared;
assert.equal(calculations, 1);
await app.prepare();
assert.equal(calculations, 1, "an unchanged preview reuses its fixed random outcomes");
assert.equal(app.prepared, prepared);

current = false;
const beforeRewind = renders;
emit("fblSkyholdCalendariaChanged");
assert.equal(renders, beforeRewind + 1);
assert.equal(app._isStale(data), true);
globalThis.game = { user: { isGM: true } };
const staleView = await app._prepareContext({});
assert.equal(staleView.status.label, "Расчёт устарел");
assert.equal(staleView.canApply, false);
assert.equal(staleView.metrics.treasuryLabel, "Казна по расчёту");
delete globalThis.game;
current = true;
emit("fblSkyholdCalendariaChanged");
assert.equal(renders, beforeRewind + 2, "restoring the calendar refreshes the formerly stale window too");
assert.equal(app._isStale(data), false);

current = false;
await app.prepare();
assert.equal(calculations, 2, "calendar invalidation is checked even when data hashes match");
assert.equal(app.phase, "error", "a cached preview cannot mask the current calendar block");
assert.equal(app.prepared, null);
current = true;
await app.prepare();
assert.equal(app.prepared, prepared, "restoring time can reuse the same legitimate pending outcomes");
assert.equal(calculations, 2);
globalThis.game = { user: { isGM: true } };
assert.equal(app._canChoosePeriod(), true);
assert.equal(history._canChoosePeriod(), false);
const requested = [];
app.workflow = { ...workflow, _prepareTendayOperation: (input) => {
  requested.push(input.qd);
  return workflow._prepareTendayOperation(input);
} };
await app._changePeriod(80);
assert.deepEqual(requested, [80]);
assert.equal(app.phase, "preview");
await app._changePeriod(40);
assert.equal(app.prepared, prepared, "returning to 40 QD reuses the already reviewed outcomes");
globalThis.game.user.isGM = false;
await app._changePeriod(80);
assert.equal(app.qd, 40);
globalThis.game.user.isGM = true;
app.prepared = { ...prepared, calendariaGate: { snapshot: { available: true } } };
assert.equal(app._canChoosePeriod(), false);
app.phase = "result";
app.prepared = prepared;
assert.equal(app._canChoosePeriod(), false);
delete globalThis.game;
await app._onClose({});
assert.equal(hooks.size, 0, "closing removes both data and calendar subscriptions");
const started = Promise.withResolvers(), pending = Promise.withResolvers();
const slow = SkyholdTendayApp.open({ holdingId: "slow", workflow: { ...workflow,
  _prepareTendayOperation() { started.resolve(); return pending.promise; }
} });
await started.promise;
const closing = slow.close();
const beforeClose = renders;
slow.render({ force: true });
pending.resolve({ ok: true, operationId: "discarded" });
await closing;
await new Promise((resolve) => setImmediate(resolve));
assert.equal(renders, beforeClose);
assert.equal(slow.prepared, null);
const reopened = SkyholdTendayApp.open({ holdingId: "slow", workflow });
await new Promise((resolve) => setImmediate(resolve));
assert.notEqual(reopened, slow);
assert.equal(reopened.phase, "preview");
assert.equal(reopened.rendered, true);
await reopened.close();

// Keyboard focus on the period selector survives an async loading -> preview render boundary without stealing focus from other windows.
{
  const priorDoc = globalThis.document;
  const priorGame = globalThis.game;
  try {
    const body = { tagName: "BODY", isConnected: true };
    const doc = { body, documentElement: { tagName: "HTML", isConnected: true }, activeElement: body };
    globalThis.document = doc;
    globalThis.game = { user: { isGM: true } };
    let focusedCount = 0;
    const makeRoot = (phase) => {
      const periodSelect = phase === "preview" ? {
        tagName: "SELECT",
        isConnected: true,
        focus() { focusedCount++; doc.activeElement = this; }
      } : null;
      return {
        isConnected: true,
        contains: (node) => node === periodSelect,
        addEventListener() {},
        querySelector: (selector) => selector.includes("[data-tenday-period]") ? periodSelect : null,
        querySelectorAll: () => []
      };
    };
    const gate = Promise.withResolvers();
    SkyholdTendayApp.preparedCache.clear();
    const focusApp = new SkyholdTendayApp({
      holdingId: "village",
      workflow: {
        ...workflow,
        _prepareTendayOperation: async (input) => {
          if (input.qd === 80) await gate.promise;
          return { ok: true, operationId: `focus-${input.qd}`, dependencyHash: "unchanged-data" };
        }
      }
    });
    focusApp._bindWindowFrameSync = () => {};
    focusApp._getWindowFrameElement = () => null;
    focusApp.render = async (options = {}) => {
      const previousSelect = focusApp.element?.querySelector?.("[data-tenday-period]");
      if (previousSelect) previousSelect.isConnected = false;
      focusApp.rendered = true;
      focusApp.element = makeRoot(focusApp.phase);
      if (focusApp.phase === "loading") doc.activeElement = body;
      await focusApp._onRender({}, options);
      return focusApp;
    };
    const flushFrame = async () => {
      if (focusApp._queuedRenderPromise) await focusApp._queuedRenderPromise;
      else await new Promise((resolve) => setTimeout(resolve, 0));
    };
    await focusApp.prepare();
    await flushFrame();
    const initialSelect = focusApp.element.querySelector("[data-tenday-period]");
    doc.activeElement = initialSelect;
    const switching = focusApp._changePeriod(80);
    await flushFrame();
    assert.equal(focusApp.phase, "loading");
    assert.equal(doc.activeElement, body, "loading phase drops selector from DOM across an animation frame");
    gate.resolve();
    await switching;
    await flushFrame();
    assert.equal(focusApp.phase, "preview");
    assert.equal(focusedCount, 1, "preview render restores keyboard focus to the period selector");
    assert.equal(doc.activeElement, focusApp.element.querySelector("[data-tenday-period]"));

    // If the user focused another window during loading, preview completion must not steal focus.
    const gate2 = Promise.withResolvers();
    focusApp.workflow = {
      ...workflow,
      _prepareTendayOperation: async (input) => {
        if (input.qd === 40) await gate2.promise;
        return { ok: true, operationId: `focus-other-${input.qd}`, dependencyHash: "unchanged-data" };
      }
    };
    SkyholdTendayApp.preparedCache.clear();
    const otherInput = { tagName: "INPUT", isConnected: true };
    const switching2 = focusApp._changePeriod(40);
    await flushFrame();
    doc.activeElement = otherInput;
    gate2.resolve();
    await switching2;
    await flushFrame();
    assert.equal(doc.activeElement, otherInput, "preview render must not steal focus from another window");
    await focusApp.close();
  } finally {
    if (priorDoc === undefined) delete globalThis.document;
    else globalThis.document = priorDoc;
    if (priorGame === undefined) delete globalThis.game;
    else globalThis.game = priorGame;
  }
}

assert.equal(hooks.size, 0);
console.log("Tenday window time: rewind/restore, stale cache, fixed outcomes and hook cleanup passed.");
