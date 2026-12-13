import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { deleteCollectionRow } from "../data/collection-operations.js";
import { clearPersonFromAssignments, transferResidentBetweenHoldings } from "../data/resident-assignments.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { workforceChangeError } from "../data/workforce-plan.js";

const copy = (value) => structuredClone(value);
function fixture() {
  return { id: "source", visibility: "public", gm: { playersCanEditBuildings: true },
    people: { list: ["worker", "other", "hidden"].map((id) => ({ id, name: id, age: 30, ageGroup: "Вз",
      visibility: id === "hidden" ? "gm" : "public", workAssignment: "mill",
      workAllocations: [{ schemaVersion: 1, id: `work-${id}`, sourceId: "mill", functionId: "craft:logs", normalQd: 4, overtimeQd: 0 }] })) },
    buildings: { list: [{ id: "mill", name: "Mill", templateId: "lumbermill", lifecycle: "active", status: "Построено",
      constructionStatus: "built", condition: "intact", workersMax: 1, workersMin: 0, wageDailyCopper: 12,
      labor: { version: 2, capacityQd: null }, functions: { production: true },
      production: { version: 2, operations: [{ id: "logs", kind: "craft", label: "Лес", enabled: true, visibility: "public",
        finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 },
        recipe: { outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 1 } }] } }] },
    workforcePlan: { version: 2,
      productionGoals: [{ sourceId: "mill", functionId: "craft:logs", preparedUnits: 3 }],
      locks: ["worker", "other", "hidden"].map((personId) => ({ personId, sourceId: "mill", functionId: "craft:logs" })) } };
}

function assertRemainingPlan(holding, original) {
  assert.deepEqual(holding.workforcePlan.locks, original.workforcePlan.locks.filter((row) => row.personId !== "worker"),
    "remove only the departed resident's locks, including when another resident is hidden");
  assert.deepEqual(holding.workforcePlan.productionGoals, original.workforcePlan.productionGoals, "preparation goals survive resident removal");
}

export async function checkHybridLaborReferenceCleanup() {
  const previousFoundry = globalThis.foundry;
  try {
    globalThis.foundry = { ...(previousFoundry ?? {}), utils: { ...(previousFoundry?.utils ?? {}),
      getProperty: (object, key) => key.split(".").reduce((value, field) => value?.[field], object),
      setProperty: (object, key, value) => {
        const fields = key.split("."), last = fields.pop();
        fields.reduce((current, field) => current[field], object)[last] = value;
      } } };
    const original = fixture(), data = { holdings: [copy(original)] };
    deleteCollectionRow(data, "holdings.0.people.list", "worker");
    assert.equal(data.holdings[0].people.list.some((person) => person.id === "worker"), false);
    assertRemainingPlan(data.holdings[0], original);
  } finally {
    if (previousFoundry === undefined) delete globalThis.foundry;
    else globalThis.foundry = previousFoundry;
  }

  const original = fixture(), source = copy(original), target = { id: "target", people: { list: [] }, buildings: { list: [] } };
  assert.equal(transferResidentBetweenHoldings(source, target, "worker").ok, true);
  assertRemainingPlan(source, original);
  assert.equal(target.people.list[0].id, "worker");
  assert.equal(target.workforcePlan, undefined, "source locks must not follow a resident to another settlement");
  const jobChange = fixture();
  clearPersonFromAssignments(jobChange, "worker");
  assert.deepEqual(jobChange.people.list.find(({ id }) => id === "worker").workAllocations, []);
  assertRemainingPlan(jobChange, original);

  const damaged = fixture();
  damaged.people.list = damaged.people.list.filter((person) => person.id !== "worker");
  assert.deepEqual(mergeHoldingDefaults(copy(damaged)).workforcePlan.locks, damaged.workforcePlan.locks,
    "ordinary normalization must preserve existing references");

  const hidden = fixture(), hiddenRemoval = copy(hidden);
  hiddenRemoval.workforcePlan.locks = hiddenRemoval.workforcePlan.locks.filter((row) => row.personId !== "hidden");
  assert.match(workforceChangeError(hidden, hiddenRemoval, { isGM: false }), /скрыт/,
    "explicit GM migration repair must not authorize players to remove hidden residents' locks");
  const orphanRemoval = copy(damaged); orphanRemoval.workforcePlan.locks = [];
  assert.match(workforceChangeError(damaged, orphanRemoval, { isGM: false }), /скрыт/,
    "players cannot use the ordinary planner as an orphan-reference repair bypass");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkHybridLaborReferenceCleanup();
  console.log("Hybrid labor references: resident deletion/transfer, explicit orphan cleanup, retained goals/other locks and player guards passed.");
}
