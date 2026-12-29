import { productionOperationFunctionId } from "../../../data/access-guard.js";
import { COMMAND_ERROR } from "../../../data/command-result.js";
import { holdingNormalLaborQd } from "../../../data/labor-budget.js";
import { buildingLaborCapacityQd, buildingReservedQd } from "../../../data/labor-model.js";
import { applyBuildingLaborWithdrawal, canReadBuildingLaborWithdrawal, hasBuildingLaborWithdrawal, planBuildingLaborWithdrawal } from "../../../data/labor-mutations.js";
import { allocationFunctionId, allocationNormalQd, allocationSourceId, allocationTotalQd } from "../../../data/labor-primitives.js";
import { isResidentInPopulation } from "../../../data/resident-presence.js";
import { canonicalSignatureV1 } from "../../../data/sha256.js";
import { livestockHeadcount } from "../../../engines/economy/livestock.js";
import { normalizeBuildingProduction } from "../../../engines/production/operations.js";
import { minimumStorageCapacityV74 } from "../../../engines/production/storage.js";
import { buildingProductionStatus, describeBuildingWorkTargets } from "../../../engines/production/work-targets.js";
import { workerAdmission } from "../../../engines/workers/building-qualification.js";
import { buildingShellPatch } from "./building-shell-patch.js";
import { confirmation, exactFields, reject, requireBuilding, unavailable } from "./contract.js";
import { buildingFieldPolicy } from "./field-policy.js";
import { renameBuilding, residentLivesInBuilding } from "./resident-links.js";

function checkCapacity(holding, building, nextBuilding, args, kind, minimum) {
  const edited = Object.hasOwn(args, kind);
  const removed = building.functions?.[kind] && !nextBuilding.functions?.[kind];
  if (!removed && !edited) return;
  if (edited && !nextBuilding.functions?.[kind]) reject("У здания нет такого помещения.");
  const capacity = nextBuilding[kind]?.capacity ?? 0;
  if ((removed || capacity !== 0) && (removed ? 0 : capacity) + 0.0001 < minimum(holding)) reject(kind === "housing" ? "Нельзя убрать занятые места жилья."
    : "Новый склад не вмещает запасы и резервы грузов.", COMMAND_ERROR.CONFLICT);
}

function invalidatedWorkTarget(prior, next, allocations) {
  if (!next || (prior.enabled && !next.enabled) || (prior.available && !next.available)) return true;
  const usedQd = allocations.reduce((sum, row) => sum + allocationTotalQd(row), 0);
  const maxQd = next.maxQd ?? Infinity;
  return (maxQd < (prior.maxQd ?? Infinity) && (usedQd > maxQd || maxQd === 0 || next.minQd > maxQd))
    || (next.minQd > prior.minQd && usedQd < next.minQd);
}

function admits(building, target, person) {
  const { hard, eligible, overridden } = workerAdmission({ ...building, workerProfile: target.admissionProfile }, person);
  return !hard || eligible || overridden;
}

function withdrawalRequests(holding, building, nextBuilding) {
  const options = { baseNormalQd: holdingNormalLaborQd(holding) };
  const oldCapacity = buildingLaborCapacityQd(building, options) ?? Infinity;
  const capacity = buildingLaborCapacityQd(nextBuilding, options) ?? Infinity;
  if ((buildingProductionStatus(holding, building).operational && !buildingProductionStatus(holding, nextBuilding).operational)
    || (capacity < oldCapacity && (capacity === 0 || buildingReservedQd(holding, building.id) > capacity))) return [{ functionId: "" }];

  const nextTargets = new Map(describeBuildingWorkTargets(holding, nextBuilding, options).map((target) => [target.functionId, target]));
  const requests = [];
  for (const prior of describeBuildingWorkTargets(holding, building, options)) {
    const { functionId } = prior;
    const next = nextTargets.get(functionId);
    const matches = (row) => allocationSourceId(row) === building.id && allocationFunctionId(row) === functionId;
    const people = holding.people?.list ?? [];
    const allocations = people.flatMap((person) => (person.workAllocations ?? []).filter(matches));
    if (invalidatedWorkTarget(prior, next, allocations)) {
      requests.push({ functionId });
      continue;
    }
    if (prior.overtimeAllowed && !next.overtimeAllowed && allocations.some((row) => allocationTotalQd(row) > allocationNormalQd(row))) {
      requests.push({ functionId, overtimeOnly: true });
    }
    if (prior.admissionProfile === next.admissionProfile
      && building.workerAdmissionOverrideIds === nextBuilding.workerAdmissionOverrideIds) continue;
    const peopleWithWork = new Set((holding.workforcePlan?.locks ?? []).filter(matches).map((row) => row.personId));
    for (const person of people) if (person.workAllocations?.some(matches)) peopleWithWork.add(person.id);
    const personIds = people.filter((person) => peopleWithWork.has(person.id)
      && admits(building, prior, person) && !admits(nextBuilding, next, person)).map((person) => person.id);
    if (personIds.length) requests.push({ functionId, personIds });
  }
  return requests;
}

function prepareLabor(holding, building, requests, user) {
  const draft = structuredClone(holding);
  const plans = [];
  for (const { functionId, personIds, overtimeOnly } of requests) {
    const options = { personIds, overtimeOnly, isGM: user.isGM };
    const plan = planBuildingLaborWithdrawal(draft, building.id, functionId, options);
    if (!hasBuildingLaborWithdrawal(plan)) continue;
    if (!canReadBuildingLaborWithdrawal(draft, plan, user)) unavailable();
    const applied = applyBuildingLaborWithdrawal(draft, plan, { confirmed: true, ...options });
    if (!applied.ok) reject(applied.message, COMMAND_ERROR.CONFLICT);
    plans.push(plan);
  }
  return { draft, plans };
}

export function confirmBuildingLaborChange({ command, holding, building, user }, nextBuilding, { extraPreview = null, forceConfirm = false } = {}) {
  const requests = withdrawalRequests(holding, building, nextBuilding);
  const { draft, plans } = requests.length ? prepareLabor(holding, building, requests, user) : { plans: [] };
  const prompt = confirmation(command, { buildingId: building.id, labor: plans, ...(extraPreview ?? {}) }, {
    required: forceConfirm || plans.length > 0, token: canonicalSignatureV1([building.id, command.args, plans.map(({ token }) => token), extraPreview ?? null])
  });
  if (prompt) return { prompt };
  if (plans.length) {
    holding.people = draft.people;
    if (draft.workforcePlan) holding.workforcePlan = draft.workforcePlan;
    for (const [index, row] of holding.buildings.list.entries()) {
      const after = draft.buildings.list[index].workerAdmissionOverrideIds;
      if (after !== undefined) row.workerAdmissionOverrideIds = after;
    }
  }
  return { plans };
}

export function gmBuildingModifyCommand({ command, holding, building, user }) {
  const policy = buildingFieldPolicy(holding, user);
  if (!policy?.gmInstance) unavailable();
  requireBuilding(building);
  if (command.action !== "patch") reject("Недопустимое действие здания.");
  const args = exactFields(command.args, policy.gmInstance);
  const patch = buildingShellPatch(building, args, policy.gmSections);
  const nextBuilding = { ...building, ...patch };
  const nextHolding = { ...holding, buildings: { ...holding.buildings,
    list: holding.buildings.list.map((row) => row === building ? nextBuilding : row) } };
  const storageRemoved = Boolean(building.functions?.storage && !nextBuilding.functions?.storage);
  checkCapacity(holding, building, nextBuilding, args, "storage",
    () => minimumStorageCapacityV74(storageRemoved ? holding : nextHolding, building.id));
  checkCapacity(holding, building, nextBuilding, args, "housing", () => (holding.people?.list ?? [])
    .filter((person) => isResidentInPopulation(person, holding) && residentLivesInBuilding(person, building)).length);
  const previous = building.production;
  const production = Object.hasOwn(args, "operations")
    ? normalizeBuildingProduction({ ...nextBuilding, production: { version: 2, operations: args.operations } }) : previous;
  const nextByTarget = new Map(production.operations.map((op) => [productionOperationFunctionId(op), op]));
  const active = (op) => op.activeBatches?.length || (op.kind === "agriculture" && op.phase !== "empty")
    || (op.kind === "livestock" && livestockHeadcount(op.herd) > 0);
  for (const op of previous.operations) {
    const functionId = productionOperationFunctionId(op);
    const next = nextByTarget.get(functionId);
    if (!active(op)) continue;
    nextByTarget.delete(functionId);
    if (next === op) continue;
    if (!next || ["kind", "moraleYieldRemainder", "productionBonusRemainder",
      "activeBatches", "phase", "phaseProgressQd", "phaseWorkUnits", "seedsPaid", "herd", "cropId", "crops",
      "readyAgeQd", "readySeasonKey", "harvestTotalQty", "harvestedQty", "speciesId"].some((field) =>
      canonicalSignatureV1([op[field] ?? null]) !== canonicalSignatureV1([next[field] ?? null]))) {
      reject("Сначала завершите партии, посев или переместите стадо.");
    }
  }
  if ([...nextByTarget.values()].some(active)) {
    reject("Нельзя изменить или восстановить активные партии, посев или стадо через правку настроек.");
  }
  if (production !== previous) patch.production = production;
  const { prompt } = confirmBuildingLaborChange({ command, holding, building, user }, Object.assign(nextBuilding, patch));
  if (prompt) return prompt;
  Object.assign(building, patch);
  if (Object.hasOwn(args, "name")) renameBuilding(holding, building, args.name);
  return {};
}
