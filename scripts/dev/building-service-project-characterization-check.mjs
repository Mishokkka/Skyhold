import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { DEFAULT_BUILDING_TEMPLATES } from "../data/building-templates.js";
import { normalizeBuilding } from "../data/normalizers/building.js";

const PROJECT_TEMPLATE_IDS = ["agronomic-institute", "airship-yard", "military-academy", "university"];

export function checkBuildingServiceProjectCharacterization() {
  const projectTemplates = DEFAULT_BUILDING_TEMPLATES
    .filter((template) => PROJECT_TEMPLATE_IDS.includes(template.id))
    .map((template) => template.id)
    .sort();
  assert.deepEqual(projectTemplates, PROJECT_TEMPLATE_IDS, "only the four approved institutions must match the institutional set");
  for (const id of PROJECT_TEMPLATE_IDS) {
    const template = DEFAULT_BUILDING_TEMPLATES.find((row) => row.id === id);
    assert.equal(template.production?.version, 2, `${id} must use v74 production`);
    assert.equal(Object.hasOwn(template, "serviceProjects"), false, `${id} must not carry retired serviceProjects`);
    assert.ok(template.production.operations.some((op) => op.kind === "service" && op.minQd >= 36), `${id} must define its v74 service operation`);
  }

  const building = {
    id: "project-building",
    templateId: "university",
    serviceProjects: [{
      id: "project-one",
      kind: "research",
      title: "Исследование подъёмного кристалла",
      status: "active",
      progressQd: 9.8,
      targetQd: 20
    }]
  };
  normalizeBuilding(building);
  assert.equal(Object.hasOwn(building, "serviceProjects"), false, "v74 normalization must strip retired legacy serviceProjects");

  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  checkBuildingServiceProjectCharacterization();
  console.log("FBL Skyhold building service projects: four institutions, v74 service operations and retired project cleanup passed.");
}
