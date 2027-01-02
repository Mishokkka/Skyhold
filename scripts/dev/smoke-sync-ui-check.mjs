import assert from "node:assert/strict";
import { SkyholdData } from "../data/store.js";
import { registerSettings } from "../data/settings.js";
import { createRemoteRevisionController } from "../data/remote-revision.js";
import { notifySkyholdChanged } from "../data/notifications.js";
import { rememberAppClass, rerenderLoadedSkyholdApps } from "../apps/lazy-apps.js";
import { tendayProductionReportRows } from "../engines/production/projection.js";

class ApplicationV2 {
  async _prepareContext() { return {}; }
  async _onRender() {}
  async _preClose() {}
  async close() { await this._preClose(); this.closed = true; }
  setPosition(position) {
    Object.assign(this.position, position);
    Object.assign(this.rect, position);
  }
  async render(options) {
    const isFirstRender = !this.rendered;
    if (isFirstRender) {
      this.position = { ...this.constructor.DEFAULT_OPTIONS.position };
      this.rect = { width: 200, height: 822 };
      this.element = { getBoundingClientRect: () => this.rect, addEventListener() {}, querySelector: () => null };
    }
    this.rendered = true;
    await this._onRender({}, { ...options, isFirstRender });
    if (isFirstRender) this.beforePosition = { ...this.position };
    this.setPosition({ ...this.position, left: 20, top: 20 });
    return this;
  }
}
globalThis.foundry = { applications: { api: { ApplicationV2, HandlebarsApplicationMixin: Base => Base } } };
const warnings = [];
globalThis.ui = { notifications: { warn: text => warnings.push(text), error() {} } };
globalThis.game = { user: { isGM: true }, users: [{ id: "gm", active: true, isGM: true }], socket: { emit() {} } };
const { SkyholdContentPackImporter } = await import("../apps/editors/content-pack-importer.js");
const importer = SkyholdContentPackImporter.open({ holdingId: "home" });
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(importer.beforePosition, { width: 820, height: 720 });
assert.equal(importer.rect.width, 820);
assert.equal(importer.rect.height, 720);
Object.assign(importer.rect, { width: 930, height: 650 });
importer._windowFrameSyncHandler();
assert.equal(SkyholdContentPackImporter.open({ holdingId: "home" }), importer);
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(importer.rect, { width: 930, height: 650, left: 20, top: 20 });

const { getUniqueBuildingRegistration, registerUniqueBuilding, unregisterUniqueBuilding, openUniqueBuilding } = await import("../apps/unique-buildings/registry.js");
let thirdPartyRenderArgs = null;
class ThirdPartyBuildingApp {
  constructor(config) { this.config = config; }
  render(options) { thirdPartyRenderArgs = options; return this; }
}
const externalHolding = { id: "ext-home", visibility: "public", buildings: { list: [{ id: "b-ext", specialKind: "medical", visibility: "public" }] } };
const prevView = SkyholdData.view;
const prevMedical = getUniqueBuildingRegistration("medical");
SkyholdData.view = () => ({ holdings: [externalHolding] });
registerUniqueBuilding("medical", ThirdPartyBuildingApp);
try {
  const opened = openUniqueBuilding({ holdingId: "ext-home", buildingId: "b-ext" });
  assert.ok(opened instanceof ThirdPartyBuildingApp);
  assert.deepEqual(thirdPartyRenderArgs, { force: true, focus: true });
} finally {
  if (prevMedical) registerUniqueBuilding("medical", prevMedical);
  else unregisterUniqueBuilding("medical", ThirdPartyBuildingApp);
  SkyholdData.view = prevView;
}

const { SkyholdResidentEditor } = await import("../apps/editors/resident-editor.js");
const { captureResidentEditorDraft, ResidentEventDomain, RESIDENT_EDIT_DENIED } = await import("../apps/domains/events/resident-events.js");
const person = { id: "person" };
const holding = { id: "home", visibility: "public", gm: {}, people: { list: [person] } };
SkyholdData.view = SkyholdData.get = () => ({ holdings: [holding] });
game.user.isGM = false;
const active = { tagName: "INPUT" };
globalThis.document = { activeElement: active };
const profile = { dataset: { holdingId: holding.id, residentId: person.id }, closest: () => profile, querySelectorAll: () => [], querySelector: () => null };
const manager = { _residentWorkOptionsContext: () => ({}), _preparePersonRows: () => [person], _beliefSuggestions: () => [], ...ResidentEventDomain };
const editor = new SkyholdResidentEditor({ holdingId: holding.id, personId: person.id });
editor.element = { contains: () => false, querySelector: selector => selector === ".fbls-person-editor.v2" ? profile : null };
editor._manager = () => manager;
let renders = 0;
editor.requestRender = () => { renders++; };
for (const state of ["clean", "focused", "dirty", "saving"]) {
  holding.gm.playersCanEditResidents = true;
  assert.equal((await editor._prepareContext()).canEdit, true);
  editor.element.contains = () => state !== "clean";
  let finish, save;
  if (state === "dirty") editor._saveStatus.markDirty();
  if (state === "saving") save = editor._queueDraftSave(() => new Promise(resolve => { finish = resolve; }));
  holding.gm.playersCanEditResidents = false;
  const before = renders;
  SkyholdResidentEditor.rerenderOpen();
  assert.equal(renders, before + 1, state);
  assert.equal((await editor._prepareContext()).error, RESIDENT_EDIT_DENIED);
  if (save) {
    assert.equal(editor._saveStatus.context.state, "saving");
    let closeDone = false;
    const closing = editor._preClose().then(() => { closeDone = true; });
    await Promise.resolve();
    assert.equal(closeDone, false);
    finish(false);
    await save;
    await closing;
    assert.equal(closeDone, true);
  } else {
    await editor._preClose();
  }
  assert.equal(editor._saveStatus.context.state, "saved");
}
assert.deepEqual(warnings, []);
holding.gm.playersCanEditResidents = true;
const originalConsoleError = console.error;
const inFlightErrors = [];
console.error = (...args) => inFlightErrors.push(args);
for (const [selector, method] of [
  ["[data-work-assignment-field]", "_onPersonEditorWorkAssignmentChange"],
  ["[data-action='add-work-allocation']", "_onAddWorkAllocation"],
  ["[data-action='remove-work-allocation']", "_onRemoveWorkAllocation"]
]) {
  const form = new SkyholdResidentEditor({ holdingId: holding.id, personId: person.id });
  let handle, attempts = 0;
  const control = { dataset: { allocationId: "row" }, closest: () => profile, addEventListener: (_name, fn) => { handle = fn; } };
  const root = { addEventListener() {}, querySelector: () => null, querySelectorAll: key => key === selector ? [control] : [] };
  const workManager = { ...manager, _canEditBuildings: () => true, _savePersonEditorDraft: async () => {
    attempts++;
    throw Object.assign(new Error(method), { code: "outcome-unknown" });
  } };
  form.element = root;
  form._manager = () => workManager;
  SkyholdResidentEditor.instances.delete(form);
  form._bindEditorEvents(root);
  const event = { currentTarget: control, preventDefault() {} };
  await handle(event);
  assert.equal(form._saveStatus.context.state, "error");
  assert.equal(attempts, 1);
  assert.deepEqual(warnings.splice(0), [method]);
  assert.equal(inFlightErrors.pop()[1].message, method);
  assert.equal(await workManager[method](event), false);
  assert.deepEqual(warnings.splice(0), [method]);
}
let rejectInFlight;
const unknownSave = editor._queueDraftSave(() => new Promise((_, reject) => { rejectInFlight = reject; }));
holding.gm.playersCanEditResidents = false;
SkyholdResidentEditor.rerenderOpen();
assert.equal(editor._saveStatus.context.state, "saving");
rejectInFlight(Object.assign(new Error("OUTCOME_UNKNOWN — проверьте данные"), { code: "outcome-unknown" }));
await unknownSave;
assert.equal(warnings.pop(), "OUTCOME_UNKNOWN — проверьте данные");
assert.equal(editor._saveStatus.context.state, "error");
await editor._preClose();
assert.equal(warnings.length, 1);
assert.match(warnings.pop(), /не подтверждён/u);
assert.match(inFlightErrors.pop()[1].message, /OUTCOME_UNKNOWN/);
holding.gm.playersCanEditResidents = true;
editor._saveStatus.markDirty();
const prevManager = editor._manager;
editor._manager = () => ({
  _savePersonEditorDraft: async () => {
    holding.gm.playersCanEditResidents = false;
    throw new Error("OUTCOME_UNKNOWN");
  }
});
await editor._preClose();
editor._manager = prevManager;
assert.equal(warnings.length, 1);
assert.match(warnings.pop(), /не подтверждён/u);
assert.match(inFlightErrors.pop()[1].message, /OUTCOME_UNKNOWN/);
console.error = originalConsoleError;
captureResidentEditorDraft(profile, person, () => SkyholdResidentEditor.rerenderOpen());
const beforeRace = renders;
await editor._saveDraft();
await editor._saveDraft();
assert.equal(renders, beforeRace + 1);
assert.deepEqual(warnings, [RESIDENT_EDIT_DENIED]);
await editor.close();
assert.equal(editor.closed, true);
holding.gm.playersCanEditResidents = true;
const failed = new SkyholdResidentEditor({ holdingId: holding.id, personId: person.id });
failed.element = editor.element;
failed._manager = () => ({ _savePersonEditorDraft: async () => false });
failed._saveStatus.markDirty();
const originalError = console.error;
const errors = [];
console.error = (...args) => errors.push(args);
await assert.rejects(failed._preClose(), { code: "resident-draft-unsaved" });
failed._manager = () => ({ _savePersonEditorDraft: async () => { throw new Error("OUTCOME_UNKNOWN"); } });
await assert.rejects(failed._preClose(), { code: "resident-draft-unsaved" });
assert.match(errors.pop()[1].message, /OUTCOME_UNKNOWN/);
game.users = [];
await assert.rejects(failed._preClose(), { code: "resident-draft-unsaved" });
errors.pop();

const { SkyholdPoliticsApp } = await import("../apps/politics-app.js");
const politics = new SkyholdPoliticsApp({ holdingId: holding.id });
SkyholdPoliticsApp.instances.set(holding.id, politics);
rememberAppClass({ rerenderOpen() { throw new Error("neighbor"); } });
rememberAppClass(SkyholdPoliticsApp);
const settings = new Map(), timers = new Map(), frames = [];
globalThis.setTimeout = (callback, delay) => { timers.set(callback, delay); return callback; };
globalThis.clearTimeout = callback => timers.delete(callback);
globalThis.requestAnimationFrame = callback => frames.push(callback);
async function tick(delay) {
  const callback = [...timers.keys()].find(fn => timers.get(fn) === delay);
  assert.ok(callback, `missing timer ${delay}`);
  timers.delete(callback);
  await callback();
}
const meta = { revision: 1, storageCommit: { writeComplete: true } };
let holdingsRevision = 1, hooks = 0, payload;
const rendered = [];
politics.render = () => rendered.push(holdingsRevision);
game.settings = { register: (_, key, config) => settings.set(key, config), get: () => meta };
game.socket.emit = (_, message) => { payload = message; };
globalThis.Hooks = { callAll(name) { assert.equal(name, "fblSkyholdDataChanged"); } };
notifySkyholdChanged(3);
assert.equal(payload.type, "dataChanged");
const remote = createRemoteRevisionController(() => ({
  mode: meta.storageCommit.writeComplete && meta.revision === holdingsRevision ? "healthy" : "recovering",
  effectiveRevision: holdingsRevision
}), () => { hooks++; rerenderLoadedSkyholdApps(); });
registerSettings(remote);
remote(payload.revision);
meta.revision = 3;
meta.storageCommit.writeComplete = false;
settings.get("skyholdMeta").onChange();
await tick(60);
await tick(60);
meta.storageCommit.writeComplete = true;
settings.get("skyholdMeta").onChange();
await tick(60);
await tick(60);
assert.equal(hooks, 0);
holdingsRevision = 3;
await tick(120);
settings.get("skyholdHoldings").onChange();
await tick(60);
remote(2);
assert.equal(hooks, 1);
assert.equal(errors.pop()[1].message, "neighbor");
await tick(150);
await frames.shift()();
assert.deepEqual(rendered, [3]);
remote(4);
for (const delay of [60, 120, 250, 500, 1000]) await tick(delay);
assert.equal(timers.size, 0);
assert.equal(hooks, 1);
holdingsRevision = meta.revision = 5;
remote(4);
remote(5);
await frames.shift()();
assert.deepEqual(rendered, [3, 5]);
assert.equal(timers.size, 0);
assert.equal(hooks, 2);
assert.equal(errors.pop()[1].message, "neighbor");
remote();
await frames.shift()();
assert.equal(hooks, 3);
assert.equal(errors.pop()[1].message, "neighbor");
let forwardHooks = 0;
const forwardRemote = createRemoteRevisionController(
  () => ({ mode: "recovered-forward", effectiveRevision: 21 }),
  () => { forwardHooks++; }
);
forwardRemote(21);
assert.equal(forwardHooks, 1);
registerSettings(() => { throw new Error("callback"); });
settings.get("skyholdMeta").onChange();
await tick(60);
assert.equal(errors.pop()[1].message, "callback");
console.error = originalError;

const report = tendayProductionReportRows({ production: { operations: [
  { label: "Забой", workQd: 2, warnings: ["Частичный забой.", "Не хватает скота"] },
  { label: "Уход", workQd: 1, blockedReason: "Уход за стадом остановлен: unavailable." },
  { label: "Пропуск", warnings: ["Нет корма.", "Нет работников"] }
] } });
assert.match(report.partial[0], /Частичный забой; Не хватает скота\.$/);
assert.equal(report.partial.length + report.skipped.length, 4);
for (const row of [...report.partial, ...report.skipped]) {
  assert.doesNotMatch(row, /\.[.;]/);
  assert.match(row, /\.$/);
}
console.log("Smoke regressions: initial frame, revoked resident grant, remote revision, production punctuation passed.");
