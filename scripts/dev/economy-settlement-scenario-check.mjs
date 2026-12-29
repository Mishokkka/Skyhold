import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_BUILDING_TEMPLATES as templates } from "../data/building-templates.js";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { SkyholdData } from "../data/store.js";
import { SkyholdWorkflowService } from "../workflows/skyhold-workflow-service.js";
import { preparationProductionTradePlan } from "./economy-preparation-year-check.mjs";
import { marketDemandKey } from "../data/market/demand-state.js";
import { planMarketOutboundSale } from "../engines/market/outbound.js";
import { marketOutboundAvailableQuantity } from "../engines/market/outbound.js";
import { reserveMarketDemand } from "../engines/market/demand.js";
import { planTransportChain } from "../engines/transport/planner.js";
import { bookTransportOrder } from "../engines/transport/runtime.js";
import { transportLoad, cargoLoad, cargoValue } from "../engines/transport/quantities.js";
import { ensureTransportState } from "../data/transport/state.js";
import { advanceTransportShipments } from "../workflows/transport/orders.js";
import { cheapestResourceForGroup, resourceDef } from "../core/resources.js";
import { productionSeasonAtQd } from "../engines/production/agriculture.js";
import { DEFAULT_NORMAL_LABOR_QD } from "../data/labor-budget.js";
import { validateHoldingWorkAllocations } from "../data/work-allocations.js";

const total = (h, id) => h.storage.resources.filter((r) => r.resourceId === id).reduce((sum, r) => sum + r.qty, 0);
/**
 * Simulates two game years through real economy and market domains with declared inputs and current labor contracts.
 * Returns period/year accounting and restores the original game and data-view fixtures.
 */
export async function settlementScenario({ population = 12, demandFactor = 1, priceFactor = 1, missedSowing = false, relief = false } = {}) {
  const savedGame = globalThis.game, savedView = SkyholdData.view;
  globalThis.game = { user: { id: "gm", isGM: true }, settings: { get: () => undefined }, modules: new Map(), i18n: { localize: (s) => s } };
  const app = new SkyholdWorkflowService();
  const fieldNeedsWork = (building, holding, skipSowing) => {
    const op = building.production?.operations?.find((row) => row.kind === "agriculture" && row.enabled !== false);
    const crop = op?.crops?.find((row) => row.id === op.cropId) ?? op?.crops?.[0];
    if (!op || !crop) return false;
    if (op.phase === "sowing" || op.phase === "ready" || op.phase === "harvesting") return true;
    if (op.phase === "growing") return (op.phaseProgressQd ?? 0) + 40 >= crop.growingQd;
    if (op.phase === "empty") {
      if (skipSowing) return false;
      const seasonId = productionSeasonAtQd((holding.gm?.calendaria?.lastQd ?? 0) + 1).seasonId;
      return crop.sowingSeasons.includes(seasonId);
    }
    return false;
  };
  // Allocate part of the declared grain stock to a circulating flour buffer.
  // Real QD scheduling cannot spend milling output before that QD completes.
  const initialMoney = 1000000, initialFlour = population * 10, initialGrain = population * 150 - initialFlour;
  let h = mergeHoldingDefaults({ id: "scenario-village", name: "Сценарий", overview: { reputation: 0 },
    people: { list: Array.from({ length: population }, (_, i) => ({ id: "p" + i, name: "Житель " + i, age: 30, moraleBase: 1,
      attributes: { strength: 3, agility: 3, wits: 3, empathy: 3 }, workAllocations: [] })) },
    buildings: { list: [] }, storage: { moneyCopper: initialMoney, resources: [{ id: "seed-stock", resourceId: "grain", qty: initialGrain,
      roomId: "barn0", batches: [{ id: "initial-grain", qty: initialGrain, ageQd: 0 }] },
    { id: "milling-buffer", resourceId: "flour", qty: initialFlour, roomId: "barn0",
      batches: [{ id: "initial-flour", qty: initialFlour, ageQd: 0 }] }] } });
  function add(id, count = 1) {
    const template = templates.find((row) => row.id === id);
    assert.ok(template, id);
    for (let i = 0; i < count; i++) {
      const b = structuredClone(template);
      Object.assign(b, { id: id + i, templateId: id, built: true, constructionStatus: "built", lifecycle: "active", condition: "intact",
        status: "Построено", buildProgress: b.buildTarget });
      for (const [j, op] of (b.production?.operations ?? []).entries()) op.enabled = j === 0;
      h.buildings.list.push(b);
    }
  }
  add("grain-field", Math.ceil(population / 3.5));
  add("mill", Math.ceil(population / 12)); add("bakery", Math.ceil(population / 12));
  add("barn", Math.ceil(population / 10)); add("common-house", Math.ceil(population / 10)); add("well");
  const homes = h.buildings.list.filter((building) => building.templateId === "common-house")
    .flatMap((building) => Array(building.housing.capacity).fill(building.id));
  assert.ok(homes.length >= population);
  h.people.list.forEach((resident, index) => { resident.home = homes[index]; });
  add("lumbermill");
  if (population >= 50) { add("quarry"); add("bathhouse"); add("meeting-house"); }
  h = mergeHoldingDefaults(h);
  const world = structuredClone(DEFAULT_SKYHOLD_DATA);
  world.holdings = [h];
  ensureTransportState(world);
  SkyholdData.view = () => { world.holdings = [h]; return world; };
  const periods = [];
  try {
    for (let period = 0; period < 48; period++) {
      if (relief && period === 24) {
        // Explicit outside aid: sixty days of prepared food plus grain for the next crop.
        for (const [id, qty] of [["canned-protein", population * 60], ["grain", population * 150]]) {
          h.storage.resources.push({ id: "relief-" + id, resourceId: id, qty, roomId: "outdoors",
            batches: [{ id: "relief-batch-" + id, qty, ageQd: 0 }] });
        }
      }
      for (const p of h.people.list) {
        p.workAllocations = [];
      }
      h.workforcePlan = { version: 2, locks: [], productionGoals: [] };
      const millOp = h.buildings.list.find((b) => b.templateId === "mill").production.operations[0];
      const bakeryOp = h.buildings.list.find((b) => b.templateId === "bakery").production.operations[0];
      const bakeryFuel = bakeryOp.recipe.fuelMode === "or" ? (bakeryOp.recipe.fuel ?? []).slice(0, 1) : (bakeryOp.recipe.fuel ?? []);
      const bakeryInputs = [...(bakeryOp.recipe.inputs ?? []), ...bakeryFuel];
      const bakeryOutputQty = bakeryOp.recipe.outputs[0].qty;
      const millOutputQty = millOp.recipe.outputs[0].qty;
      const bakeryCycles = Math.ceil(Math.max(0, population * 10 - total(h, "bread")) / bakeryOutputQty);
      const flourPerCycle = bakeryInputs.find((input) => input.resourceId === "flour").qty;
      const millCycles = Math.ceil(Math.max(0, initialFlour + bakeryCycles * flourPerCycle - total(h, "flour")) / millOutputQty);
      let personIndex = 0, plannedQd = 0, flourNeed = millCycles * millOp.recipe.workQdTotal, breadNeed = bakeryCycles * bakeryOp.recipe.workQdTotal;
      // A declared local supplier provides finite heating inputs at catalog
      // prices. These paid purchases are part of the owner-funded scenario.
      let heatingInputCost = 0;
      for (const input of bakeryInputs.filter((row) => row.resourceId !== "flour")) {
        const concreteId = String(input.resourceId ?? "").startsWith("group:")
          ? (cheapestResourceForGroup(input.resourceId)?.id ?? input.resourceId)
          : input.resourceId;
        const qty = Math.max(0, bakeryCycles * input.qty - total(h, concreteId));
        if (!qty) continue;
        const cost = qty * resourceDef(concreteId).basePriceCopper;
        assert.ok(h.storage.moneyCopper >= cost, "heating inputs must be paid before baking starts");
        h.storage.moneyCopper -= cost;
        heatingInputCost += cost;
        h.storage.resources.push({ id: `heating-${concreteId}-${period}`, resourceId: concreteId, qty, roomId: "outdoors" });
      }
      /** Assigns one resident via Labor v2 workAllocations and records the reserved budget. */
      const job = (b, fn, qd) => {
        if (qd <= 0) return;
        const p = h.people.list[personIndex++];
        assert.ok(p, "The plan must fit the real population");
        const amount = Math.min(DEFAULT_NORMAL_LABOR_QD, qd);
        p.workAllocations = [{ id: "job-" + p.id, sourceId: b.id, functionId: fn, normalQd: amount, overtimeQd: 0 }];
        plannedQd += amount;
      };
      for (const b of h.buildings.list) {
        // Reserve harvest slots when the crop ripens during this tenday too.
        // Waiting for a ready crop at the next period boundary loses up to nine
        // days of its shelf life; scheduled work cannot be applied retroactively.
        const agriOp = b.production?.operations?.find((op) => op.kind === "agriculture");
        if (agriOp && fieldNeedsWork(b, h, missedSowing && period < 6)) job(b, `agriculture:${agriOp.id}`, DEFAULT_NORMAL_LABOR_QD);
        if (["mill", "bakery"].includes(b.templateId)) {
          const op = b.production.operations[0];
          const workQd = op.recipe.workQdTotal;
          const maxShift = Math.floor(DEFAULT_NORMAL_LABOR_QD / workQd) * workQd;
          const capQd = b.labor?.capacityQd ?? DEFAULT_NORMAL_LABOR_QD * Math.max(1, b.workersMax || 1);
          let buildingQd = 0;
          while (buildingQd < capQd) {
            const need = b.templateId === "mill" ? flourNeed : breadNeed;
            const amount = Math.min(maxShift, capQd - buildingQd, need);
            if (!amount) break;
            job(b, `craft:${op.id}`, amount);
            buildingQd += amount;
            if (b.templateId === "mill") flourNeed -= amount;
            else breadNeed -= amount;
          }
        }
        if (["bathhouse", "meeting-house"].includes(b.templateId)) job(b, `service:${b.production.operations[0].id}`, DEFAULT_NORMAL_LABOR_QD);
        if (["lumbermill", "quarry"].includes(b.templateId)) job(b, `craft:${b.production.operations[0].id}`, DEFAULT_NORMAL_LABOR_QD);
      }
      assert.equal(flourNeed, 0, "the built mills must cover all planned flour work");
      assert.equal(breadNeed, 0, "the built bakeries must cover all planned bread work");
      const labor = validateHoldingWorkAllocations(h);
      assert.equal(labor.ok, true, JSON.stringify(labor.issues));
      const cycle = await app._runTendayCycleV74(world, h, { operationId: "year-" + period, preparedAt: "2026-10-08" });
      assert.equal(cycle.ok, true, cycle.message);
      const { report } = cycle;
      let bookedExportQty = 0, bookedExportValueCopper = 0;
      for (const b of h.buildings.list.filter((row) => ["bathhouse", "meeting-house"].includes(row.templateId))) {
        assert.equal(b.serviceState?.meaningfulResultByFunction?.[`service:${b.production.operations[0].id}`], true, b.templateId + " must be staffed and funded");
      }
      if (population >= 20) for (const buildingId of population >= 50 ? ["lumbermill", "quarry"] : ["lumbermill"]) {
        const b = h.buildings.list.find((row) => row.templateId === buildingId), op = b.production.operations[0];
        const output = op.recipe.outputs[0], id = output.resourceId;
        const demandState = h.special.market.demand?.[marketDemandKey("regional-port", id)];
        const baseDemand = Math.floor((id === "wood" ? 300 : 240) * demandFactor);
        const available = marketOutboundAvailableQuantity({ resources: h.storage.resources, outboundState: h.special.market.outbound, resourceId: id });
        const qty = Math.floor(Math.min(available, demandState?.availableDemand ?? baseDemand, id === "wood" ? 40 : 80) / output.qty) * output.qty;
        if (!qty) continue;
        const shipping = preparationProductionTradePlan({ distanceKm: 120, imported: false, buildingId, lineId: op.id, qd: qty / output.qty * op.recipe.workQdTotal });
        const plan = planMarketOutboundSale({ resources: h.storage.resources, outboundState: h.special.market.outbound,
          marketId: "regional-port", marketLabel: "Региональный порт", routes: [shipping.outboundRoute], treasuryCopper: h.storage.moneyCopper,
          lines: [{ id, resourceId: id, demandId: id, name: id, qty,
            unitPriceCopper: Math.round(resourceDef(id).basePriceCopper * priceFactor),
            demandBaseDemand: baseDemand, demandStateRevision: demandState?.revision ?? 0 }] });
        assert.equal(plan.ok, true, plan.message);
        const operationId = "sale-" + id + "-" + period;
        const cargo = plan.cargoReservations.map((lot, index) => ({ ...lot, lotId: `${operationId}:${index}`,
          unitLoad: transportLoad((resourceDef(lot.resourceId).loadPoints ?? 4) / 4), unitCopper: lot.unitPriceCopper,
          ageQd: lot.reservedAgeQd ?? 0 }));
        const services = [{ id: `regional-export-${id}`, kind: "regular", from: "home", to: "regional-port",
          capacity: cargoLoad(cargo), firstQd: 0, intervalQd: 4, travelQd: plan.deliveryQd,
          dispatchCopper: plan.freightCopper, riskBps: 0 }];
        const transport = planTransportChain({ cargo, services, startQd: h.gm.calendaria.lastQd, runs: world.meta.transportV2.runs });
        const demand = reserveMarketDemand({ holding: h, marketId: "regional-port", lines: plan.lines, operationId });
        assert.equal(demand.ok, true, demand.message);
        const order = bookTransportOrder({ state: world.meta.transportV2, holding: h, plan: transport, services,
          id: operationId, direction: "outbound", commercial: { marketId: "regional-port", marketLabel: "Региональный порт",
            taxCopper: plan.tariffCopper, insuranceCopper: plan.insuranceCopper } });
        order.demandReservations = demand.reservations;
        bookedExportQty += qty;
        bookedExportValueCopper += cargoValue(cargo);
        advanceTransportShipments(world, h, h.gm.calendaria.lastQd, app);
      }
      periods.push({ period: period + 1, foodEaten: report.food.eaten, needed: report.food.needed, hunger: h.gm.food.hungerLevel,
        cash: h.storage.moneyCopper, debt: report.treasury.deficit, grain: total(h, "grain"), wood: total(h, "wood"), stone: total(h, "stone"),
        freeQd: population * DEFAULT_NORMAL_LABOR_QD - plannedQd, heatingInputCost, bookedExportQty, bookedExportValueCopper,
        deliveryRevenue: report.ledger.filter(row => row.meta?.storageKind === "transport-sale").reduce((sum, row) => sum + row.qty, 0) });
      h = mergeHoldingDefaults(h);
    }
    const years = [0, 1].map((year) => {
      const rows = periods.slice(year * 24, year * 24 + 24), before = year ? periods[year * 24 - 1].cash : initialMoney;
      return { year: year + 1, cashChange: rows.at(-1).cash - before, ownerFunding: Math.max(0, before - rows.at(-1).cash),
        foodEaten: rows.reduce((sum, row) => sum + row.foodEaten, 0), expectedFood: population * 240,
        hungryPeriods: rows.filter((row) => row.hunger > 0).length, closingGrain: rows.at(-1).grain,
        annualFreeQd: rows.reduce((sum, row) => sum + row.freeQd, 0),
        minimumFreeLaborPct: Math.round(Math.min(...rows.map((row) => row.freeQd)) / (population * DEFAULT_NORMAL_LABOR_QD) * 100),
        heatingInputCost: rows.reduce((sum, row) => sum + row.heatingInputCost, 0),
        bookedExportQty: rows.reduce((sum, row) => sum + row.bookedExportQty, 0),
        bookedExportValueCopper: rows.reduce((sum, row) => sum + row.bookedExportValueCopper, 0),
        exportReceipts: rows.reduce((sum, row) => sum + row.deliveryRevenue, 0), debt: rows.at(-1).debt };
    });
    return { population, demandFactor, priceFactor, missedSowing, relief, initialGrain, initialFlour,
      heatingInputs: "Finite local purchases at catalog prices, debited before each period's production.",
      reliefInputs: relief ? { "canned-protein": population * 60, grain: population * 150 } : {},
      buyerBaseDemand: { wood: Math.floor(300 * demandFactor), stone: Math.floor(240 * demandFactor) },
      startingCashNeed: initialMoney - Math.min(initialMoney, ...periods.map((row) => row.cash)),
      closingReceivables: (h.special.transportV2?.orders ?? []).filter((order) => !["delivered", "lost", "cancelled"].includes(order.status))
        .reduce((sum, order) => sum + cargoValue(order.cargo), 0), years, periods };
  } finally { globalThis.game = savedGame; SkyholdData.view = savedView; }
}
/** Asserts food autonomy, paid upkeep and labor reserves across normal, stressed, missed-sowing and explicit-aid scenarios. */
export async function checkSettlementScenarios() {
  const rows = [];
  for (const options of [{ population: 12 }, { population: 20 }, { population: 50 }, { population: 20, demandFactor: 0.1, priceFactor: 0.75 }, { population: 50, demandFactor: 0.1, priceFactor: 0.75 }, { population: 12, missedSowing: true }, { population: 12, missedSowing: true, relief: true }]) {
    const result = await settlementScenario(options);
    if (!result.missedSowing) for (const year of result.years) {
      assert.equal(year.hungryPeriods, 0, "normal and market-stress scenarios must remain food-autonomous");
      assert.equal(year.foodEaten, year.expectedFood);
      assert.equal(year.debt, 0, "owner-funded upkeep is paid");
      assert.ok(year.minimumFreeLaborPct >= 10, "seasonal work keeps at least 10% reserve");
      if (result.population >= 20) assert.ok(year.exportReceipts > 0, "new transport deliveries must actually pay for exports");
    }
    else assert.ok(result.years[0].hungryPeriods > 0, "missing sowing must expose the limits of the declared starting grain");
    if (result.relief) assert.ok(result.periods.slice(-12).every((row) => row.hunger === 0), "declared aid must permit a sustained recovery");
    if (result.demandFactor < 1 || result.priceFactor < 1) {
      const baseline = rows.find(row => row.population === result.population && row.demandFactor === 1 && row.priceFactor === 1);
      assert.ok(baseline, "market stress requires a matching normal scenario");
      for (const [index, year] of result.years.entries()) {
        const normal = baseline.years[index];
        assert.ok(year.bookedExportQty > 0 && year.bookedExportQty < normal.bookedExportQty,
          "the demand shock must actually reduce booked cargo, not only the configured demand");
        assert.ok(year.bookedExportValueCopper * normal.bookedExportQty < normal.bookedExportValueCopper * year.bookedExportQty,
          "the price shock must actually reduce the average integer unit price");
        assert.ok(year.exportReceipts < normal.exportReceipts, "market stress must reduce actual delivered export receipts");
      }
    }
    rows.push(result);
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const rows = await checkSettlementScenarios();
  const output = process.argv.indexOf("--output");
  if (output >= 0) writeFileSync(process.argv[output + 1], JSON.stringify(rows, null, 2));
  for (const row of rows) console.log(JSON.stringify({ ...row, periods: undefined }));
}
