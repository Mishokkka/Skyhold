import assert from "node:assert/strict";
import { SkyholdData } from "../data/store.js";

globalThis.foundry = { applications: { api: {
  ApplicationV2: class {
    async _prepareContext() { return {}; }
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
const { tendayWorkAttention, tendayProductionReportRows } = await import("../engines/production/projection.js");
assert.equal(tendayStepLabel({ clock: { beforePeriod: 1 }, qd: 40 }), "Десятник №2");
assert.equal(tendayStepLabel({ clock: { beforePeriod: 3 }, qd: 120 }, 2), "Десятник №5 · шаг 2 из 3");
const clinic = { buildingName: "Лазарет", label: "Лекарь", plannedQd: 18, workQd: 0, warnings: ["composition-missing"] };
const shortage = { ...clinic, sourceId: "clinic", functionId: "doctor", warnings: ["consumables"] };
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
globalThis.game.user.isGM = false;
const playerReport = await history._prepareContext({});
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
assert.equal(hooks.size, 0);
console.log("Tenday window time: rewind/restore, stale cache, fixed outcomes and hook cleanup passed.");
