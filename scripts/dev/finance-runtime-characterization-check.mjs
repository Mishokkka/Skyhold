import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FinanceDomain } from "../apps/domains/finance-domain.js";
import { ResidentDomain } from "../apps/domains/resident-domain.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { createDefaultFinanceObligationsState } from "../data/finance/obligations.js";
import { BASE_HOLDING } from "../data/schema/base-holding.js";
import { clone } from "../data/utils.js";
import {
  accrueFinanceUpkeepPeriods,
  financePeriodIdentity,
  plannedWorkerQd,
  prepareFinancePeriod
} from "../engines/economy/finance-period.js";
import {
  buildTendayOperationPayload,
  hydrateTendayOperation
} from "../engines/tenday/operation-payload.js";
import { planProductionLabor } from "../engines/production/labor.js";
import {
  buildingBaseUpkeepMonthlyCopper,
  creditPersonnelOfficeV74,
  buildProductionFinanceInputs, financeProductionPeriod
} from "../engines/production/finance.js";
import { normalizeBuildingProduction } from "../engines/production/operations.js";
import { stepServiceOperation } from "../engines/production/service.js";
import { runTendayCycleV74 } from "../engines/production/tenday-v74.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function financeInputs(holding) {
  const identity = financePeriodIdentity(holding, 40);
  return buildProductionFinanceInputs(holding, planProductionLabor(holding, identity), identity);
}

function builtMill({
  wageDailyCopper = 3,
  baseUpkeepMonthlyCopper = 0,
  operatingUpkeepCopper = 0,
  enabled = true,
  overtimeAllowed = false,
  inputs = []
} = {}) {
  return {
    id: "mill",
    name: "Mill",
    constructionStatus: "built",
    lifecycle: "active",
    condition: "intact",
    status: "Построено",
    labor: { version: 2, capacityQd: 36 },
    functions: { production: true, income: false },
    wageDailyCopper,
    baseUpkeepMonthlyCopper,
    production: {
      version: 2,
      operations: [{
        id: "grind",
        kind: "craft",
        label: "Помол",
        enabled,
        visibility: "public",
        minQd: 0,
        overtimeAllowed,
        finance: { dailyRateCopper: wageDailyCopper, operatingUpkeepCopper },
        recipe: { inputs, fuel: [], outputs: [{ resourceId: "flour", qty: 1 }], workQdTotal: 1, agingQd: 0, shelfLifeQd: null }
      }]
    }
  };
}

function runtimeHolding({
  moneyCopper = 0,
  wageDailyCopper = 3,
  baseUpkeepMonthlyCopper = 0,
  operatingUpkeepCopper = 0,
  volunteerLabor = false,
  enabled = true,
  inputs = []
} = {}) {
  const holding = clone(BASE_HOLDING);
  holding.id = "finance-runtime";
  holding.name = "Finance runtime";
  holding.gm.calendaria.lastQd = 0;
  holding.storage.moneyCopper = moneyCopper;
  holding.storage.resources = [];
  holding.storage.items = [];
  holding.people.list = [{
    id: "worker",
    name: "Worker",
    age: 30,
    workAssignment: "",
    workAllocations: [{ id: "mill-grind", sourceId: "mill", functionId: "craft:grind", normalQd: 18, overtimeQd: 0 }],
    wageDailyOverrideCopper: null,
    volunteerLabor,
    volunteerReason: volunteerLabor ? "characterization fixture" : ""
  }];
  holding.buildings.list = [builtMill({
    wageDailyCopper,
    baseUpkeepMonthlyCopper,
    operatingUpkeepCopper,
    enabled,
    inputs
  })];
  holding.finance = createDefaultFinanceObligationsState();
  return holding;
}

function runtimeHarness() {
  const harness = {
    ...FinanceDomain,
    _safeNumber(value, fallback = 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    },
    _periodLabel: () => "десятник",
    _formatNumber: String,
    _formatCopperCurrency: (value) => `${value} ММ`,
    _isResidentInjured: ResidentDomain._isResidentInjured,
    _isChildResident: ResidentDomain._isChildResident,
    _childWorkThreshold: ResidentDomain._childWorkThreshold,
    _canResidentWork: ResidentDomain._canResidentWork
  };
  return { harness };
}

function oldWageDebt() {
  return {
    id: "old-wage",
    kind: "wage",
    recipientKind: "resident",
    recipientId: "worker",
    sourceId: "worker",
    functionId: "",
    periodKey: "tenday:0",
    periodIndex: 0,
    dueCopper: 1,
    paidCopper: 0,
    waivedCopper: 0,
    outstandingCopper: 1,
    status: "unpaid",
    meta: { recipientName: "Worker", sourceName: "Mill" }
  };
}

function carrySeries(monthlyCopper) {
  let finance = createDefaultFinanceObligationsState();
  const due = [];
  for (let periodIndex = 1; periodIndex <= 3; periodIndex += 1) {
    const result = accrueFinanceUpkeepPeriods({
      finance,
      buildings: [{ id: "shell", built: true, baseUpkeepMonthlyCopper: monthlyCopper, functions: [] }],
      periodKey: `tenday:${periodIndex}`,
      periodIndex,
      operationId: `carry:${periodIndex}`
    });
    finance = result.finance;
    due.push(result.buildings[0].baseUpkeepCopper);
  }
  return { due, finance };
}

function flourTotal(holding) {
  return (holding.storage?.resources ?? [])
    .filter((row) => row.resourceId === "flour")
    .reduce((sum, row) => sum + Number(row.qty || 0), 0);
}

export async function checkFinanceRuntimeCharacterization() {
  const treasury = FinanceDomain._moneyContext.call({ _moneyCopper: () => 112 }, {});
  assert.equal(treasury.text, "1 З 1 С 2 М");
  assert.equal(treasury.totalCopper, 112);
  {
    const holding = runtimeHolding({ moneyCopper: 1000, wageDailyCopper: 18 });
    const serviceBuilding = {
      id: "hall",
      name: "Hall",
      constructionStatus: "built",
      lifecycle: "active",
      condition: "intact",
      labor: { version: 2, capacityQd: 36 },
      functions: { culture: true },
      production: {
        version: 2,
        operations: [{
          id: "culture",
          kind: "service",
          label: "Услуга",
          enabled: true,
          visibility: "public",
          fulfillsFunctions: ["culture"],
          minQd: 20,
          revenueMode: "none",
          consumables: [],
          finance: { dailyRateCopper: 18, operatingUpkeepCopper: 0 }
        }]
      }
    };
    holding.buildings.list = [serviceBuilding];
    holding.people.list = [
      { id: "service-worker", name: "Worker", age: 30, workAllocations: [{ id: "w1", sourceId: "hall", functionId: "service:culture", normalQd: 18, overtimeQd: 0 }] }
    ];
    const understaffed = await runTendayCycleV74({ holdings: [holding], catalog: { resources: [] } }, holding, { operationId: "service-min-1" });
    assert.equal(understaffed.ok, true);
    assert.equal(serviceBuilding.serviceState, undefined, "work below minQd does not activate the service");

    holding.people.list.push({ id: "helper", name: "Helper", age: 30, workAllocations: [{ id: "w2", sourceId: "hall", functionId: "service:culture", normalQd: 2, overtimeQd: 0 }] });
    const staffed = await runTendayCycleV74({ holdings: [holding], catalog: { resources: [] } }, holding, { operationId: "service-min-2" });
    assert.equal(staffed.ok, true);
    assert.equal(serviceBuilding.serviceState.workedQdByFunction["service:culture"], 20);
    assert.equal(serviceBuilding.serviceState.meaningfulResultByFunction["service:culture"], true, "Paid work records service activity");
  }

  {
    for (const moneyCopper of [1000, 0]) {
      const holding = runtimeHolding({ moneyCopper, wageDailyCopper: 3 });
      const result = await runTendayCycleV74({ holdings: [holding], catalog: { resources: [] } }, holding, {
        operationId: `production-finance-${moneyCopper}`
      });
      assert.equal(result.ok, true);
      if (moneyCopper > 0) {
        assert.equal(holding.storage.moneyCopper, 973, "18 production QD at 3/day cost 27 copper");
        assert.equal(flourTotal(holding), 18, "Paid production work produces output");
      } else {
        assert.equal(flourTotal(holding), 0, "Unpaid assignments do not produce output");
      }
    }
  }

  assert.deepEqual(plannedWorkerQd(40), { normalQd: 18, overtimeQd: 0, totalQd: 18 });
  assert.deepEqual(plannedWorkerQd(40, { overtime: true }), { normalQd: 18, overtimeQd: 9, totalQd: 27 });
  assert.deepEqual(plannedWorkerQd(40, { overtime: true, normalQdPerDay: 1, overtimeQdPerDay: 0 }), { normalQd: 9, overtimeQd: 0, totalQd: 9 });

  {
    const holding = runtimeHolding({ moneyCopper: 100, wageDailyCopper: 3 });
    holding.buildings.list[0].production.operations[0].overtimeAllowed = true;
    Object.assign(holding.people.list[0], {
      age: 12, race: "Человек", injuredDays: 0,
      workAllocations: [{ id: "child-mill", sourceId: "mill", functionId: "craft:grind", normalQd: 9, overtimeQd: 0 }]
    });
    const inputs = financeInputs(holding);
    assert.equal(inputs.workers.length, 1, "an older working child must enter the immutable finance plan");
    assert.deepEqual({
      normalQd: inputs.workers[0].assignments[0].normalQd,
      overtimeQd: inputs.workers[0].assignments[0].overtimeQd
    }, { normalQd: 9, overtimeQd: 0 }, "child labor must stay at one QD per working day and never acquire building overtime");

    holding.people.list[0].workAllocations[0].overtimeQd = 4;
    assert.equal(financeInputs(holding).workers.length, 0,
      "an over-budget child plan with overtime must pause until corrected");
    holding.people.list[0].workAllocations[0].overtimeQd = 0;

    holding.people.list[0].age = 11;
    const underageInputs = financeInputs(holding);
    assert.equal(underageInputs.workers.length, 0, "an underage child with a stale assignment must stay outside the finance plan");
  }

  {
    const holding = runtimeHolding({ moneyCopper: 1_000, wageDailyCopper: 12 });
    const quarry = builtMill({ wageDailyCopper: 18 });
    quarry.id = "quarry";
    quarry.name = "Quarry";
    quarry.production.operations[0].id = "cut";
    quarry.production.operations[0].recipe.outputs[0].resourceId = "stone";
    quarry.production.operations[0].finance.dailyRateCopper = 18;
    Object.assign(holding.people.list[0], {
      attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 },
      workAssignment: "",
      workAllocations: [
        { id: "mill-half", sourceId: "mill", functionId: "craft:grind", normalQd: 9, overtimeQd: 0 },
        { id: "quarry-half", sourceId: "quarry", functionId: "craft:cut", normalQd: 9, overtimeQd: 0 }
      ],
      volunteerLabor: false,
      volunteerReason: ""
    });
    holding.buildings.list.push(quarry);
    const inputs = financeInputs(holding);
    assert.equal(inputs.workers.length, 1);
    assert.deepEqual(inputs.workers[0].assignments.map((assignment) => ({
      sourceId: assignment.sourceId,
      normalQd: assignment.normalQd,
      dailyRateCopper: assignment.dailyRateCopper
    })), [
      { sourceId: "mill", normalQd: 9, dailyRateCopper: 12 },
      { sourceId: "quarry", normalQd: 9, dailyRateCopper: 18 }
    ], "each split assignment must inherit its own operation daily rate");
  }

  const oneCopperMonthly = carrySeries(1);
  assert.deepEqual(oneCopperMonthly.due, [0, 0, 1], "one-copper monthly upkeep must survive three tenday carry steps");
  assert.equal(oneCopperMonthly.finance.buildingStates.shell.upkeepAccrual.base.remainderThirds, 0);
  assert.deepEqual(carrySeries(2).due, [0, 1, 1], "two-copper monthly upkeep must preserve its exact thirds without disappearing");

  assert.throws(() => prepareFinancePeriod({
    finance: {
      ...createDefaultFinanceObligationsState(),
      obligations: [{
        ...oldWageDebt(),
        id: "finance-obligation:wage:resident:worker:worker:none:tenday%3A1",
        periodKey: "tenday:1",
        periodIndex: 1,
        dueCopper: 1,
        outstandingCopper: 1
      }]
    },
    treasuryCopper: 100,
    workers: [{ id: "worker", assignments: [{ normalQd: 20, dailyRateCopper: 3 }] }],
    periodKey: "tenday:1",
    periodIndex: 1,
    operationId: "changed-terms"
  }), (error) => error?.code === "finance-obligation-conflict", "changing immutable obligation terms inside one period must stop before allocation");

  {
    const { harness } = runtimeHarness();
    const holding = runtimeHolding({ moneyCopper: 0, wageDailyCopper: 3 });
    const { report } = await harness._runTendayCycleV74({ holdings: [holding], catalog: { resources: [] } }, holding, {
      operationId: "poor-tenday",
      preparedAt: "2026-08-11T10:00:00.000Z"
    });
    assert.equal(holding.storage.moneyCopper, 0, "the treasury must never become negative");
    assert.equal(flourTotal(holding), 0, "an unpaid current worker must not create output");
    assert.equal(report.finance.currentOutstandingCopper, 27);
    assert.equal(holding.finance.obligations.find((row) => row.kind === "wage")?.dueCopper, 27, "eighteen planned normal QD at 3 copper/day must cost 27 copper");
  }

  {
    const { harness } = runtimeHarness();
    const holding = runtimeHolding({
      moneyCopper: 27,
      wageDailyCopper: 3,
      inputs: [{ resourceId: "grain", qty: 1 }]
    });
    const { report } = await harness._runTendayCycleV74({ holdings: [holding], catalog: { resources: [] } }, holding, {
      operationId: "idle-tenday",
      preparedAt: "2026-08-11T10:01:00.000Z"
    });
    assert.equal(flourTotal(holding), 0, "the fixture remains idle when craft inputs are absent");
    assert.equal(report.finance.paidCopper, 27, "an immutable planned shift is payable even if no output is ultimately released");
    assert.equal(holding.storage.moneyCopper, 0);
  }

  {
    const { harness } = runtimeHarness();
    const holding = runtimeHolding({ moneyCopper: 1, wageDailyCopper: 3 });
    holding.finance.obligations.push(oldWageDebt());
    await harness._runTendayCycleV74({ holdings: [holding], catalog: { resources: [] } }, holding, {
      operationId: "old-debt-tenday",
      preparedAt: "2026-08-11T10:02:00.000Z"
    });
    assert.equal(holding.finance.obligations.find((row) => row.id === "old-wage")?.outstandingCopper, 0, "old debt may be paid by the current allocation");
    assert.equal(holding.finance.obligations.some((row) => row.kind === "wage" && row.periodKey === "tenday:1"), false, "an old blocker must exclude the worker from the current immutable plan");
    assert.equal(flourTotal(holding), 0, "paying an old blocker during allocation must not retroactively add work to the current plan");
  }

  {
    const { harness } = runtimeHarness();
    const holding = runtimeHolding({
      moneyCopper: 0,
      volunteerLabor: true,
      operatingUpkeepCopper: 1
    });
    const { report } = await harness._runTendayCycleV74({ holdings: [holding], catalog: { resources: [] } }, holding, {
      operationId: "operating-unpaid",
      preparedAt: "2026-08-11T10:03:00.000Z"
    });
    assert.equal(report.finance.currentOutstandingCopper, 1);
    assert.equal(flourTotal(holding), 0, "unpaid current operating upkeep must block only that operation's result");
    assert.equal(holding.finance.obligations.some((row) => row.kind === "wage"), false, "explicit volunteer labor must not create a hidden wage debt");
  }

  {
    const { harness } = runtimeHarness();
    const holding = runtimeHolding({ moneyCopper: 100, volunteerLabor: true, baseUpkeepMonthlyCopper: 12, operatingUpkeepCopper: 3 });
    holding.finance.buildingStates.mill = {
      mothballed: true,
      changedAt: "2026-08-01T00:00:00.000Z",
      changedOperationId: "mothball-mill",
      reason: "seasonal closure",
      history: []
    };
    const { report } = await harness._runTendayCycleV74({ holdings: [holding], catalog: { resources: [] } }, holding, {
      operationId: "mothballed-tenday",
      preparedAt: "2026-08-11T10:04:00.000Z"
    });
    assert.equal(flourTotal(holding), 0, "mothballing must disable the building's mechanical output");
    assert.equal(report.finance.currentOutstandingCopper, 0);
    assert.equal(holding.finance.obligations.some((row) => row.recipientId === "mill"), false, "mothballing must stop both base and operating accrual");
  }

  {
    const holding = runtimeHolding({ moneyCopper: 0, volunteerLabor: true });
    holding.finance.obligations.push({ ...oldWageDebt(), id: "missing-worker-debt", recipientId: "missing-worker", sourceId: "missing-worker" });
    const period = { periodKey: "tenday:1", periodIndex: 1, operationId: "orphan-reconcile", createdAt: "2026-08-11T10:05:00.000Z" };
    const finance = financeProductionPeriod(holding, planProductionLabor(holding, period), period);
    assert.equal(holding.finance.obligations.find((row) => row.id === "missing-worker-debt")?.status, "orphaned", "Preview must preserve and mark a debt whose recipient disappeared");
    assert.deepEqual(finance.orphanedIds, ["missing-worker-debt"]);
    assert.equal(finance.obligations.find((row) => row.id === "missing-worker-debt")?.status, "orphaned", "the GM breakdown must include the exact orphan row that needs resolution");
  }

  {
    const { harness } = runtimeHarness();
    const holding = runtimeHolding({ moneyCopper: 100, volunteerLabor: true });
    const building = holding.buildings.list[0];
    building.functions.income = true;
    building.production.operations.push({
      id: "shop",
      kind: "service",
      label: "Торговля",
      enabled: true,
      visibility: "public",
      fulfillsFunctions: ["income"],
      minQd: 4,
      revenueMode: "internal-demand",
      consumables: [],
      demandProfile: {
        kind: "all",
        sourceIds: ["market-flow"],
        allowedTags: ["all"],
        roomId: "all",
        throughputUnitsPerWorker: 10,
        demandBudgetBaseCopper: 10,
        demandBudgetPerWorkerCopper: 0,
        demandSource: "market-flow",
        service: { enabled: false }
      },
      finance: { dailyRateCopper: 3, operatingUpkeepCopper: 0 }
    });
    const { report } = await harness._runTendayCycleV74({ holdings: [holding], catalog: { resources: [] } }, holding, {
      operationId: "single-function-shift",
      preparedAt: "2026-08-11T10:06:00.000Z"
    });
    assert.equal(flourTotal(holding), 18, "the paid craft shift retains its worker");
    assert.equal(report.trade.demandSources, 0, "an Inn worker planned for craft must not simultaneously staff the trade service operation");
  }

  {
    const office = {
      id: "office",
      templateId: "personnel-office",
      constructionStatus: "built",
      lifecycle: "active",
      condition: "intact",
      production: {
        version: 2,
        operations: [{
          id: "service",
          kind: "service",
          label: "Кадры",
          enabled: true,
          visibility: "public",
          fulfillsFunctions: ["income"],
          minQd: 1,
          revenueMode: "none",
          finance: { dailyRateCopper: 10, operatingUpkeepCopper: 0 }
        }]
      }
    };
    const holding = { buildings: { list: [office] }, storage: { moneyCopper: 0, resources: [], items: [] }, finance: {} };
    const finance = {
      finance: {
        obligations: [
          { id: "outside-wage", kind: "wage", meta: { assignments: [{ sourceId: "mill", normalQd: 10, overtimeQd: 0, effectiveDailyRateCopper: 10 }] } },
          { id: "office-wage", kind: "wage", meta: { assignments: [{ sourceId: "office", normalQd: 10, overtimeQd: 0, effectiveDailyRateCopper: 10 }] } },
          { id: "outside-operating", kind: "building-operating-upkeep", recipientId: "mill" },
          { id: "outside-base", kind: "building-base-upkeep", recipientId: "mill" }
        ]
      },
      allocation: {
        payments: [
          { obligationId: "outside-wage", amountCopper: 100 },
          { obligationId: "office-wage", amountCopper: 100 },
          { obligationId: "outside-operating", amountCopper: 30 },
          { obligationId: "outside-base", amountCopper: 60 }
        ]
      }
    };
    const cashback = creditPersonnelOfficeV74(holding, finance, [{ sourceId: "office", functionId: "service:service", workQd: 18 }]);
    assert.deepEqual({ copper: cashback.copper, baseCopper: cashback.baseCopper }, { copper: 13, baseCopper: 130 }, "Personnel Office must return exactly 10% of paid outside wages and operating upkeep only");
    assert.equal(cashback.officePaidCopper, 100, "the office cost stays visible beside its 13-copper administrative reimbursement");
    assert.equal(cashback.copper - cashback.officePaidCopper, -87, "an uneconomic office must not appear profitable");

    const crypt = { id: "crypt-room", templateId: "laputa-excavated-crypt", baseUpkeepMonthlyCopper: 0 };
    assert.equal(buildingBaseUpkeepMonthlyCopper({ storage: { resources: [], items: [] } }, crypt), 0);
    assert.equal(buildingBaseUpkeepMonthlyCopper({ storage: { resources: [{ roomId: "crypt-room", qty: 1 }], items: [] } }, crypt), 18, "the Laputa crypt must accrue minimum upkeep only while used as storage");
  }

  {
    const lighthouse = {
      id: "lighthouse",
      name: "Маяк",
      constructionStatus: "built",
      lifecycle: "active",
      condition: "intact",
      production: {
        version: 2,
        operations: [{
          id: "beacon",
          kind: "service",
          label: "Огонь маяка",
          enabled: true,
          visibility: "public",
          fulfillsFunctions: ["culture"],
          minQd: 18,
          revenueMode: "none",
          consumables: [{ resourceId: "wood", qty: 2 }],
          finance: { dailyRateCopper: 12, operatingUpkeepCopper: 0 }
        }]
      }
    };
    lighthouse.production = normalizeBuildingProduction(lighthouse);
    const op = lighthouse.production.operations[0];
    const holding = {
      buildings: { list: [lighthouse] },
      people: { list: [{ id: "keeper", attributes: { agility: 4, wits: 4 } }] },
      storage: { resources: [{ id: "w", resourceId: "wood", roomId: "outdoors", qty: 0 }, { id: "f", resourceId: "fuel-liquid", roomId: "outdoors", qty: 10 }] }
    };
    const blocked = stepServiceOperation(holding, lighthouse, op, { workQd: 18, workerQd: { keeper: 18 }, funded: true, excludedLotIds: new Set(), periodKey: "tenday:1" });
    assert.equal(blocked.blockedReason, "consumables", "the Lighthouse must stop when the explicitly selected fuel is missing");
    assert.equal(lighthouse.serviceState.fuelBlocked, true);
    assert.equal(holding.storage.resources.find((row) => row.resourceId === "fuel-liquid").qty, 10, "the Lighthouse must never substitute a more abundant fuel automatically");
    holding.storage.resources.find((row) => row.resourceId === "wood").qty = 2;
    const paid = stepServiceOperation(holding, lighthouse, op, { workQd: 18, workerQd: { keeper: 18 }, funded: true, excludedLotIds: new Set(), periodKey: "tenday:1" });
    assert.equal(paid.blockedReason, undefined, "paying selected fuel clears the fuel block");
    assert.equal(lighthouse.serviceState.fuelBlocked, undefined);
    assert.equal(holding.storage.resources.find((row) => row.resourceId === "wood").qty, 0, "the selected two Wood must be charged once per tenday");
  }

  {
    const { harness } = runtimeHarness();
    const makeAgencyHolding = (lastQd, hiringProfile = "specialists") => {
      const agency = {
        id: "agency-1", templateId: "hiring-agency", name: "Агентство Найма",
        hiringProfile,
        constructionStatus: "built", lifecycle: "active", condition: "intact",
        labor: { version: 2, capacityQd: 18 }, functions: { culture: true },
        production: {
          version: 2,
          operations: [{
            id: "hire", kind: "service", label: "Подбор кадров", enabled: true, visibility: "public",
            fulfillsFunctions: ["culture"], minQd: 1, revenueMode: "none",
            finance: { dailyRateCopper: 6, operatingUpkeepCopper: 0 },
            prerequisites: [], prerequisitesAny: [], consumables: []
          }]
        }
      };
      agency.production = normalizeBuildingProduction(agency);
      return {
        id: "agency-holding",
        gm: { calendaria: { lastQd } },
        people: {
          list: [{
            id: "recruiter", name: "Вербовщик", age: 30, volunteerLabor: true,
            workAllocations: [{ id: "h1", sourceId: "agency-1", functionId: "service:hire", normalQd: 4, overtimeQd: 0 }]
          }],
          arrivals: [],
          arrivalArchive: []
        },
        buildings: { list: [agency] },
        storage: { moneyCopper: 100, resources: [] },
        finance: {},
        log: []
      };
    };
    const monthEnd = makeAgencyHolding(80, "specialists"); // periodIndex 3 -> periodIndex % 3 === 0
    monthEnd.people.arrivals = Array.from({ length: 40 }, (_, index) => ({ id: `old-${index}`, status: "open",
      expiresAtQd: 120, members: [{ name: `Гость ${index}` }] }));
    monthEnd.overview = { ...monthEnd.overview, region: "port" };
    const catalog = { resources: [], eventRegions: [{ value: "port", countryId: "coast" }],
      marketEconomy: { countries: [{ id: "coast", population: { cultures: { Берег: 1 } } }] } };
    const res = await harness._runTendayCycleV74(
      { holdings: [monthEnd], catalog },
      monthEnd,
      { operationId: "agency-period-3", preparedAt: "2026-08-11T10:07:00.000Z", rationUnitsPerResident: 0 }
    );
    assert.equal(res.ok, true);
    assert.equal(res.report.expiredArrivals.expiredGroups.length, 40);
    assert.equal(res.report.expiredArrivals.openExpiredCount, 40);
    assert.equal(monthEnd.log[0].payload.droppedCount, 0);
    assert.equal(monthEnd.people.arrivals[0].members[0].culture, "Берег", "monthly agency uses the execution catalog");
    const { prepareTendayRandomEvents } = await import("../apps/domains/events/gm-events.js");
    const events = prepareTendayRandomEvents(harness, monthEnd, { expiredArrivals: res.report.expiredArrivals, morale: 20 });
    assert.match(events.warnings.join(" "), /Не дождались.*: 40/);
    assert.equal(events.expiredArrivalGroups.length, 40);
    assert.equal(monthEnd.people.list.length, 1, "Hiring Agency must never create residents automatically");
    assert.ok(monthEnd.people.arrivals.length >= 1 && monthEnd.people.arrivals.length <= 2,
      "monthly v74 tenday (period 3) must generate 1-2 targeted Hiring Agency draft groups");
    assert.equal(monthEnd.people.arrivals.every((group) => group.source === "hiring-agency" && group.status === "draft"), true,
      "Hiring Agency candidates must enter GM draft queue with source=hiring-agency");
    assert.equal(monthEnd.people.arrivals.every((group) => group.expiresAtQd === 160), true,
      "Hiring Agency drafts created at endQd=120 must have 40 QD lifetime (expiresAtQd=160)");
    assert.equal(monthEnd.log.length, 1, "monthly v74 tenday (period 3) must emit one Hiring Agency arrivals operation");
    assert.equal(monthEnd.log[0].type, "arrivals");
    assert.equal(monthEnd.log[0].payload?.source, "hiring-agency");
    assert.equal(monthEnd.log[0].payload?.hiringProfile, "specialists");
    assert.ok(res.report.work.some((line) => line.startsWith("Агентство Найма (черновик ГМа): ")),
      "GM tenday work report must include prefixed Hiring Agency draft notice");

    const replay = makeAgencyHolding(80, "specialists");
    replay.log = structuredClone(monthEnd.log);
    const replayResult = await harness._runTendayCycleV74({ holdings: [replay], catalog: { resources: [] } }, replay,
      { operationId: "different-run", preparedAt: "2026-08-11T10:08:00.000Z", rationUnitsPerResident: 0 });
    assert.equal(replayResult.ok, true);
    assert.equal(replay.people.arrivals.length, 0, "dismissed agency drafts cannot regenerate within the same month");
    assert.equal(replay.log.length, 1);

    const nonMonthEnd = makeAgencyHolding(0, "workers"); // periodIndex 1 -> not a month boundary
    const firstRes = await harness._runTendayCycleV74(
      { holdings: [nonMonthEnd], catalog: { resources: [] } },
      nonMonthEnd,
      { operationId: "agency-period-1", preparedAt: "2026-08-01T10:07:00.000Z", rationUnitsPerResident: 0 }
    );
    assert.equal(firstRes.ok, true);
    assert.equal(nonMonthEnd.people.arrivals.length, 0, "Hiring Agency must not generate candidates on non-month periods");
    assert.equal(nonMonthEnd.log.length, 0, "Hiring Agency must only record monthly arrival generation on every third tenday");
  }

  {
    const raw = clone(BASE_HOLDING);
    raw.people.list = [{
      id: "canonical-worker",
      salary: 99,
      wageDailyOverrideCopper: "7",
      volunteerLabor: "true",
      volunteerReason: "family duty"
    }];
    raw.buildings.list = [
      {
        id: "canonical-building",
        constructionStatus: "built",
        functions: { production: true },
        upkeep: 99,
        wageDailyCopper: "5",
        baseUpkeepMonthlyCopper: "2",
        operatingUpkeepMonthlyCopper: "4",
        production: {
          version: 2,
          operations: [
            {
              id: "canonical-line", kind: "craft", enabled: true, visibility: "public",
              recipe: { inputs: [], fuel: [], outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 1, agingQd: 0, shelfLifeQd: null },
              finance: { dailyRateCopper: 6, operatingUpkeepCopper: 3 }, runLimit: null, drainOnly: false, activeBatches: [], preferredRoomId: "outdoors"
            },
            {
              id: "canonical-income", kind: "service", enabled: true, visibility: "public",
              fulfillsFunctions: ["income"], minQd: 1, revenueMode: "fixed", fixedIncomeCopper: 5,
              finance: { dailyRateCopper: 8, operatingUpkeepCopper: 9 }
            }
          ]
        }
      },
      {
        id: "legacy-upkeep-only",
        constructionStatus: "built",
        functions: {},
        upkeep: 99
      }
    ];
    raw.finance = {
      buildingStates: {
        "canonical-building": {
          upkeepAccrual: {
            base: { remainderThirds: 2, lastPeriodKey: "tenday:2" },
            operating: { "craft:canonical-line": { remainderThirds: 1 } }
          }
        }
      }
    };
    const normalized = mergeHoldingDefaults(raw);
    const person = normalized.people.list[0];
    const building = normalized.buildings.list[0];
    assert.equal(person.wageDailyOverrideCopper, 7);
    assert.equal(person.volunteerLabor, true);
    assert.equal(person.volunteerReason, "family duty");
    assert.equal(building.wageDailyCopper, 5);
    assert.equal(building.baseUpkeepMonthlyCopper, 2);
    assert.equal(building.operatingUpkeepMonthlyCopper, 4);
    assert.equal(building.productionLines, undefined);
    assert.equal(building.production.operations[0].finance.dailyRateCopper, 6);
    assert.equal(building.production.operations[0].finance.operatingUpkeepCopper, 3);
    assert.equal(building.production.operations[1].finance.dailyRateCopper, 8);
    assert.equal(building.production.operations[1].finance.operatingUpkeepCopper, 9);
    assert.equal(normalized.buildings.list.find((row) => row.id === "legacy-upkeep-only").baseUpkeepMonthlyCopper, 0, "legacy upkeep must not be reinterpreted as a monthly exact obligation");
    assert.equal(normalized.finance.buildingStates["canonical-building"].upkeepAccrual.base.remainderThirds, 2);
    assert.equal(normalized.finance.buildingStates["canonical-building"].upkeepAccrual.operating["craft:canonical-line"].remainderThirds, 1);
  }

  {
    const payload = buildTendayOperationPayload({
      holdingName: "Finance runtime",
      qd: 40,
      report: { finance: { periodKey: "tenday:1", paidCopper: 30, outstandingCopper: 0 } },
      changeSet: {}
    });
    assert.deepEqual(payload.economy.finance, { periodKey: "tenday:1", paidCopper: 30, outstandingCopper: 0 });
    const historical = hydrateTendayOperation({ operationId: "history-finance", payload }, { holdingId: "finance-runtime" });
    assert.deepEqual(historical.report.finance, payload.economy.finance, "historical tenday reports must retain the exact finance breakdown");
  }

  const economySource = readFileSync(path.join(root, "scripts/apps/domains/finance/economy-domain.js"), "utf8");
  assert.doesNotMatch(economySource, /this\._advanceMarket(?:Shipments|Outbound)ForQd/, "the removed executor must not run alongside transport");
  assert.doesNotMatch(economySource, /_runTreasuryCostsForQd/, "the legacy treasury pass must stay disconnected from runtime to prevent double payment");

  const tendayV74Source = readFileSync(path.join(root, "scripts/engines/production/tenday-v74.js"), "utf8");
  assert.ok(tendayV74Source.indexOf("transport(world, holding, endQd") < tendayV74Source.indexOf("financeProductionPeriod("), "v74 live cycle resolves transport before finance");
  assert.ok(tendayV74Source.indexOf("financeProductionPeriod(") < tendayV74Source.indexOf("runProductionCycleV74("), "v74 live cycle resolves finance before production");

  const eventsSource = readFileSync(path.join(root, "scripts/apps/domains/events/economy-events.js"), "utf8");
  const preparationSource = readFileSync(path.join(root, "scripts/workflows/tenday/prepare-single.js"), "utf8");
  assert.match(eventsSource, /runCycle: this\._runTendayCycleV74\.bind\(this\)/, "The preview workflow uses the live v74 cycle runner");
  assert.match(preparationSource, /deps\.runCycle\(executionData, previewHolding, \{ operationId, preparedAt \}\)/, "Preview runs the live v74 cycle with isolated shared transport state");
  assert.match(preparationSource, /transportV2: sharedTransportDraft/, "Shared transport mutations stay in the preview draft until Apply");

  const tendayAppSource = readFileSync(path.join(root, "scripts/apps/tenday-app.js"), "utf8");
  assert.match(tendayAppSource, /title: "Денежные обязательства"/, "the GM Preview/History economy tab must expose the exact obligation rows");

  const cycleSource = readFileSync(path.join(root, "scripts/engines/production/cycle.js"), "utf8");
  assert.match(cycleSource, /const isFunded = funded\(target\);[\s\S]{0,4000}funded: isFunded/, "craft, agriculture, livestock and service operations must all obey the v74 function payment gate");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkFinanceRuntimeCharacterization();
  console.log("FBL Skyhold finance runtime characterization checks passed.");
}
