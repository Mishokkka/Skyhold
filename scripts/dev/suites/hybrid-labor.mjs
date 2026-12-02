import path from "node:path";
import { pathToFileURL } from "node:url";
import { checkBuildingLaborCatalog } from "../building-labor-catalog-check.mjs";
import { checkHybridLaborPeriodic } from "../hybrid-labor-periodic-check.mjs";
import { checkHybridService } from "../hybrid-service-check.mjs";
import { checkHybridLaborFunctional } from "../hybrid-labor-functional-check.mjs";
import { checkHybridLaborReferenceCleanup } from "../hybrid-labor-reference-cleanup-check.mjs";
import { checkHybridProductionLines } from "../hybrid-production-lines-check.mjs";
import { checkResidentWorkcycle } from "../resident-workcycle-check.mjs";

export async function runHybridLaborSuite() {
  await checkHybridLaborReferenceCleanup();
  checkBuildingLaborCatalog();
  await checkHybridProductionLines();
  await checkResidentWorkcycle();
  await checkHybridLaborFunctional();
  checkHybridLaborPeriodic();
  checkHybridService();
  return { suite: "hybrid-labor" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await runHybridLaborSuite();
  console.log("FBL Skyhold suite: labor v2 passed.");
}
