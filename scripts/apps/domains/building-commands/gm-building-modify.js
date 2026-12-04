import { productionOperationFunctionId } from "../../../data/access-guard.js";
import { COMMAND_ERROR } from "../../../data/command-result.js";
import { holdingNormalLaborQd } from "../../../data/labor-budget.js";
import { buildingLaborCapacityQd, buildingReservedQd } from "../../../data/labor-model.js";
import { applyBuildingLaborWithdrawal, hasBuildingLaborWithdrawal, planBuildingLaborWithdrawal } from "../../../data/labor-mutations.js";
import { allocationNormalQd, allocationTotalQd } from "../../../data/labor-primitives.js";
import { isResidentInPopulation } from "../../../data/resident-presence.js";
import { canonicalSignatureV1 } from "../../../data/sha256.js";
import { livestockHeadcount } from "../../../engines/economy/livestock.js";
import { whole } from "../../../engines/production/operation-fields.js";
import { normalizeBuildingProduction } from "../../../engines/production/operations.js";
import { minimumStorageCapacityV74 } from "../../../engines/production/storage.js";
import { describeBuildingWorkTargets } from "../../../engines/production/work-targets.js";
import { confirmation, exactFields, reject, requireBuilding, unavailable } from "./contract.js";
import { renameBuilding, residentLivesInBuilding } from "./resident-links.js";

function shellCapacity(holding, building, args, kind, minimum) {
  if (!Object.hasOwn(args, kind)) return;
  if (!building.functions?.[kind]) reject("У здания нет такого помещения.");
  const capacity = whole(exactFields(args[kind], ["capacity"]).capacity, "capacity");
  if (capacity !== 0 && capacity + 0.0001 < minimum()) reject(kind === "housing" ? "Нельзя убрать занятые места жилья."
    : "Новый склад не вмещает запасы и резервы грузов.", COMMAND_ERROR.CONFLICT);
  building[kind] = { ...building[kind], capacity };
}

function invalidatedWorkTarget(prior, next, plan) {
  if (!next || prior.enabled && !next.enabled) return true;
  const usedQd = plan.removedAllocations.reduce((sum, row) => sum + allocationTotalQd(row), 0);
  const maxQd = next.maxQd ?? Infinity;
  return (maxQd < (prior.maxQd ?? Infinity) && (usedQd > maxQd || maxQd === 0 || next.minQd > maxQd))
    || (next.minQd > prior.minQd && usedQd < next.minQd)
    || (prior.overtimeAllowed && !next.overtimeAllowed && plan.removedAllocations.some((row) => allocationTotalQd(row) > allocationNormalQd(row)));
}

export function gmBuildingModifyCommand({ command, holding, building, user }) {
  if (!user.isGM) unavailable();
  requireBuilding(building);
  if (command.action !== "patch") reject("Недопустимое действие здания.");
  const args = exactFields(command.args, ["name", "storage", "housing", "labor", "operations"]);
  shellCapacity(holding, building, args, "storage", () => minimumStorageCapacityV74(holding, building.id));
  shellCapacity(holding, building, args, "housing", () => (holding.people?.list ?? [])
    .filter((person) => isResidentInPopulation(person, holding) && residentLivesInBuilding(person, building)).length);
  const previous = building.production;
  const production = Object.hasOwn(args, "operations")
    ? normalizeBuildingProduction({ ...building, production: { version: 2, operations: args.operations } }) : previous;
  const nextByTarget = new Map(production.operations.map((op) => [productionOperationFunctionId(op), op]));
  for (const op of previous.operations) {
    const functionId = productionOperationFunctionId(op);
    const next = nextByTarget.get(functionId);
    if (next === op) continue;
    const hasState = op.activeBatches?.length || (op.kind === "agriculture" && op.phase !== "empty")
      || (op.kind === "livestock" && livestockHeadcount(op.herd));
    if (hasState && (!next || ["activeBatches", "phase", "phaseProgressQd", "seedsPaid", "herd", "cropId", "crops",
      "readyAgeQd", "readySeasonKey", "harvestTotalQty", "harvestedQty", "speciesId"].some((field) =>
      canonicalSignatureV1([op[field] ?? null]) !== canonicalSignatureV1([next[field] ?? null])))) {
      reject("Сначала завершите партии, посев или переместите стадо.");
    }
  }
  const capacityQd = Object.hasOwn(args, "labor") ? exactFields(args.labor, ["capacityQd"]).capacityQd : undefined;
  if (Object.hasOwn(args, "labor") && capacityQd !== null) whole(capacityQd, "capacityQd");
  const labor = capacityQd === undefined ? building.labor : { version: 2, capacityQd };
  const nextBuilding = { ...building, labor, production };
  const targetOptions = { baseNormalQd: holdingNormalLaborQd(holding) };
  const oldCapacity = buildingLaborCapacityQd(building, targetOptions) ?? Infinity;
  const capacityReduced = capacityQd != null && capacityQd < oldCapacity;
  const withdrawAll = capacityReduced && (capacityQd === 0 || buildingReservedQd(holding, building.id) > capacityQd);
  const priorTargets = withdrawAll || (!capacityReduced && production === previous) ? [] : describeBuildingWorkTargets(holding, building, targetOptions);
  const nextTargets = new Map(priorTargets.length
    ? describeBuildingWorkTargets(holding, nextBuilding, targetOptions).map((target) => [target.functionId, target]) : []);
  const plans = [];
  for (const prior of withdrawAll ? [null] : priorTargets) {
    const next = nextTargets.get(prior?.functionId);
    if (prior && next && (next.maxQd ?? Infinity) >= (prior.maxQd ?? Infinity) && next.minQd <= prior.minQd
      && (next.enabled || !prior.enabled) && (next.overtimeAllowed || !prior.overtimeAllowed)) continue;
    const plan = planBuildingLaborWithdrawal(holding, building.id, prior?.functionId);
    if (!hasBuildingLaborWithdrawal(plan)) continue;
    if (prior && !invalidatedWorkTarget(prior, next, plan)) continue;
    const applied = applyBuildingLaborWithdrawal(holding, plan, { confirmed: true });
    if (!applied.ok) reject(applied.message, COMMAND_ERROR.CONFLICT);
    plans.push(plan);
  }
  if (Object.hasOwn(args, "name")) renameBuilding(holding, building, args.name);
  if (capacityQd !== undefined) building.labor = labor;
  building.production = production;
  const prompt = confirmation(command, { buildingId: building.id, labor: plans }, {
    required: plans.length > 0, token: canonicalSignatureV1([building.id, args, plans.map(({ token }) => token)])
  });
  return prompt ?? {};
}
