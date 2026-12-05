import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Linter } from "eslint";
import { fieldValue } from "../core/helpers.js";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";
import { normalizeSkyholdData } from "../data/normalizers.js";
import { prepareSkyholdCommit } from "../data/commit-preparation.js";
import { createSkyholdSplitStorage } from "../data/split-storage.js";
import { SETTING_CATALOG, SETTING_HOLDINGS } from "../data/constants.js";
import { SaveStatus } from "../apps/common/save-status.js";
import { PendingFieldSavesMixin } from "../apps/common/pending-field-saves.js";
import { buildingPickerValues } from "../apps/domains/building-editor-pickers.js";
import { assertProductionIdentityUnchanged } from "../engines/economy/production-timing.js";
import { validateHoldingWorkAllocations } from "../data/work-allocations.js";
import { workforceIssueMessage } from "../data/workforce-plan.js";
import { uncollectibleProductionLine } from "../data/labor-model.js";

export async function checkBuildingEditorPersistence() {
// Run real editor methods without booting Foundry, then reload real split storage.
const source = readFileSync(new URL("../apps/editors/building-editor.js", import.meta.url), "utf8");
const names = new Set(["_resolveBuildingScopedPath", "_onFieldChange", "_onLaborFieldChange", "_onBuildingStringListChange", "_updateMutableBuilding", "_saveTransaction"]);
const methods = [];
new Linter().verify(source, [{ plugins: { fixture: { rules: { extract: { create: () => ({
  MethodDefinition(node) {
    if (names.has(node.key.name)) methods.push(source.slice(node.range[0], node.range[1]));
  }
}) } } } }, rules: { "fixture/extract": "error" } }]);
assert.equal(methods.length, names.size);

const values = new Map();
const writes = [];
const settings = {
  get: (_module, key) => structuredClone(values.get(key)),
  set: async (_module, key, value) => {
    writes.push(key);
    values.set(key, structuredClone(value));
    return structuredClone(value);
  }
};
const storage = createSkyholdSplitStorage({ settings });
const initial = normalizeSkyholdData(structuredClone(DEFAULT_SKYHOLD_DATA));
initial.holdings[0].buildings.list = [{ ...structuredClone(initial.catalog.buildings[0]), id: "instance" }];
await storage.persistData(initial);
const skipped = Symbol("skip");
const dataApi = {
  skipTransaction: (value) => ({ [skipped]: true, value }),
  async transaction(updater, options) {
    const draft = storage.getData();
    const result = await updater(draft);
    if (result?.[skipped]) return result.value;
    const prepared = prepareSkyholdCommit(draft, options);
    await storage.persistData(prepared.data, { normalized: true, scope: prepared.scope });
    return result;
  }
};
const foundry = { utils: {
  setProperty(object, path, value) {
    const parts = path.split(".");
    const last = parts.pop();
    for (const key of parts) object = object[key] ??= {};
    object[last] = value;
  },
  getProperty: (object, path) => path.split(".").reduce((row, key) => row?.[key], object)
} };
const warnings = [];
const editorGame = { user: { isGM: true } };
const EditorMethods = new Function("SkyholdData", "foundry", "fieldValue", "buildingPickerValues", "requestSkyholdAppRender", "ui", "assertProductionIdentityUnchanged", "validateHoldingWorkAllocations", "workforceIssueMessage", "uncollectibleProductionLine", "game",
  `return class { ${methods.join("\n")} }`)(dataApi, foundry, fieldValue,
  buildingPickerValues, () => {},
  { notifications: { error(message) { assert.fail(message); }, warn(message) { warnings.push(message); } } }, assertProductionIdentityUnchanged,
  validateHoldingWorkAllocations, workforceIssueMessage, uncollectibleProductionLine, editorGame);
const Editor = PendingFieldSavesMixin(EditorMethods);
const reload = () => createSkyholdSplitStorage({ settings }).getData();
for (const template of [true, false]) {
  const editor = new Editor();
  editor._saveStatus = new SaveStatus();
  editor.templateId = template ? initial.catalog.buildings[0].id : null;
  editor._canEditBuilding = () => true;
  editor.requestRender = () => {};
  editor._getMutableBuilding = (data) => ({
    holding: template ? null : data.holdings[0], holdingIndex: template ? -1 : 0, buildingIndex: 0,
    building: template ? data.catalog.buildings[0] : data.holdings[0].buildings.list[0]
  });
  const base = template ? "catalog.buildings.0" : "holdings.0.buildings.list.0";
  const read = () => template ? reload().catalog.buildings[0] : reload().holdings[0].buildings.list[0];
  writes.length = 0;
  await editor._onFieldChange({ preventDefault() {}, currentTarget: { dataset: { field: `${base}.name` }, value: "Edited name" } });
  assert.equal(read().name, "Edited name", "text edit must survive reopening storage");
  await editor._onFieldChange({ preventDefault() {}, currentTarget: { dataset: { field: `${base}.service.leisure.capacity`, type: "number" }, value: "37" } });
  assert.equal(read().service.leisure.capacity, 37, "nested numeric edit must survive normalization and reload");
  await editor._updateMutableBuilding(({ building }) => {
    building.activation = { minWorkers: 2, minOperationalQd: 7, requiresMeaningfulResult: true };
    building.repeatSettlementEffects = true;
    building.labor.capacityQd = 17;
  });
  assert.deepEqual(read().activation, { minWorkers: 2, minOperationalQd: 7, requiresMeaningfulResult: true });
  assert.equal(read().repeatSettlementEffects, true);
  assert.deepEqual(read().labor, { version: 2, capacityQd: 17 });
  await editor._onBuildingStringListChange({ preventDefault() {}, currentTarget: { dataset: { buildingStringListField: `${base}.service.coveredBuildingIds` }, value: "a, b, a" } });
  assert.deepEqual(read().service.coveredBuildingIds, ["a", "b"]);
  await editor._updateMutableBuilding(({ building }) => { building.materialCosts.push({ resourceId: "wood", qty: 13 }); });
  assert.ok(read().materialCosts.some((row) => row.resourceId === "wood" && row.qty === 13), "structural edits must persist too");
  await editor._updateMutableBuilding(({ building }) => {
    building.production.operations.push({ id: "wait-test", kind: "craft", runLimit: 1,
      recipe: { outputs: [{ resourceId: "stone", qty: 2 }], workQdTotal: 4, agingQd: 10 } });
  });
  const craft = (building) => building.production.operations.find((operation) => operation.id === "wait-test");
  assert.equal(craft(read()).recipe.agingQd, 10);
  assert.equal(craft(read()).runLimit, 1);
  if (!template) {
    await editor._updateMutableBuilding(({ building }) => {
      craft(building).activeBatches.push({ batchId: "funded", startedAtQd: 0, finishedAtQd: 4, workQdDone: 4,
        recipeSnapshot: { outputs: [{ resourceId: "stone", qty: 2 }], workQdTotal: 4, agingQd: 10 },
        inputReceipt: { refundableInputs: [], fuelConsumedOnStart: [] } });
    });
    const [before] = craft(read()).activeBatches;
    assert.equal(before.workQdDone, 4, "Completed labor must survive split storage reload");
    assert.equal(before.recipeSnapshot.agingQd, 10, "The paid batch retains its original waiting time");
    await editor._updateMutableBuilding(({ building }) => {
      Object.assign(craft(building).recipe, { agingQd: 120, outputs: [{ resourceId: "iron", qty: 2 }] });
    });
    const after = craft(read());
    assert.equal(after.recipe.agingQd, 120);
    assert.equal(after.recipe.outputs[0].resourceId, "iron");
    assert.deepEqual(after.activeBatches, [before], "Next recipe edits must preserve paid batch identity, receipt and timing");
  }
  await editor._updateMutableBuilding(({ building }) => {
    building.production.operations.push({ id: "picker-service", kind: "service", revenueMode: "internal-demand",
      demandProfile: { allowedTags: ["custom-tag"] } });
  });
  const pickerEvent = (relativePath, selected) => ({ preventDefault() {}, currentTarget: {
    dataset: {}, value: selected.at(-1), checked: true, closest: () => ({
      dataset: { buildingListPicker: `${base}.${relativePath}` }, querySelectorAll: () => selected.map(value => ({ value })),
      querySelector: selector => selector === "[data-building-list-search]" ? { value: "ру" } : { scrollTop: 24 }
    })
  } });
  await editor._onBuildingStringListChange(pickerEvent("service.coveredBuildingIds", ["external", "runa"]));
  assert.deepEqual(read().service.coveredBuildingIds, ["external", "runa"], "picker selections, including saved unknown IDs, must survive storage reload");
  const serviceIndex = read().production.operations.findIndex((operation) => operation.id === "picker-service");
  await editor._onBuildingStringListChange(pickerEvent(`production.operations.${serviceIndex}.demandProfile.allowedTags`, ["food.raw", "custom-tag"]));
  assert.deepEqual(read().production.operations[serviceIndex].demandProfile.allowedTags, ["food.raw", "custom-tag"], "catalog and custom category selections must survive normalization and reload");
  assert.ok(writes.includes(template ? SETTING_CATALOG : SETTING_HOLDINGS));
  assert.ok(!writes.includes(template ? SETTING_HOLDINGS : SETTING_CATALOG), "editing must not write the other partition");
  editor._canEditBuilding = () => false;
  writes.length = 0;
  await editor._onFieldChange({ preventDefault() {}, currentTarget: { dataset: { field: `${base}.name` }, value: "Forbidden" } });
  await editor._onBuildingStringListChange(pickerEvent("service.coveredBuildingIds", ["forbidden"]));
  assert.equal(writes.length, 0, "read-only editors must not write");
  assert.equal(read().name, "Edited name");
  assert.deepEqual(read().service.coveredBuildingIds, ["external", "runa"], "read-only picker attempts cannot mutate service coverage");
}

// A stale allocation in one building must not lock all editors in the settlement.
const damaged = reload();
damaged.holdings[0].buildings.list.push({
  id: "broken-employer", name: "Broken employer", constructionStatus: "built", workersMin: 0, workersMax: 1,
  labor: { version: 2, capacityQd: 18 }, wageDailyCopper: 12,
  functions: { housing: false }
});
damaged.holdings[0].people.list.push({ id: "stale-worker", name: "Stale worker", age: 30,
  workAllocations: [{ id: "stale-work", sourceId: "broken-employer", functionId: "housing", normalQd: 4 }] });
await storage.persistData(damaged);
const editor = new Editor();
editor._saveStatus = new SaveStatus();
editor._canEditBuilding = () => true;
let buildingIndex = 0;
editor._getMutableBuilding = data => ({ holding: data.holdings[0], holdingIndex: 0, buildingIndex,
  building: data.holdings[0].buildings.list[buildingIndex] });
await editor._updateMutableBuilding(({ building }) => { building.name = "Unrelated edit"; });
assert.equal(reload().holdings[0].buildings.list[0].name, "Unrelated edit");
buildingIndex = damaged.holdings[0].buildings.list.length - 1;
await editor._updateMutableBuilding(({ building }) => { building.name = "Renamed employer"; });
assert.equal(reload().holdings[0].buildings.list[buildingIndex].name, "Renamed employer",
  "Renaming the affected building must not turn an unchanged issue into a new one");
let writeCount = writes.length;
await assert.rejects(editor._updateMutableBuilding(({ building }) => { building.labor.capacityQd = 3; }), /4\/3 QD/);
assert.equal(writes.length, writeCount, "An old broken reference cannot authorize a new capacity violation");
await editor._updateMutableBuilding(({ building }) => {
  building.functions.housing = true;
});
assert.equal(validateHoldingWorkAllocations(reload().holdings[0]).ok, true);
writeCount = writes.length;
await assert.rejects(editor._updateMutableBuilding(({ building }) => { building.functions.housing = false; }), /недоступна/);
assert.equal(writes.length, writeCount, "Removing a restored assigned target is a new error and cannot persist");

editor.requestRender = () => {};
const capacityEvent = { preventDefault() {}, currentTarget: { dataset: { buildingLaborField: "capacityQd" }, value: "0" } };
const beforeCapacityEdit = reload();
writeCount = writes.length;
await editor._onLaborFieldChange(capacityEvent);
assert.match(warnings.at(-1), /QD|недоступна/);
assert.equal(writes.length, writeCount, "A zero cap cannot strand assigned work");
assert.deepEqual(reload(), beforeCapacityEdit, "Rejected capacity changes preserve the building and allocations");
await editor._updateMutableBuilding(({ holding }) => {
  holding.people.list.find((person) => person.id === "stale-worker").workAllocations = [];
});
await editor._onLaborFieldChange(capacityEvent);
assert.deepEqual(reload().holdings[0].buildings.list[buildingIndex].labor, { version: 2, capacityQd: 0 });
assert.deepEqual(reload().holdings[0].people.list.find((person) => person.id === "stale-worker").workAllocations, []);
editorGame.user.isGM = false;
writeCount = writes.length;
capacityEvent.currentTarget.value = "18";
await editor._onLaborFieldChange(capacityEvent);
assert.equal(writes.length, writeCount, "A player cannot change the building labor capacity");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkBuildingEditorPersistence();
  console.log("Building editor persistence: template and instance edits survive split-storage reload; read-only edits blocked.");
}
