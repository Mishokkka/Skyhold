import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { FinanceEconomyDomain } from "../apps/domains/finance/economy-domain.js";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { normalizeLivestockOperation, stepLivestockOperation } from "../engines/production/livestock.js";
import { storeProductionOutput } from "../engines/production/storage.js";
import { runTendayCycleV74 } from "../engines/production/tenday-v74.js";

function quantity(holding, resourceId) {
  return (holding.storage.resources ?? [])
    .filter((row) => row.resourceId === resourceId)
    .reduce((sum, row) => sum + Number(row.qty || 0), 0);
}

function v74LivestockBuilding(id, templateId, { adults = 0, breedingMales = 0, milk = false, orders = {}, preferredRoomId = "outdoors", dailyRateCopper = 12 } = {}) {
  const template = structuredClone(DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === templateId));
  assert.ok(template, templateId);
  Object.assign(template, {
    id, name: id, templateId, constructionStatus: "built", lifecycle: "active", condition: "intact",
    buildProgress: template.buildTarget, labor: { version: 2, capacityQd: 72 }
  });
  const op = template.production.operations.find((row) => row.kind === "livestock");
  assert.ok(op, `${templateId}: missing v74 livestock op`);
  op.herd = { ...op.herd, adults, breedingMales, young: [], woolReady: 0, lastBirthSeasonKey: "", lastWoolSeasonKey: "" };
  op.milk = milk;
  op.orders = { shearQty: 0, slaughterQty: 0, slaughterBreedingMales: 0, ...orders };
  op.preferredRoomId = preferredRoomId;
  op.finance = { ...(op.finance ?? {}), dailyRateCopper, operatingUpkeepCopper: 0 };
  return template;
}

async function checkLivestockSeasonBoundaries() {
  const hadCalendaria = Object.hasOwn(globalThis, "CALENDARIA");
  const priorCalendaria = globalThis.CALENDARIA;
  const calendar = {
    days: { hoursPerDay: 24 },
    monthsArray: ["Хладоход", "Теплорост", "Теплоход", "Зноерост", "Зноеход", "Дождерост", "Дождеход", "Хладорост"]
      .map((name, index) => ({ name, days: 30, numericRepresentation: index + 1 }))
  };
  const liveDateTime = { year: 882, month: 2, day: 15, hour: 0, minute: 0 };
  globalThis.CALENDARIA = { api: {
    getActiveCalendar: () => calendar,
    getCurrentDateTime: () => liveDateTime,
    addHours: (dateTime, hours) => {
      const elapsedHours = (dateTime.month - 1) * 30 * 24 + (dateTime.day - 1) * 24 + dateTime.hour + hours;
      return { ...dateTime, month: Math.floor(elapsedHours / (30 * 24)) + 1,
        day: Math.floor(elapsedHours / 24) % 30 + 1, hour: elapsedHours % 24 };
    }
  } };
  try {
    const owner = {
      _safeNumber: (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback),
      _periodLabel: () => "десятник",
      _formatNumber: String,
      _formatCopperCurrency: (v) => `${v} ММ`
    };
    for (const [month, expectMilk] of [[2, true], [8, false]]) {
      const pasture = v74LivestockBuilding("goats", "pasture", { adults: 12, breedingMales: 1, milk: true });
      const holding = {
        id: `season-${month}`,
        gm: { calendaria: { lastQd: 0, lastDateTime: { year: 882, month, day: 1, hour: 0, minute: 0 } } },
        buildings: { list: [pasture] },
        people: { list: [
          { id: "herder", name: "Пастух", age: 30, volunteerLabor: true,
            workAllocations: [{ id: "w1", sourceId: "goats", functionId: "livestock:herd", normalQd: 18, overtimeQd: 0 }] },
          { id: "milker", name: "Дояр", age: 30, volunteerLabor: true,
            workAllocations: [{ id: "w2", sourceId: "goats", functionId: "livestock:herd", normalQd: 18, overtimeQd: 0 }] }
        ] },
        storage: { moneyCopper: 1000, resources: [] }
      };
      const result = await FinanceEconomyDomain._runTendayCycleV74.call(
        owner, { holdings: [holding], catalog: { resources: [] } }, holding, { operationId: `season-boundary-${month}` }
      );
      assert.equal(result.ok, true);
      if (expectMilk) {
        assert.ok(quantity(holding, "milk") > 0, "Spring grazing funds milk production without stored feed");
      } else {
        assert.equal(quantity(holding, "milk"), 0, "Winter cannot borrow spring grazing without stored feed");
        const opReport = result.report.production.operations.find((row) => row.sourceId === "goats");
        assert.ok(opReport.warnings.some((warning) => warning.includes("Не накормлено голов")));
      }
    }
  } finally {
    if (hadCalendaria) globalThis.CALENDARIA = priorCalendaria;
    else delete globalThis.CALENDARIA;
  }
}

export async function checkLivestockRuntimeCharacterization() {
  await checkLivestockSeasonBoundaries();

  // Limited stored feed: fed sow breeds up to building capacity, unfed herd never breeds or dies automatically.
  {
    const pigHigh = v74LivestockBuilding("pig-high", "pigsty", { adults: 3, breedingMales: 1 });
    const pigLow = v74LivestockBuilding("pig-low", "pigsty", { adults: 3, breedingMales: 1 });
    const opHigh = normalizeLivestockOperation(pigHigh.production.operations[0]);
    const opLow = normalizeLivestockOperation(pigLow.production.operations[0]);
    const holding = {
      id: "feed-limit",
      buildings: { list: [pigHigh, pigLow] },
      storage: { resources: [{ id: "feed", resourceId: "animal-feed", roomId: "outdoors", qty: 1, batches: [{ id: "f1", qty: 1, ageQd: 0 }] }] }
    };
    const deps = { storeOutput: storeProductionOutput };
    const highPlan = stepLivestockOperation(holding, pigHigh, opHigh, { seasonId: "spring", seasonKey: "882:spring", workQd: 20, careQd: 20, funded: true }, deps);
    const lowPlan = stepLivestockOperation(holding, pigLow, opLow, { seasonId: "spring", seasonKey: "882:spring", workQd: 20, careQd: 20, funded: true }, deps);
    assert.equal(highPlan.feeding.feedConsumed, 1);
    assert.equal(highPlan.born, 9, "a fed sow produces the approved six-young litter, capped by the twelve-head building capacity");
    assert.equal(lowPlan.feeding.feedConsumed, 0);
    assert.equal(lowPlan.born, 0, "unfed adults do not participate in breeding");
    assert.equal(opLow.herd.adults, 3, "lack of feed never kills livestock automatically");
  }

  // Full v74 tenday: spring breeding, milking, slaughter (meat + pelt + order reset), and finance-blocked herd untouched.
  {
    const pasture = v74LivestockBuilding("pasture-1", "pasture", {
      adults: 3, breedingMales: 1, milk: true, orders: { slaughterQty: 1, slaughterBreedingMales: 0 },
      preferredRoomId: "root-cellar", dailyRateCopper: 6
    });
    const blocked = v74LivestockBuilding("pasture-blocked", "pasture", {
      adults: 2, breedingMales: 1, milk: true, preferredRoomId: "root-cellar", dailyRateCopper: 200
    });
    const cellar = {
      id: "root-cellar", name: "Ледник", constructionStatus: "built", lifecycle: "active", condition: "intact",
      functions: { storage: true }, storage: { capacity: 1000, shelfLifeMultiplier: 12, autoReceive: true },
      production: { version: 2, operations: [] }
    };
    const holding = {
      id: "laputa",
      gm: { calendaria: { lastQd: 0 } },
      people: { list: [
        { id: "worker-1", name: "Пастух", age: 30,
          workAllocations: [{ id: "w1", sourceId: "pasture-1", functionId: "livestock:herd", normalQd: 18, overtimeQd: 0 }] },
        { id: "worker-1b", name: "Дояр", age: 30,
          workAllocations: [{ id: "w1b", sourceId: "pasture-1", functionId: "livestock:herd", normalQd: 18, overtimeQd: 0 }] },
        { id: "worker-2", name: "Без жалования", age: 30,
          workAllocations: [{ id: "w2", sourceId: "pasture-blocked", functionId: "livestock:herd", normalQd: 18, overtimeQd: 0 }] }
      ] },
      buildings: { list: [pasture, blocked, cellar] },
      storage: { moneyCopper: 150, resources: [] }
    };
    const result = await runTendayCycleV74({ holdings: [holding], catalog: { resources: [] } }, holding, {
      operationId: "laputa-882-01", rationUnitsPerResident: 0
    });
    assert.equal(result.ok, true);
    const pastureOp = pasture.production.operations[0];
    const blockedOp = blocked.production.operations[0];
    assert.equal(pastureOp.herd.young[0]?.qty, 1, "spring breeding persists a young cohort");
    // Day 1 milks 2 females before 1 is slaughtered (=2), days 2-10 milk the remaining 1 female (=9): exact total 11.
    assert.equal(quantity(holding, "milk"), 11, "milking produces exact daily milk total in spring");
    assert.equal(quantity(holding, "meat"), 180, "slaughter order produces meat");
    assert.equal(quantity(holding, "pelt"), 1, "each slaughtered cow also produces one pelt");
    assert.equal(pastureOp.orders.slaughterQty, 0, "one-shot slaughter orders reset after Apply");
    assert.equal(pastureOp.orders.slaughterBreedingMales, 0);
    assert.equal(blockedOp.herd.young.length, 0, "a finance-blocked livestock operation remains unchanged");
    const milkLedgerTotal = result.report.ledger
      .filter((row) => row.sourceId === "pasture-1" && row.resourceId === "milk")
      .reduce((sum, row) => sum + row.qty, 0);
    assert.equal(milkLedgerTotal, 11, "milk ledger entries must match exact produced quantity");
  }

  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkLivestockRuntimeCharacterization();
  console.log("FBL Skyhold livestock runtime v74: season boundaries, feed limits, breeding, milking, slaughter and finance blocking passed.");
}
