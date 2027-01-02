import path from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { FinanceDomain } from "../apps/domains/finance-domain.js";
import { BuildingProductionDomain } from "../apps/domains/building/production-domain.js";
import { BuildingWorkerDomain } from "../apps/domains/building/worker-domain.js";
import { BuildingMetaDomain } from "../apps/domains/building/meta-domain.js";
import { normalizeBuilding } from "../data/normalizers/building.js";
import { BASE_HOLDING } from "../data/schema/base-holding.js";
import { clone } from "../data/utils.js";
import { isFoodResource, runFoodConsumption } from "../engines/economy/food-consumption.js";
import { summarizeEconomyReport } from "../engines/economy/report.js";
import { economyLedgerStorageRows, normalizeEconomyLedgerEntry } from "../engines/economy/ledger.js";
import { buildTendayOperationPayload, hydrateTendayOperation } from "../engines/tenday/operation-payload.js";

export function makeHolding() {
  const holding = clone(BASE_HOLDING);
  holding.id = "economy-characterization";
  holding.name = "Тестовое владение";
  holding.overview.reputation = 0;
  holding.people.list = [];
  holding.buildings.list = [];
  holding.constructionCrews = [];
  holding.storage.resources = [];
  holding.storage.items = [];
  holding.storage.moneyCopper = 0;
  return holding;
}

let resourceSequence = 0;

function resource(resourceId, qty, extra = {}) {
  resourceSequence += 1;
  return {
    id: `resource-${resourceId}-${resourceSequence}`,
    resourceId,
    name: resourceId,
    qty,
    unit: "ед.",
    roomId: "outdoors",
    ...extra
  };
}

function workerWithAllocation(id, name, sourceId, functionId, normalQd = 18, extra = {}) {
  return {
    id,
    name,
    age: 30,
    workAssignment: "",
    workAllocations: [{ id: `${id}-${sourceId}-${functionId}`, sourceId, functionId, normalQd, overtimeQd: 0 }],
    volunteerLabor: true,
    volunteerReason: "characterization fixture",
    ...extra
  };
}

function reportShape() {
  return {
    periodQd: 40,
    periodLabel: "десятник",
    produced: [],
    consumed: [],
    skipped: [],
    income: [],
    formulas: [],
    work: [],
    ledger: [],
    food: { needed: 0, eaten: 0, hungryResidentDays: 0, lines: [] },
    construction: { attempts: 0, completed: 0, lines: [] },
    trade: { buyers: 0, sold: 0, revenue: 0, purchases: [] },
    treasury: { spent: 0, deficit: 0, lines: [] }
  };
}

function quantity(holding, resourceId) {
  return (holding.storage.resources ?? [])
    .filter((row) => row.resourceId === resourceId)
    .reduce((sum, row) => sum + Number(row.qty ?? 0), 0);
}

export function createEconomyHarness() {
  return {
    ...FinanceDomain,
    _productionSeasonDefs: BuildingProductionDomain._productionSeasonDefs,
    _currentProductionSeasonKey: BuildingProductionDomain._currentProductionSeasonKey,
    _lineSeasonAllowed: BuildingProductionDomain._lineSeasonAllowed,

    _safeNumber(value, fallback = 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    },

    _buildingStatus(building = {}) {
      const raw = String(building.constructionStatus ?? building.status ?? "built").toLowerCase();
      if (raw === "built" || raw === "построено") return { value: "built", label: "Построено" };
      if (raw === "paused") return { value: "paused", label: "Приостановлено" };
      if (raw === "damaged") return { value: "damaged", label: "Повреждено" };
      return { value: raw || "building", label: "Строится" };
    },

    _buildingFunctions(building = {}) {
      return {
        production: Boolean(building.functions?.production),
        income: Boolean(building.functions?.income),
        defense: Boolean(building.functions?.defense),
        housing: Boolean(building.functions?.housing),
        storage: Boolean(building.functions?.storage),
        culture: Boolean(building.functions?.culture)
      };
    },

    _buildingEffectiveWorkers(holding, building) {
      const id = String(building?.id ?? "");
      const assigned = (holding.people.list ?? [])
        .filter((person) => !person.dead && Number(person.injuredDays ?? 0) <= 0
          && (person.workAllocations ?? []).some((row) => String(row?.sourceId ?? "") === id && (Number(row?.normalQd ?? 0) + Number(row?.overtimeQd ?? 0)) > 0));
      return {
        assigned: assigned.length,
        total: assigned.reduce((sum, person) => sum + Number(person.testEfficiency ?? 1), 0),
        detail: `${assigned.length} раб.`
      };
    },

    _buildingMoneyIncome(building, holding) {
      if (this._buildingStatus(building).value !== "built" || !this._buildingFunctions(building).income) return 0;
      const workers = this._buildingEffectiveWorkers(holding, building);
      return Math.max(0, Number(building.income?.base ?? 0) + Number(building.income?.perWorker ?? 0) * workers.total);
    },

    _workerType(person = {}) {
      return String(person.workerType ?? person.role ?? "");
    },

    _workerTypeEffectForPerson() {
      return { value: 0 };
    },

    _workerEfficiencyForPerson: BuildingWorkerDomain._workerEfficiencyForPerson,

    _gmEfficiencyModifiers: BuildingMetaDomain._gmEfficiencyModifiers,

    _buildingHasOvertimeProduction(building = {}) {
      return (building.productionLines ?? []).some((line) => line.overtime);
    },

    _assignedWorkerSet(holding) {
      return new Set((holding.people.list ?? [])
        .filter((person) => (person.workAllocations ?? []).some((row) => (Number(row?.normalQd ?? 0) + Number(row?.overtimeQd ?? 0)) > 0))
        .map((person) => String(person.id)));
    },

    _storageRooms() {
      return [{ id: "outdoors", label: "Снаружи", source: "base", available: true, unlimited: true, capacity: null, used: 0 }];
    },

    _storageUnitLoad() {
      return 1;
    },

    _storageRoomLabel(_holding, roomId = "outdoors") {
      return roomId === "outdoors" ? "Снаружи" : String(roomId);
    },

    _itemQuantity(row = {}) {
      return Math.max(0, Math.floor(Number(row.qty ?? row.itemData?.system?.quantity ?? 0) || 0));
    },

    _reputationSummary(holding) {
      return { total: Number(holding.overview?.reputation ?? 0) || 0 };
    },

    _constructionCrew(holding, crewId) {
      return (holding.constructionCrews ?? []).find((crew) => String(crew.id) === String(crewId))
        ?? { id: String(crewId ?? ""), name: "Стройбригада", count: 0, dice: 0 };
    },

    async _rollFormulaTotal(formula = "0") {
      const total = Number(String(formula).trim());
      return { total: Number.isFinite(total) ? total : 0, result: String(Number.isFinite(total) ? total : 0) };
    }
  };
}

/** Checks real economy-domain calculations, period accounting and saved reports against deterministic settlement fixtures. */
export async function checkEconomyCharacterization() {
  const economy = createEconomyHarness();

  {
    const craft = (qty, workQdTotal) => ({ id: "wood", kind: "craft", recipe: { outputs: [{ resourceId: "wood", qty }], workQdTotal } });
    for (const operation of [craft(1.8, 2), craft(1, 1.2)]) {
      assert.throws(() => normalizeBuilding({ production: { version: 2, operations: [operation] } }), TypeError,
        "v74 rejects fractional output quantities and work QD");
    }
    const building = {
      id: "fractional-building",
      productionLines: [{ resourceId: "wood", outputQty: 1.8, workQd: 1.2, collectQd: 1.2, pendingQty: 2.9 }],
      materialCosts: [{ resourceId: "wood", name: "Wood", qty: 1.2 }],
      contents: [{ id: "fractional-content", name: "Livestock", qty: 1.8 }]
    };
    normalizeBuilding(building);
    assert.equal(Object.hasOwn(building, "productionLines"), false, "v74 normalization must strip retired legacy productionLines");
    assert.equal(building.production?.version, 2, "v74 normalization must initialize production v2");
    assert.equal(building.materialCosts[0].qty, 2, "positive construction costs must round up");
    assert.equal(building.contents[0].qty, 1, "building content quantities must round down");
    assert.equal(normalizeEconomyLedgerEntry({ qty: -1.8 }).qty, -1, "signed economy ledger quantities must truncate toward zero");

    const brokenReservation = {
      id: "broken-reservation",
      name: "broken-reservation",
      constructionStatus: "built",
      lifecycle: "active",
      condition: "intact",
      functions: { production: true },
      productionLines: [{
        id: "broken-reservation-line",
        source: "workers",
        workQd: 2,
        resourceId: "stone",
        outputQty: 1,
        workInputsReserved: true,
        workReservedOutputQty: 0,
        workProgressUnits: 5_000,
        workReservedFormula: "stale"
      }]
    };
    normalizeBuilding(brokenReservation);
    assert.equal(Object.hasOwn(brokenReservation, "productionLines"), false,
      "v74 normalization discards legacy productionLines and impossible legacy reservations");
  }

  {
    const holding = makeHolding();
    holding.storage.moneyCopper = 1000;
    holding.storage.resources = [resource("grain", 20, { id: "grain-stock", batches: [{ id: "grain-batch", qty: 20, ageQd: 0 }] })];
    holding.people.list = [
      workerWithAllocation("tavern-worker", "Трактирщик", "tavern", "craft:tavern-food", 18),
      { id: "resident", name: "Житель", age: 30 }
    ];
    holding.buildings.list = [{
      id: "tavern", name: "Таверна", visibility: "public",
      constructionStatus: "built", lifecycle: "active", condition: "intact",
      labor: { version: 2, capacityQd: 36 }, functions: { production: true },
      production: {
        version: 2,
        operations: [{
          id: "tavern-food", kind: "craft", label: "Хлеб", enabled: true, visibility: "public",
          minQd: 0, finance: { dailyRateCopper: 10, operatingUpkeepCopper: 0 },
          recipe: { outputs: [{ resourceId: "bread", qty: 1 }], workQdTotal: 1, inputs: [{ resourceId: "grain", qty: 1 }], fuel: [] }
        }]
      }
    }];
    const readiness = await economy._tendayReadinessContext(holding);
    assert.equal(readiness.foodStored, 0, "tenday readiness must distinguish current food reserves from forecast output");
    const execution = clone(holding);
    const executed = await economy._runTendayCycleV74({ holdings: [execution], catalog: { resources: [] } }, execution, { operationId: "readiness-v74" });
    assert.equal(readiness.foodProduced, 18, "All 18 planned QD process grain into 18 bread in v74");
    assert.equal(readiness.foodAvailable, executed.report.food.availableBeforeConsumption,
      "Readiness must use the same v74 production forecast as actual execution");
    assert.equal(readiness.alerts.some((alert) => alert.key === "food"), true, "A forecast shortage must remain visible");
    const previousGame = globalThis.game;
    try {
      for (const isGM of [false, true]) {
        globalThis.game = { ...previousGame, user: { isGM } };
        const debtor = clone(holding);
        debtor.people.list[0].volunteerLabor = false;
        debtor.gm.modifiers = { morale: -10 };
        debtor.finance = { obligations: [{ id: "hidden-wage", kind: "wage", recipientKind: "resident", recipientId: "tavern-worker",
          periodKey: "tenday:0", periodIndex: 0, dueCopper: 2000, paidCopper: 0, waivedCopper: 0, status: "unpaid", visibility: "gm" }] };
        assert.equal((await economy._tendayReadinessContext(debtor)).foodProduced, isGM ? 0 : 18);
        for (const hidden of [holding.people.list[0], holding.buildings.list[0], holding.buildings.list[0].production.operations[0]]) {
          const prior = hidden.visibility;
          hidden.visibility = "gm";
          assert.equal((await economy._tendayReadinessContext(holding)).foodProduced, isGM ? 18 : 0);
          hidden.visibility = prior;
        }
      }
    } finally {
      if (previousGame === undefined) delete globalThis.game;
      else globalThis.game = previousGame;
    }
  }

  {
    const holding = makeHolding();
    holding.people.list = [{ id: "local", name: "Мельник", age: 32 }];
    holding.buildings.list = [
      { id: "hidden-project", name: "Тайный проект", visibility: "gm", constructionStatus: "planned", production: { version: 2, operations: [] } },
      { id: "hidden-workshop", name: "Тайная кузница", visibility: "gm", constructionStatus: "built", workersMin: 1, production: { version: 2, operations: [] } },
      { id: "public-project", name: "Открытый проект", constructionStatus: "planned", production: { version: 2, operations: [] } }
    ];
    holding.storage.resources = [resource("bread", 16, { id: "flour-stock", batches: [{ id: "flour-batch", qty: 16, ageQd: 0 }] })];
    holding.special.transportV2 = { orders: [{
      id: "ration-export", status: "booked", direction: "outbound",
      plan: { startQd: 200 }, money: { spentCopper: 0 }, received: [],
      stages: [{ index: 0, status: "scheduled", service: { kind: "regular" }, departQd: 200, arrivalQd: 240, receipts: [],
        runs: [{ id: "ration-run", startQd: 200, departQd: 200, arrivalQd: 240, cargo: [{ lotId: "ration-lot", qty: 6 }] }] }],
      cargo: [{ lotId: "ration-lot", rowId: "flour-stock", batchId: "flour-batch", resourceId: "bread", qty: 6 }]
    }] };
    const previousGame = globalThis.game;
    try {
      for (const isGM of [false, true]) {
        globalThis.game = { ...previousGame, user: { isGM } };
        const masked = clone(holding);
        masked.people.list.push({ id: "hidden", visibility: "gm", age: 30, injuredDays: 2 });
        masked.constructionCrews = [{ id: "secret", visibility: "gm" }];
        masked.buildings.list[2].constructionCrewId = "secret";
        masked.storage.resources.push(resource("bread", 3, { id: "secret-stock", visibility: "gm" }),
          resource("bread", 4, { id: "secret-room", roomId: "hidden-workshop" }));
        masked.gm.food.rationUnitsPerResident = 10;
        const before = clone(masked);
        const view = await economy._tendayReadinessContext(masked);
        assert.deepEqual(masked, before);
        assert.deepEqual([view.foodStored, view.foodAvailable, view.foodNeeded], isGM ? [17, 17, 20] : [10, 10, 10]);
        assert.equal(view.alerts.some((alert) => alert.key === "injured"), isGM);
        assert.equal(JSON.stringify(view.alerts).includes("Открытый проект"), !isGM);
        masked.buildings.list[2].constructionCrewId = "deleted";
        assert.match(JSON.stringify((await economy._tendayReadinessContext(masked)).alerts), /Открытый проект/u);
        for (const units of [5, 10, 15]) {
          holding.gm.food.rationUnitsPerResident = units;
          const readiness = await economy._tendayReadinessContext(holding);
          const owner = clone(holding);
          const world = { holdings: [owner], catalog: { resources: [] }, meta: { transportV2: { runs: [{ id: "ration-run", startQd: 200, departQd: 200, arrivalQd: 240, status: "scheduled" }] } } };
          const actual = (await economy._runTendayCycleV74(world, owner, { operationId: `rations-${units}` })).report.food;
          assert.deepEqual([readiness.foodAvailable, readiness.foodNeeded], [actual.availableBeforeConsumption, actual.needed]);
          assert.deepEqual([readiness.foodStored, readiness.foodAvailable, readiness.foodNeeded], [10, 10, units]);
          assert.equal(readiness.alerts.some(alert => alert.key === "food"), units > 10);
          const alerts = JSON.stringify(readiness.alerts);
          assert.match(alerts, /Открытый проект/u);
          assert.equal(/Тайный проект|Тайная кузница/u.test(alerts), isGM);
        }
      }
    } finally {
      if (previousGame === undefined) delete globalThis.game;
      else globalThis.game = previousGame;
    }
  }

  {
    const sourceHolding = makeHolding();
    sourceHolding.people.list = [{ id: "one" }, { id: "two" }, { id: "dead", dead: true }, { id: "injured", injuredDays: 1 }];
    sourceHolding.storage.resources = [
      resource("grain", 2, { name: "Grain" }),
      resource("flour", 2, { name: "Flour" }),
      resource("meat", 2, { name: "Meat" }),
      resource("milk", 2, { name: "Milk" }),
      resource("fruits", 2, { name: "Fruits" }),
      resource("vegetables", 2, { name: "Vegetables" }),
      resource("honey", 2, { name: "Honey" }),
      resource("food-fruit", 4, { name: "Food (Fruit)", noAutoConsume: true }),
      resource("bread", 2, { name: "Bread" }),
      resource("food-protein", 2, { name: "Готовая пища (белковая)" }),
      resource("food-dairy", 2, { name: "Food (Dairy)" }),
      resource("stone", 10, { name: "Stone" })
    ];
    const directHolding = clone(sourceHolding);
    const directReport = reportShape();
    const dependencies = economy._foodConsumptionDependencies();
    const directFood = runFoodConsumption({ holding: directHolding, qd: 8, report: directReport, dependencies });
    assert.deepEqual(directFood, {
      needed: 6,
      minimumNeeded: 3,
      eaten: 6,
      hungryResidentDays: 0,
      availableBeforeConsumption: 6,
      selectedUnits: 10,
      selectedTier: "normal",
      effectiveTier: "normal",
      fallback: false,
      dietTypes: ["grain", "protein", "dairy"],
      effectiveUnits: 10,
      rationModifier: 0,
      diversityBonus: 7,
      nutritionDeficitDays: 0,
      hungerLevel: 0,
      hungerFactor: 1
    }, "food consumption must count every living resident-day, including injured residents and report the ration outcome");
    assert.equal(quantity(directHolding, "bread"), 0, "food consumption must reduce edible storage rows");
    assert.equal(quantity(directHolding, "food-protein"), 0, "prepared protein food must be consumed");
    assert.equal(quantity(directHolding, "food-dairy"), 0, "prepared dairy food must be consumed");
    for (const rawResourceId of ["grain", "flour", "meat", "milk", "fruits", "vegetables", "honey"]) {
      assert.equal(quantity(directHolding, rawResourceId), 2, `raw food input ${rawResourceId} must not be auto-consumed`);
      assert.equal(isFoodResource({ resourceId: rawResourceId, name: rawResourceId }, dependencies), false, `raw food input ${rawResourceId} must not be edible`);
    }
    assert.equal(isFoodResource({ resourceId: "grain", foodEdible: true, foodType: "grain" }, dependencies), false, "stale storage metadata must not make a known raw resource edible");
    assert.equal(quantity(directHolding, "food-fruit"), 4, "row-level noAutoConsume must protect prepared food");
    assert.equal(quantity(directHolding, "stone"), 10, "food consumption must preserve non-food resources");
    assert.equal(directReport.ledger.some((row) => row.domain === "food" && row.resourceId === "bread" && row.qty === -2), true, "food consumption must emit the exact consumed storage row");
    assert.equal(isFoodResource({ resourceId: "custom", name: "Походная еда" }, dependencies), false, "food-like custom names must not bypass explicit food metadata");
    assert.equal(isFoodResource({ resourceId: "custom", name: "Паёк", foodEdible: true }, dependencies), true, "row-level foodEdible must explicitly opt a custom resource into consumption");
    assert.equal(isFoodResource({ resourceId: "food-protein", noAutoConsume: true }, dependencies), false, "row-level noAutoConsume must override edible catalog metadata");
    assert.equal(isFoodResource({ resourceId: "protected-food" }, {
      ...dependencies,
      storageResourceId: () => "protected-food",
      resourceDef: () => ({ foodEdible: true, noAutoConsume: true })
    }), false, "definition-level noAutoConsume must protect an edible resource");
  }

  {
    const rawReport = {
      ...reportShape(),
      produced: ["Мельница: Flour +2 → Снаружи.", "Мельница: Flour +3 → Снаружи."],
      consumed: ["Мельница: Grain -1.", "Мельница: Grain -2."],
      income: ["Лавка: Деньги +10."],
      skipped: ["Нет сырья.", "Нет сырья."],
      food: { needed: 2, eaten: 1, hungryResidentDays: 1, lines: [] },
      construction: { attempts: 1, completed: 1, lines: ["Стройка завершена."] },
      trade: { buyers: 1, sold: 2, revenue: 10, purchases: [{ item: "Wood", qty: 2, revenue: 10 }] },
      treasury: { spent: 5, deficit: 1, lines: ["Расходы."] }
    };
    const dependencies = economy._economyReportDependencies();
    const summarized = summarizeEconomyReport(rawReport, dependencies);
    assert.deepEqual(economy._summarizeEconomyReport(rawReport), summarized, "FinanceDomain report wrapper must preserve the pure engine contract");
    assert.equal(summarized.produced.some((line) => /Flour \+5/.test(line)), true, "report summary must aggregate produced rows");
    assert.equal(summarized.consumed.some((line) => /Grain -3/.test(line)), true, "report summary must aggregate consumed rows");
    assert.equal(summarized.foodSummary.hasRows, true, "report summary must expose the food section");
    assert.equal(summarized.constructionSummary.hasRows, true, "report summary must expose the construction section");
    assert.equal(summarized.tradeSummary.hasRows, true, "report summary must expose the trade section");
    assert.equal(summarized.treasurySummary.hasRows, true, "report summary must expose the treasury section");
    assert.deepEqual(summarized.skipped, ["Нет сырья. ×2"], "report summary must collapse repeated skipped reasons");
  }

  {
    const ledger = [{
      domain: "food",
      kind: "resource",
      resourceId: "bread",
      name: "Bread",
      qty: -3,
      roomId: "pantry",
      source: "Питание"
    }, {
      domain: "trade",
      kind: "item",
      itemId: "Item.test",
      name: "Rope",
      qty: -2,
      roomId: "warehouse",
      source: "Лавка"
    }, {
      domain: "trade",
      kind: "money",
      resourceId: "money",
      name: "Выручка",
      qty: 10,
      roomId: "treasury",
      source: "Лавка"
    }, {
      domain: "treasury",
      kind: "money",
      resourceId: "money",
      name: "Расходы казны",
      qty: -5,
      roomId: "treasury",
      source: "Казна"
    }];
    const storageRows = economyLedgerStorageRows(ledger, { operationId: "tenday:test", period: "десятник" });
    assert.deepEqual(storageRows.map((row) => row.kind), ["food", "trade-sale", "income", "expense"], "ledger domains must map to stable storage audit kinds");
    assert.deepEqual(storageRows.map((row) => row.qty), [-3, -2, 10, -5], "storage audit must preserve exact signed quantities without parsing report prose");
    assert.equal(storageRows.every((row) => row.operationId === "tenday:test"), true, "every generated audit row must retain the tenday operation id");

    const payload = buildTendayOperationPayload({
      qd: 40,
      report: { ...reportShape(), ledger },
      changeSet: {}
    });
    assert.equal(payload.schema, 3, "structured economy ledger and morale snapshot must use the current tenday operation schema");
    assert.equal(payload.economy.ledger.total, 4, "tenday history must retain structured ledger rows");
    assert.deepEqual(payload.economy.ledgerTotals, { resourcesIn: 0, resourcesOut: 3, itemsIn: 0, itemsOut: 2, moneyIn: 10, moneyOut: 5, decisions: 0 }, "tenday payload must retain stable ledger totals");
    const restored = hydrateTendayOperation({ operationId: "tenday:test", createdAt: "2026-07-15T00:00:00.000Z", payload }, { holdingId: "holding", holdingName: "Test" });
    assert.equal(restored.historical, true, "saved tenday payload must hydrate into an immutable history model");
    assert.equal(restored.operationId, "tenday:test", "hydrated history must retain the source operation id");
    assert.deepEqual(restored.report.ledger.map((row) => row.qty), [-3, -2, 10, -5], "hydrated history must preserve the exact signed ledger");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkEconomyCharacterization();
  console.log("FBL Skyhold economy characterization passed.");
}
