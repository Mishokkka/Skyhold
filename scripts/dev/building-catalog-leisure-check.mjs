import assert from "node:assert/strict";
import { DEFAULT_BUILDING_TEMPLATES, TEMPLATE_CATALOG_VERSION } from "../data/building-templates.js";
import { productionOperationFunctionId } from "../data/access-guard.js";
import { normalizeCatalogPartition } from "../data/normalizers.js";
import { normalizeResourceId } from "../core/resources.js";
import { buildingConfirmedLeisureCapacity } from "../engines/economy/building-service.js";

export function checkBuildingCatalogLeisure() {
  const rows = DEFAULT_BUILDING_TEMPLATES;
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.equal(TEMPLATE_CATALOG_VERSION, 21);
  assert.equal(rows.length, 126);
  assert.equal(byId.size, 126);
  assert.ok(rows.every((row) => row.templateVersion === TEMPLATE_CATALOG_VERSION));
  const expected = { "festival-square": [10, 1, 2, 18, 9], alehouse: [12, 1, 5 / 3, 18, 10],
    "game-house": [20, 2, 2, 36, 18], "performance-house": [30, 3, 2, 54, 27], "promenade-garden": [20, 1, 1, 18, 18],
    "city-theatre": [60, 6, 2, 432, 60], museum: [40, 4, 2, 288, 40] };
  for (const [id, [capacity, workers, qdPerCapacity, capacityQd, delivered]] of Object.entries(expected)) {
    const row = byId.get(id);
    assert.ok(row, id);
    assert.equal(row.service.leisure.capacity, capacity, id);
    assert.equal(row.service.leisure.minWorkers, workers, id);
    assert.equal(row.service.leisure.qdPerCapacity, qdPerCapacity, id);
    assert.equal(row.moraleDelta, capacity, "Initial display nominal matches the new service");
    assert.equal(row.repeatSettlementEffects, false, "Leisure never grants repeat development or reputation");
    assert.ok(row.workersMax >= workers);
    assert.deepEqual(row.labor, { version: 2, capacityQd }, id);
    const service = row.production.operations.find((operation) => operation.fulfillsFunctions?.includes("culture"));
    assert.ok(service, id);
    const functionId = productionOperationFunctionId(service);
    const people = Array.from({ length: row.workersMax }, (_, index) => ({
      id: `worker-${index}`, attributes: { wits: 4 }, traits: ["Грамотный"],
      workAllocations: [{ id: `shift-${index}`, sourceId: id, functionId, normalQd: 18 }]
    }));
    const building = { ...row, constructionStatus: "built", requiredBuildingIds: [], requiredAnyBuildingIds: [],
      serviceState: { periodKey: "tenday:1", activeWorkerIdsByFunction: { [functionId]: people.map(({ id }) => id) },
        workedQdByWorkerAndFunction: Object.fromEntries(people.map(({ id }) => [id, { [functionId]: 18 }])) } };
    const center = { id: "center", templateId: "construction-center", constructionStatus: "built" };
    const holding = { gm: { calendaria: { lastQd: 40 } }, buildings: { list: [building, center] }, people: { list: people } };
    assert.equal(buildingConfirmedLeisureCapacity(holding, building), delivered,
      `${id}: delivered leisure is limited by physical work and nominal capacity`);
    assert.ok(row.baseUpkeepMonthlyCopper > 0 && row.operatingUpkeepMonthlyCopper > 0 && row.wageDailyCopper > 0);
    for (const material of row.materialCosts) {
      assert.ok(material.qty > 0);
      assert.notEqual(normalizeResourceId(material.resourceId, material.name), "custom");
    }
  }
  // P21 replaces population-limited inn leisure with the approved fixed service.
  assert.equal(byId.get("inn").moraleDelta, 15);
  assert.equal(byId.get("inn").service, undefined);
  assert.equal(byId.get("inn").activation.anyWorkingFunction, false);
  assert.equal(byId.get("inn").workersMax, 10, "Cooking keeps the original shared staffing limit");
  for (const id of ["stables", "lazaret", "hospital", "industrial-icehouse"]) assert.equal(byId.get(id).workerMoraleDelta, -1);
  assert.equal(byId.get("soapworks").moraleDelta, -1);
  assert.deepEqual([byId.get("high-tech-components-plant").moraleDelta, byId.get("high-tech-components-plant").workerMoraleDelta], [0, 0]);
  assert.deepEqual([byId.get("gasworks").moraleDelta, byId.get("gasworks").workerMoraleDelta], [1, -2]);
  for (const row of rows.filter((b) => b.activation.minOperationalQd > 0 && (b.moraleDelta > 0 || b.reputation > 0))) {
    assert.ok(row.workersMax > 0, `${row.id}: assignable social work`);
  }
  assert.equal(byId.get("well").activation.minOperationalQd, 0);
  assert.equal(byId.get("well").labor.capacityQd, 0);
  assert.equal(byId.get("gallows").activation.harmWhileOperational, true);
  const loaded = normalizeCatalogPartition({ buildings: rows });
  assert.deepEqual(normalizeCatalogPartition(loaded), loaded, "Current leisure rules survive normalization");
  for (const row of loaded.buildings) {
    assert.equal(row.workerProfile?.workersMax ?? row.workersMax, row.workersMax);
    assert.equal(row.workerProfile?.workersMin ?? row.workersMin, row.workersMin);
  }
  return { templates: rows.length, leisure: Object.keys(expected).length };
}
