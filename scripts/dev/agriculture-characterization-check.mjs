import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  agricultureDefaultCrops,
  normalizeAgricultureBuilding
} from "../data/agriculture.js";
import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { normalizeBuilding } from "../data/normalizers/building.js";
import { normalizeAgricultureOperation, stepAgricultureOperation } from "../engines/production/agriculture.js";

function calendar(seasonId = "spring", seasonKey = `1165:${seasonId}`) {
  return { seasonId, seasonKey, year: 1165, dateKey: `${seasonKey}:01` };
}

function fastCrop(overrides = {}) {
  return {
    id: "vegetables",
    name: "Овощи",
    resourceId: "vegetables",
    outputQty: 7,
    seeds: [],
    sowingSeasons: ["spring"],
    sowingWorkQd: 2,
    growingQd: 3,
    harvestWorkQd: 5,
    expiryRule: "qd",
    readyExpiryQd: 20,
    ...overrides
  };
}

function runPlotSteps(op, { elapsedQd = 1, workQd = 0, seasonId = "spring", seasonKey = `1165:${seasonId}`, yearKey = 1165, funded = true } = {}) {
  const holding = { buildings: { list: [] }, storage: { resources: [] } };
  const building = { id: "plot-bld", lifecycle: "active", condition: "intact", visibility: "public" };
  let remainingWork = workQd;
  let totalWorkUsed = 0;
  let totalHarvested = 0;
  let totalExpired = 0;
  const deps = { storeOutput: (_draft, _resource, qty) => { totalHarvested += qty; return [{ roomId: "outdoors", qty }]; } };
  for (let tick = 0; tick < elapsedQd; tick++) {
    const step = stepAgricultureOperation(holding, building, op, {
      workQd: remainingWork, seasonId, seasonKey, yearKey, funded
    }, deps);
    remainingWork = Math.max(0, remainingWork - step.workQdUsed);
    totalWorkUsed += step.workQdUsed;
    totalExpired += step.spoiledQty;
  }
  return { workQdUsed: totalWorkUsed, harvestedQty: totalHarvested, expiredQty: totalExpired };
}

export function checkAgricultureCharacterization() {

{
  const field = normalizeAgricultureBuilding(undefined, { building: { id: "field-1", templateId: "grain-field", name: "Поле зерна" } });
  const garden = normalizeAgricultureBuilding(undefined, { building: { id: "garden", templateId: "garden", name: "Сад" } });
  assert.equal(field.kind, "field", "grain-field must receive canonical field agriculture defaults");
  assert.equal(field.activeCropId, "grain", "field default crop must remain Grain");
  assert.deepEqual(garden.crops.map((crop) => crop.id), ["vegetables", "herbs"], "garden must expose editable Vegetables and Herbs choices");
  assert.equal(field.crops.find((crop) => crop.id === "grain")?.outputQty, 960, "one campaign Field harvest must equal roughly four person-years of prepared food");
  assert.equal(garden.crops.find((crop) => crop.id === "vegetables")?.outputQty, 480, "one campaign vegetable Garden harvest must equal roughly two person-years of prepared food");
  assert.equal(garden.crops.find((crop) => crop.id === "herbs")?.outputQty, 80, "the non-food herb alternative must keep a smaller specialty harvest");
  assert.equal(agricultureDefaultCrops("field").some((crop) => Object.keys(crop).some((key) => /seed/i.test(key))), false, "seeds must remain abstract rather than a resource/config input");
  assert.ok([...field.crops, ...garden.crops].every((crop) => [crop.outputQty, crop.sowingWorkQd, crop.growingQd, crop.harvestWorkQd, crop.readyExpiryQd].every(Number.isInteger)), "all canonical crop quantities and QD values must be integers");

  const oldGarden = { id: "old-garden", templateId: "garden", name: "Сад", productionLines: [{ id: "legacy", resourceId: "vegetables" }] };
  normalizeBuilding(oldGarden);
  assert.equal(oldGarden.agriculture, undefined, "v74 normalizeBuilding must strip legacy top-level agriculture state");
  assert.equal(oldGarden.productionLines, undefined, "v74 normalizeBuilding must strip legacy productionLines");
  assert.deepEqual(oldGarden.production, { version: 2, operations: [] }, "v74 normalizeBuilding must guarantee a valid production v2 shell");

  const promenade = structuredClone(DEFAULT_BUILDING_TEMPLATES.find(row => row.id === "promenade-garden"));
  promenade.templateId = promenade.id;
  normalizeBuilding(promenade);
  assert.equal(promenade.agriculture, undefined, "A leisure template must not acquire a farm profile from its name");
  assert.equal(promenade.production.operations.some((op) => op.kind === "agriculture"), false, "A leisure template must not acquire an agriculture operation");
  const gardenTemplate = structuredClone(DEFAULT_BUILDING_TEMPLATES.find(row => row.id === "garden"));
  const savedGardenOp = { ...structuredClone(gardenTemplate.production.operations.find((op) => op.kind === "agriculture")),
    phase: "growing", phaseProgressQd: 20 };
  const pausedGarden = { ...gardenTemplate, id: "paused-garden", templateId: "garden", functions: { production: false },
    production: { version: 2, operations: [structuredClone(savedGardenOp)] } };
  normalizeBuilding(pausedGarden);
  assert.deepEqual(pausedGarden.production.operations[0], savedGardenOp, "Safe load preserves stored v74 agriculture progress when production is off");
  assert.equal(normalizeAgricultureBuilding(promenade.agriculture, { building: promenade }), null);
}

{
  const op = normalizeAgricultureOperation({ id: "plot", kind: "agriculture", enabled: true, autoSow: true, cropId: "vegetables", crops: [fastCrop()] });
  const sown = runPlotSteps(op, { elapsedQd: 6, workQd: 3 });
  assert.equal(op.phase, "harvesting", "a ready crop with partial collection work must stay on the plot");
  assert.equal(sown.workQdUsed, 3, "sowing and harvesting must consume only allocated worker QD");
  assert.equal(sown.harvestedQty, 1, "partial harvest must transfer only the whole cumulative share");
  assert.equal(op.harvestTotalQty - op.harvestedQty, 6, "the uncollected whole harvest must remain on the plot");

  const finished = runPlotSteps(op, { elapsedQd: 1, workQd: 4 });
  assert.equal(op.phase, "empty", "the plot must return to empty after collection completes");
  assert.equal(finished.harvestedQty, 6, "later collection must transfer the exact whole remainder without fractions");
  assert.equal(sown.harvestedQty + finished.harvestedQty, 7, "gradual transfers must sum to the configured integer yield");
}

{
  const growing = normalizeAgricultureOperation({ id: "plot", kind: "agriculture", enabled: true, autoSow: true, cropId: "vegetables",
    phase: "growing", phaseProgressQd: 2, crops: [fastCrop()] });
  const noWorkerGrowth = runPlotSteps(growing, { elapsedQd: 1, workQd: 0 });
  assert.equal(growing.phase, "ready", "growth must advance with calendar time and no permanent worker");
  assert.equal(growing.harvestTotalQty, 7);
  assert.equal(noWorkerGrowth.harvestedQty, 0, "becoming ready must not create warehouse resources");

  const outOfSeasonOp = normalizeAgricultureOperation({ id: "plot", kind: "agriculture", enabled: true, autoSow: true, cropId: "vegetables", crops: [fastCrop()] });
  const outOfSeason = runPlotSteps(outOfSeasonOp, { elapsedQd: 40, workQd: 40, ...calendar("autumn") });
  assert.equal(outOfSeasonOp.phase, "empty", "work cannot create a crop outside configured sowing seasons");
  assert.equal(outOfSeason.harvestedQty, 0, "out-of-season work must produce nothing");

  const unfinished = normalizeAgricultureOperation({ id: "plot", kind: "agriculture", enabled: true, autoSow: true,
    cropId: "vegetables", phase: "sowing", phaseProgressQd: 1, crops: [fastCrop()] });
  const paused = stepAgricultureOperation({}, { id: "field", lifecycle: "active", condition: "intact" }, unfinished,
    { workQd: 4, funded: true, ...calendar("summer") });
  assert.equal(paused.blockedReason, "season");
  assert.equal(paused.workQdUsed, 0);
  assert.equal(paused.harvestedQty, 0);
  assert.equal(unfinished.phase, "sowing");
  assert.equal(unfinished.phaseProgressQd, 1);
}

{
  const qdOp = normalizeAgricultureOperation({
    id: "plot", kind: "agriculture", enabled: true, cropId: "vegetables",
    phase: "ready", readyAgeQd: 1, harvestTotalQty: 4, harvestedQty: 0, readySeasonKey: "1165:spring",
    crops: [fastCrop({ outputQty: 4, readyExpiryQd: 2 })]
  });
  const qdExpired = runPlotSteps(qdOp, { elapsedQd: 1, workQd: 0 });
  assert.equal(qdOp.phase, "empty", "ready crop must die at its configured QD boundary");
  assert.equal(qdExpired.expiredQty, 4, "expiry must report the whole lost harvest");

  const seasonOp = normalizeAgricultureOperation({
    id: "plot", kind: "agriculture", enabled: true, cropId: "herbs",
    phase: "ready", harvestTotalQty: 3, harvestedQty: 0, readySeasonKey: "1165:spring",
    crops: [fastCrop({ id: "herbs", resourceId: "herbs", outputQty: 3, expiryRule: "season-end", readyExpiryQd: 0 })]
  });
  const seasonExpired = runPlotSteps(seasonOp, { elapsedQd: 1, workQd: 0, ...calendar("summer") });
  assert.equal(seasonOp.phase, "empty", "season-end expiry must follow the calendar season key");
  assert.equal(seasonExpired.expiredQty, 3, "season-end loss must report the expired harvest");

  // Unfunded v74 crop still matures from growing -> ready, while unpaid harvest spends 0 QD and stores nothing.
  const holding = { buildings: { list: [] }, storage: { resources: [] } };
  const building = { id: "field-unfunded", lifecycle: "active", condition: "intact", visibility: "public" };
  const op = normalizeAgricultureOperation({
    id: "plot", kind: "agriculture", enabled: true, cropId: "vegetables",
    phase: "growing", phaseProgressQd: 2,
    crops: [{ id: "vegetables", resourceId: "vegetables", name: "Овощи", outputQty: 7, seeds: [],
      sowingSeasons: ["spring"], sowingWorkQd: 2, growingQd: 3, harvestWorkQd: 5, expiryRule: "qd", readyExpiryQd: 20 }]
  });
  let storedQty = 0;
  const deps = { storeOutput: (_draft, _resource, qty) => { storedQty += qty; return [{ roomId: "outdoors", qty }]; } };
  const grewUnfunded = stepAgricultureOperation(holding, building, op, {
    workQd: 2, seasonId: "spring", seasonKey: "1165:spring", yearKey: 1165, funded: false
  }, deps);
  assert.equal(op.phase, "ready", "unfunded growing crop must still mature to ready");
  assert.equal(grewUnfunded.workQdUsed, 0, "passive maturation must not consume work QD");
  const harvestUnfunded = stepAgricultureOperation(holding, building, op, {
    workQd: 2, seasonId: "spring", seasonKey: "1165:spring", yearKey: 1165, funded: false
  }, deps);
  assert.equal(op.phase, "ready", "unfunded harvest must leave crop in ready phase");
  assert.equal(harvestUnfunded.workQdUsed, 0, "unfunded harvest must spend 0 work QD");
  assert.equal(harvestUnfunded.harvestedQty, 0, "unfunded harvest must not harvest output");
  assert.equal(storedQty, 0, "unfunded harvest must not add stock");
}

{
  const engineSource = fs.readFileSync(new URL("../engines/production/agriculture.js", import.meta.url), "utf8");
  assert.doesNotMatch(engineSource, /Math\.random|game\.|foundry\.|Date\.now/, "pure agriculture planning must remain deterministic and Foundry-independent");

  const fieldTemplate = DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === "grain-field");
  const gardenTemplate = DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === "garden");
  const fieldOp = fieldTemplate.production.operations.find((op) => op.kind === "agriculture");
  const gardenOp = gardenTemplate.production.operations.find((op) => op.kind === "agriculture");
  assert.equal(fieldTemplate.productionLines, undefined, "Field must not retain legacy productionLines in v74");
  assert.equal(gardenTemplate.productionLines, undefined, "Garden must not retain legacy productionLines in v74");
  assert.equal(fieldTemplate.agriculture, undefined, "Field must store agriculture in production.operations in v74");
  assert.equal(gardenTemplate.agriculture, undefined, "Garden must store agriculture in production.operations in v74");
  assert.equal(fieldOp.cropId, "grain", "Field template must persist its canonical crop config");
  assert.deepEqual(fieldOp.crops.map(({ id, outputQty }) => [id, outputQty]),
    [["grain", 960], ["plant-fiber", 320], ["animal-feed", 240]], "Field must use the current catalog crops and yields");
  assert.deepEqual(gardenOp.crops.map(({ id, outputQty }) => [id, outputQty]),
    [["vegetables", 480], ["fruits", 360], ["herbs", 80]], "Garden must use the current catalog crops and yields");
  for (const [kind, op] of [["field", fieldOp], ["garden", gardenOp]]) {
    for (const crop of agricultureDefaultCrops(kind)) {
      assert.equal(op.crops.find((row) => row.id === crop.id)?.outputQty, crop.outputQty,
        `${kind} and its fallback must agree on the yield of ${crop.id}`);
    }
  }

  assert.ok([...fieldOp.crops, ...gardenOp.crops].every((crop) => Array.isArray(crop.seeds) && crop.seeds.length === 0),
    "canonical v74 farm crops must keep abstract seeds (empty seeds array)");
}

  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  checkAgricultureCharacterization();
  console.log("FBL Skyhold agriculture characterization checks passed.");
}
