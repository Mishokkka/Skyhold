import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AssignmentDomain } from "../apps/domains/assignment-domain.js";
import { FinanceEconomyDomain } from "../apps/domains/finance/economy-domain.js";
import { FinanceInternalDemandDomain } from "../apps/domains/finance/internal-demand-domain.js";
import { hiddenBuildingIds, residentHasHiddenWork } from "../data/access-guard.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { normalizePerson } from "../data/normalizers/resident.js";
import { calculatePlannedWorkerWage } from "../engines/economy/finance-obligations.js";
import { buildPlayerPatch, validatePlayerPatch } from "../data/player-write-guard.js";
import {
  buildingStaffingWorkerIds,
  buildPlannedWorkSlots,
  buildWorkAllocationTargets,
  explicitWorkerIdsForBuilding,
  explicitWorkAllocationsForBuilding,
  normalizePersonWorkAllocations,
  plannedAssignmentQd,
  validateHoldingWorkAllocations,
  validateWorkAllocationPlan,
  WORK_ALLOCATION_SCHEMA_VERSION
} from "../data/work-allocations.js";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function allocation(id, sourceId, functionId, normalQd, overtimeQd = 0) {
  return { id, sourceId, functionId, normalQd, overtimeQd };
}

function holdingFixture() {
  return {
    id: "holding-1",
    visibility: "public",
    gm: { playersCanEditBuildings: true },
    buildings: {
      list: [{
        id: "workshop",
        name: "Workshop",
        constructionStatus: "built",
        lifecycle: "active",
        condition: "intact",
        status: "built",
        labor: { version: 2, capacityQd: 36 },
        workersMax: 2,
        wageDailyCopper: 3,
        functions: { production: true },
        production: {
          version: 2,
          operations: [
            { id: "forge", kind: "craft", label: "Forge", enabled: true, visibility: "public", minQd: 0, overtimeAllowed: true,
              finance: { dailyRateCopper: 3, operatingUpkeepCopper: 0 }, recipe: { outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 2 } },
            { id: "carve", kind: "craft", label: "Carve", enabled: true, visibility: "public", minQd: 0, overtimeAllowed: false,
              finance: { dailyRateCopper: 5, operatingUpkeepCopper: 0 }, recipe: { outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 2 } }
          ]
        }
      }]
    },
    constructionCrews: [],
    constructionCrewIds: [],
    people: {
      list: [
        { id: "idle", name: "Idle", workAssignment: "", workAllocations: [] },
        {
          id: "split",
          name: "Split",
          workAssignment: "",
          workAllocations: [
            allocation("forge-work", "workshop", "craft:forge", 10, 4),
            allocation("carve-work", "workshop", "craft:carve", 8, 0)
          ]
        }
      ]
    },
    storage: { resources: [], items: [], log: [], moneyCopper: 0 },
    special: { list: [] },
    log: []
  };
}

export function checkWorkAllocationCharacterization() {
  const legacyPerson = { id: "retired", maintenancePointsPerTenday: 4 };
  normalizePerson(legacyPerson);
  assert.equal(Object.hasOwn(legacyPerson, "maintenancePointsPerTenday"), false,
    "Normalization removes obsolete resident maintenance points");
  const holdingWithLegacyBuilding = holdingFixture();
  holdingWithLegacyBuilding.buildings.list[0].maintenance = { schemaVersion: 2, requiredPoints: 2 };
  const normalizedBuilding = mergeHoldingDefaults(holdingWithLegacyBuilding).buildings.list[0];
  assert.equal(Object.hasOwn(normalizedBuilding, "maintenance"), false,
    "Normalization removes obsolete building maintenance data");
  const targetsList = buildWorkAllocationTargets(holdingWithLegacyBuilding);
  assert.ok(targetsList.some((row) => row.functionId === "craft:forge"));
  assert.ok(targetsList.every((row) => row.functionId !== "maintenance"));
  assert.deepEqual(buildWorkAllocationTargets({}), [], "An empty holding has no general work target");

  const saved = holdingFixture();
  const shop = saved.buildings.list[0];
  const hiddenShop = {
    ...clone(shop), id: "hidden-shop", name: "Closed workshop", visibility: "gm",
    labor: { version: 2, capacityQd: 54 }, workersMax: 3
  };
  saved.buildings.list.push(hiddenShop);
  const production = { sourceId: shop.id, functionId: "craft:forge" };
  const retired = { sourceId: hiddenShop.id, functionId: "maintenance" };
  const mixedAllocations = [
    allocation("general-work", "maintenance", "maintenance", 6),
    allocation("forge-work", production.sourceId, production.functionId, 4, 4)
  ].map((row) => ({ schemaVersion: WORK_ALLOCATION_SCHEMA_VERSION, ...row }));
  saved.workforcePlan = {
    version: 2,
    locks: [{ ...production, personId: "split" }, { ...retired, personId: "hidden-worker" }],
    productionGoals: [{ ...production, preparedUnits: 4 }]
  };
  const split = { ...saved.people.list[1], role: "План QD", workAllocations: mixedAllocations };
  const hiddenWorker = {
    id: "hidden-worker", role: "План QD", workAssignment: "",
    workAllocations: [{ schemaVersion: WORK_ALLOCATION_SCHEMA_VERSION, ...allocation("hid", hiddenShop.id, "craft:forge", 12, 0) }]
  };
  saved.people.list = [hiddenWorker, split];
  const savedSnapshot = clone(saved);
  const loaded = mergeHoldingDefaults(saved);
  const hiddenForPlayer = hiddenBuildingIds(loaded, false);
  assert.equal(residentHasHiddenWork(loaded, loaded.people.list[0], hiddenForPlayer), true, "The player view must still mask the hidden workplace");
  assert.deepEqual(loaded.people.list[1].workAllocations, mixedAllocations);
  assert.deepEqual(loaded.workforcePlan, savedSnapshot.workforcePlan);
  assert.deepEqual(saved, savedSnapshot, "Loading must preserve the input snapshot");

  const normalizedSplit = normalizePersonWorkAllocations(clone(split));
  assert.deepEqual(normalizedSplit.workAllocations, mixedAllocations, "Normalization must preserve rows for retired targets");
  const retiredTargetCheck = validateWorkAllocationPlan(normalizedSplit.workAllocations, { targets: buildWorkAllocationTargets(loaded) });
  assert.deepEqual(retiredTargetCheck.totals, { normalQd: 10, overtimeQd: 4, totalQd: 14 });
  assert.deepEqual(retiredTargetCheck.issues.map((issue) => [issue.code, issue.targetKey]), [["allocation-unknown", "maintenance::maintenance"]],
    "Validation rejects the retired target without changing the saved normal and overtime QD");

  const emptyPerson = normalizePersonWorkAllocations({ id: "empty" });
  assert.deepEqual(emptyPerson.workAllocations, [], "normalization must add only empty allocation state to residents");

  const manyRows = Array.from({ length: 25 }, (_, index) => allocation(`row-${index}`, "workshop", `fn-${index}`, 0));
  const preserved = normalizePersonWorkAllocations({ workAllocations: manyRows });
  assert.equal(preserved.workAllocations.length, 25, "safe normalization must not erase excess user rows; validation owns the limit");
  const overflowPlan = validateWorkAllocationPlan(preserved.workAllocations);
  assert.equal(overflowPlan.issues.some((issue) => issue.code === "allocation-count"), true);
  assert.equal(overflowPlan.rows.length, 25, "overflow validation must keep all saved rows visible so a GM can inspect and remove the excess row");
  assert.equal(overflowPlan.rows[24].id, "row-24");
  const zeroQdOverflowHolding = {
    people: { list: [{ id: "empty-overflow", name: "Overflow", age: 30, dead: false, injuredDays: 0, workAllocations: preserved.workAllocations }] },
    buildings: { list: [] }
  };
  assert.equal(
    validateHoldingWorkAllocations(zeroQdOverflowHolding).issues.some((issue) => issue.code === "allocation-count" && issue.personId === "empty-overflow"),
    true,
    "holding validation must enforce the row count limit even when all 25 rows have zero QD"
  );
  const repairedRows = overflowPlan.rows.filter((row) => row.id !== "row-24");
  assert.equal(repairedRows.length, 24, "removing only the excess row must preserve all 24 prior rows");
  assert.equal(validateWorkAllocationPlan(repairedRows).ok, true);
  zeroQdOverflowHolding.people.list[0].workAllocations = repairedRows;
  assert.equal(validateHoldingWorkAllocations(zeroQdOverflowHolding).ok, true);

  const targets = new Map([
    ["workshop::craft:forge", { key: "workshop::craft:forge", overtimeAllowed: true }],
    ["workshop::craft:carve", { key: "workshop::craft:carve", overtimeAllowed: false }]
  ]);
  const valid = validateWorkAllocationPlan([
    allocation("forge-work", "workshop", "craft:forge", 10, 4),
    allocation("carve-work", "workshop", "craft:carve", 8)
  ], { targets });
  assert.equal(valid.ok, true, "one resident may split the 18 normal QD between functions and add eligible overtime");
  assert.deepEqual(valid.totals, { normalQd: 18, overtimeQd: 4, totalQd: 22 });

  const overbooked = validateWorkAllocationPlan([
    allocation("forge-work", "workshop", "craft:forge", 11, 5),
    allocation("carve-work", "workshop", "craft:carve", 8)
  ], { targets });
  assert.equal(overbooked.issues.some((issue) => issue.code === "allocation-normal-cap"), true, "normal work above 18 QD must be rejected");
  const invalidOvertime = validateWorkAllocationPlan([
    allocation("carve-work", "workshop", "craft:carve", 18, 1)
  ], { targets });
  assert.equal(invalidOvertime.issues.some((issue) => issue.code === "allocation-overtime"), true, "overtime must be allowed by the selected function");

  const assignments = valid.rows;
  const slots = buildPlannedWorkSlots(assignments, 40);
  assert.equal(slots.size, 22, "every planned QD must occupy exactly one execution slot");
  assert.equal([...slots.values()].filter((row) => row.sourceId === "workshop" && row.functionId === "craft:forge").length, 14);
  assert.equal([...slots.entries()].every(([step, row]) => row.overtime ? step % 4 === 2 : step % 4 < 2), true, "normal and overtime QD must use their own daily slots");

  const holding = holdingFixture();
  const checked = validateHoldingWorkAllocations(holding);
  assert.equal(checked.ok, true, "a valid split allocation passes holding validation");
  assert.equal(explicitWorkAllocationsForBuilding(holding.people.list[1], "workshop").length, 2, "two functions in one building must remain visible in the resident plan");
  assert.deepEqual(explicitWorkerIdsForBuilding(holding, "workshop"), ["split"], "two functions in one building must still describe one planned worker");
  assert.deepEqual(buildingStaffingWorkerIds(holding, "workshop"), ["split"], "one resident must occupy only one staffing place per building");

  const crossBuilding = holdingFixture();
  crossBuilding.buildings.list.push({
    id: "inn",
    name: "Inn",
    constructionStatus: "built",
    lifecycle: "active",
    condition: "intact",
    status: "built",
    labor: { version: 2, capacityQd: 18 },
    workersMax: 1,
    wageDailyCopper: 4,
    functions: { income: true },
    production: {
      version: 2,
      operations: [{
        id: "host", kind: "service", label: "Трактир", enabled: true, visibility: "public",
        fulfillsFunctions: ["income"], minQd: 0, finance: { dailyRateCopper: 4, operatingUpkeepCopper: 0 }
      }]
    }
  });
  crossBuilding.people.list[1].workAllocations = [
    allocation("forge-work", "workshop", "craft:forge", 10, 4),
    allocation("inn-work", "inn", "service:host", 8, 0)
  ];
  const crossBuildingChecked = validateHoldingWorkAllocations(crossBuilding);
  assert.equal(crossBuildingChecked.ok, true, "one resident may be present in the valid staffing of two buildings when their QD are split");
  assert.equal(crossBuildingChecked.plans.get("split").totals.normalQd, 18);
  assert.equal(crossBuildingChecked.targetMap.has("workshop::craft:forge"), true);
  assert.equal(crossBuildingChecked.targetMap.has("inn::service:host"), true);
  assert.deepEqual(buildingStaffingWorkerIds(crossBuilding, "workshop"), ["split"]);
  assert.deepEqual(buildingStaffingWorkerIds(crossBuilding, "inn"), ["split"], "a split resident must occupy capacity in every building receiving positive QD");
  assert.match(crossBuildingChecked.targetMap.get("workshop::craft:forge").label, /3 ММ\/день/, "the allocation picker must disclose the effective function wage");

  const overCapacity = clone(crossBuilding);
  overCapacity.people.list.push({ id: "inn-extra", name: "Inn Extra", workAssignment: "",
    workAllocations: [allocation("inn-extra-work", "inn", "service:host", 12, 0)] });
  const overCapacityChecked = validateHoldingWorkAllocations(overCapacity);
  assert.equal(overCapacityChecked.ok, false, "combined allocations exceeding building capacityQd must fail validation");
  assert.equal(overCapacityChecked.issues.some((issue) => issue.code === "allocation-capacity" && issue.buildingId === "inn"), true, "building capacityQd must be enforced");
  const renamedAtCapacity = clone(overCapacity);
  const crowdedInn = renamedAtCapacity.buildings.list.find(building => building.id === "inn");
  crowdedInn.name = "New Inn Name";
  assert.equal(validateHoldingWorkAllocations(renamedAtCapacity, { previousHolding: overCapacity }).ok, true,
    "renaming a building preserves an existing capacity issue");
  crowdedInn.labor.capacityQd = 8;
  assert.equal(validateHoldingWorkAllocations(renamedAtCapacity, { previousHolding: overCapacity }).ok, false,
    "lowering the capacityQd limit of an already overbooked building worsens the issue");

  const assignmentHolding = clone(crossBuilding);
  assignmentHolding.buildings.list.find((b) => b.id === "inn").labor.capacityQd = 8;
  assignmentHolding.people.list.push({ id: "slot-candidate", name: "Slot Candidate", workAssignment: "", workAllocations: [] });
  const assignmentHarness = {
    ...AssignmentDomain,
    _safeNumber(value, fallback = 0) {
      const number = Number(value);
      return Number.isFinite(number) ? number : fallback;
    }
  };
  assert.equal(assignmentHarness._assignPersonToBuilding(assignmentHolding, "slot-candidate", "inn", { functionId: "service:host", qd: 4 }), false,
    "direct assignment must reject a candidate when building capacityQd is full");

  const current = { meta: { revision: 4 }, holdings: [holding], catalog: { buildings: [] } };
  const proposed = clone(current);
  proposed.holdings[0].people.list[1].workAllocations[0].normalQd = 9;
  proposed.holdings[0].people.list[1].workAllocations[1].normalQd = 9;
  const patch = buildPlayerPatch(current, proposed);
  assert.equal(patch.action, "buildings", "allocation edits must use the building permission category");
  assert.equal(validatePlayerPatch(current, patch).ok, true, "the authority GM guard must accept a valid player allocation patch");
  const tampered = clone(proposed);
  tampered.holdings[0].people.list[1].workAllocations[0].normalQd = 18;
  const badPatch = buildPlayerPatch(proposed, tampered);
  assert.equal(validatePlayerPatch(proposed, badPatch).ok, false, "the authority GM guard must reject an overbooked player plan");

  const forgedFree = clone(proposed);
  forgedFree.holdings[0].people.list[1].workAllocations[0].volunteer = true;
  assert.equal(validatePlayerPatch(proposed, buildPlayerPatch(proposed, forgedFree)).ok, false, "players cannot grant themselves a free contract");
  const grantedFree = clone(proposed);
  Object.assign(grantedFree.holdings[0].people.list[1].workAllocations[0], { volunteer: true, volunteerReason: "Сюжетная договорённость" });
  const movedFree = clone(grantedFree);
  movedFree.holdings[0].people.list[1].workAllocations[0].functionId = "craft:carve";
  assert.equal(validatePlayerPatch(grantedFree, buildPlayerPatch(grantedFree, movedFree)).ok, false, "a GM agreement cannot be transferred to another job");
  const adjustedFree = clone(grantedFree);
  adjustedFree.holdings[0].people.list[1].workAllocations[0].normalQd = 8;
  assert.equal(validatePlayerPatch(grantedFree, buildPlayerPatch(grantedFree, adjustedFree)).ok, true, "the player may adjust hours of the same approved assignment");

  const weighted = calculatePlannedWorkerWage({
    id: "split",
    maximumNormalQd: 18,
    maximumOvertimeQd: 9,
    assignments: [
      { sourceId: "workshop", functionId: "craft:forge", normalQd: 10, overtimeQd: 4, dailyRateCopper: 3 },
      { sourceId: "workshop", functionId: "craft:carve", normalQd: 8, overtimeQd: 0, dailyRateCopper: 5 }
    ]
  });
  assert.equal(weighted.ok, true);
  assert.equal(weighted.dueCopper, 47, "rates must be weighted per function, overtime paid at a full daily rate, then rounded once per resident");

  const financeContext = FinanceEconomyDomain._financeExecutionContext.call({
    _safeNumber: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback,
    _financeFunctionKey: (sourceId, functionId) => `${sourceId}::${functionId}`
  }, { blockers: { workers: {}, buildings: {} }, invalidWorkerIds: [] }, {
    plannedWorkers: [{ id: "split", assignments }],
    periodQd: 40
  });
  assert.equal(plannedAssignmentQd(financeContext.plannedAssignmentsByWorkerId.get("split"), "workshop", "craft:forge"), 14);
  assert.equal(financeContext.plannedWorkSlotsByWorkerId.get("split").size, 22, "finance execution must preserve the one-QD-one-function schedule");

  const splitPerson = { id: "split", name: "Split" };
  const workshop = { id: "workshop", name: "Workshop" };
  const inn = { id: "inn", name: "Inn" };
  const crossFunctionAssignments = [
    { sourceId: "workshop", functionId: "craft:forge", normalQd: 10, overtimeQd: 4 },
    { sourceId: "inn", functionId: "service:host", normalQd: 8, overtimeQd: 0 }
  ];
  const crossFunctionContext = FinanceEconomyDomain._financeExecutionContext.call({
    _safeNumber: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback,
    _financeFunctionKey: (sourceId, functionId) => `${sourceId}::${functionId}`
  }, { blockers: { workers: {}, buildings: {} }, invalidWorkerIds: [] }, {
    plannedWorkers: [{ id: "split", assignments: crossFunctionAssignments }],
    periodQd: 40
  });
  const workerContext = {
    financeContext: crossFunctionContext,
    buildingWorkers: new Map([
      [workshop, { economyAssignedPeople: [splitPerson] }],
      [inn, { economyAssignedPeople: [splitPerson] }]
    ])
  };
  const qdHarness = {
    ...FinanceEconomyDomain,
    _safeNumber: (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback
  };
  const budgets = new Map();
  for (let step = 0; step < 40; step += 1) qdHarness._accrueWorkerBudgets({}, budgets, workerContext, step);
  const forgeBudgetKey = qdHarness._workerBudgetKey("split", "workshop", "craft:forge");
  const incomeBudgetKey = qdHarness._workerBudgetKey("split", "inn", "service:host");
  assert.equal(budgets.get(forgeBudgetKey)?.available, 14);
  assert.equal(budgets.get(incomeBudgetKey)?.available, 8);
  const overspendIncome = qdHarness._spendBuildingWorkerQd({}, inn, budgets, 9, workerContext, "service:host");
  assert.deepEqual(overspendIncome, { ok: false, spent: 0 }, "an incomplete collection must neither spend partial QD nor borrow another workplace's time");
  assert.equal(budgets.get(incomeBudgetKey)?.available, 8, "failed collection preserves the allowed assignment's QD for another attempt");
  assert.equal(budgets.get(forgeBudgetKey)?.available, 14, "failed income work must leave forge QD untouched");
  assert.deepEqual(qdHarness._spendBuildingWorkerQd({}, workshop, budgets, 14, workerContext, "craft:forge"), { ok: true, spent: 14 });

  const incomeWorker = { id: "seller", name: "Seller" };
  const incomeBuilding = {
    id: "inn",
    name: "Inn",
    income: { trade: { enabled: true, throughputUnitsPerWorker: 10, demandBudgetPerWorkerCopper: 10 } }
  };
  const incomeWorkerContext = {
    financeContext: {
      plannedAssignmentsByWorkerId: new Map([[incomeWorker.id, [allocation("income-work", "inn", "income", 9)]]])
    }
  };
  const incomeHarness = {
    ...FinanceInternalDemandDomain,
    _buildingStatus: () => ({ value: "built" }),
    _buildingFunctions: () => ({ income: true }),
    _financeFunctionAllowed: () => true,
    _activeAssignedBuildingPeople: () => [incomeWorker],
    _plannedWorkerFunctionQd: FinanceEconomyDomain._plannedWorkerFunctionQd,
    _personBuildingEfficiency: () => 2
  };
  const incomeChannels = incomeHarness._internalDemandChannels({ buildings: { list: [incomeBuilding] } }, incomeWorkerContext.financeContext, 1, incomeWorkerContext);
  assert.equal(incomeChannels.channels[0].throughputUnits, 10, "9 of 18 income QD must provide half of seller throughput scaled by efficiency");
  assert.equal(incomeChannels.channels[0].sellerEfficiency, 2, "allocation share must scale throughput without diluting seller skill");

  // M3: Incremental budget repair after a days-off cap decrease (e.g., cap 8 QD, existing plan 10 + 8 = 18 QD).
  {
    const repairBase = {
      id: "repair-holding",
      visibility: "public",
      gm: { playersCanEditBuildings: true, labor: { daysOffPerTenday: 5 } }, // 5 days off => 8 normal QD, 4 overtime QD
      buildings: {
        list: [{
          id: "workshop", name: "Мастерская", constructionStatus: "built", lifecycle: "active", condition: "intact",
          labor: { version: 2, capacityQd: 72 }, wageDailyCopper: 3, functions: { production: true },
          production: {
            version: 2,
            operations: [
              { id: "forge", kind: "craft", label: "Forge", enabled: true, visibility: "public", minQd: 0, overtimeAllowed: true,
                finance: { dailyRateCopper: 3, operatingUpkeepCopper: 0 }, recipe: { outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 2 } },
              { id: "carve", kind: "craft", label: "Carve", enabled: true, visibility: "public", minQd: 0, overtimeAllowed: true,
                finance: { dailyRateCopper: 3, operatingUpkeepCopper: 0 }, recipe: { outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 2 } }
            ]
          }
        }]
      },
      people: {
        list: [{
          id: "worker", name: "Работник", age: 30, dead: false, injuredDays: 0,
          workAllocations: [
            allocation("a", "workshop", "craft:forge", 10, 0),
            allocation("b", "workshop", "craft:carve", 8, 0)
          ]
        }]
      }
    };
    const step1 = clone(repairBase);
    step1.people.list[0].workAllocations[0].normalQd = 1; // 18 -> 9 QD (still above 8, strictly reduced)
    assert.equal(
      validateHoldingWorkAllocations(step1, { previousHolding: repairBase, allowBudgetRepair: false }).ok,
      false,
      "without allowBudgetRepair, remaining over-budget plan is still rejected"
    );
    assert.equal(
      validateHoldingWorkAllocations(step1, { previousHolding: repairBase, allowBudgetRepair: true }).ok,
      true,
      "M3: strictly reducing an existing normal-QD over-budget excess must succeed incrementally (18 -> 9 at cap 8)"
    );
    const playerRepairPatch = buildPlayerPatch({ holdings: [repairBase] }, { holdings: [step1] });
    assert.equal(
      validatePlayerPatch({ holdings: [repairBase] }, playerRepairPatch).ok,
      true,
      "M3: player buildings patch must also allow incremental budget repair"
    );

    const step2 = clone(step1);
    step2.people.list[0].workAllocations[1].normalQd = 7; // 9 -> 8 QD (fits cap)
    assert.equal(validateHoldingWorkAllocations(step2, { previousHolding: step1, allowBudgetRepair: true }).ok, true);

    const nonImproving = clone(repairBase);
    nonImproving.people.list[0].workAllocations[0].normalQd = 9;
    nonImproving.people.list[0].workAllocations[1].normalQd = 9; // still 18 QD
    assert.equal(
      validateHoldingWorkAllocations(nonImproving, { previousHolding: repairBase, allowBudgetRepair: true }).ok,
      false,
      "M3: non-improving over-budget edits must still be rejected"
    );

    const worsening = clone(repairBase);
    worsening.people.list[0].workAllocations[0].normalQd = 11; // 18 -> 19 QD
    assert.equal(
      validateHoldingWorkAllocations(worsening, { previousHolding: repairBase, allowBudgetRepair: true }).ok,
      false,
      "M3: worsening over-budget edits must still be rejected"
    );

    const dualCapBase = clone(repairBase);
    dualCapBase.people.list[0].workAllocations = [
      allocation("a", "workshop", "craft:forge", 14, 5) // normal 14/8, overtime 5/4 (5 <= floor(14/2)=7)
    ];
    const normalDownOvertimeUp = clone(dualCapBase);
    normalDownOvertimeUp.people.list[0].workAllocations[0].normalQd = 12; // normal improves 14->12
    normalDownOvertimeUp.people.list[0].workAllocations[0].overtimeQd = 6; // overtime worsens 5->6 while still <= floor(12/2)=6
    assert.equal(
      validateHoldingWorkAllocations(normalDownOvertimeUp, { previousHolding: dualCapBase, allowBudgetRepair: true }).ok,
      false,
      "M3: improving normal cap must never allow worsening overtime cap"
    );

    const normalDownBreaksOvertimeDays = clone(dualCapBase);
    normalDownBreaksOvertimeDays.people.list[0].workAllocations[0].normalQd = 8; // overtime 5 > floor(8/2)=4
    assert.equal(
      validateHoldingWorkAllocations(normalDownBreaksOvertimeDays, { previousHolding: dualCapBase, allowBudgetRepair: true }).issues
        .some((issue) => issue.code === "allocation-overtime-days"),
      true,
      "M3: budget repair must still enforce overtime-days invariant"
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  checkWorkAllocationCharacterization();
  console.log("FBL Skyhold work allocations: normalization, caps, authority, wages, slots and retired work passed.");
}
