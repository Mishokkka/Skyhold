import { COMMAND_ERROR } from "../../../data/command-result.js";
import { isResidentInPopulation } from "../../../data/resident-presence.js";
import { applyBuildingDemolitionV74, planBuildingDemolitionV74 } from "../../../engines/production/demolition.js";
import { choice } from "../../../engines/production/operation-fields.js";
import { confirmation, exactFields, reject, requireBuilding, unavailable } from "./contract.js";
import { residentLivesInBuilding } from "./resident-links.js";

export function demolitionCommand({ command, holding, building, draft, user }) {
  requireBuilding(building);
  if (command.action !== "demolish") reject("Недопустимое действие здания.");
  const args = exactFields(command.args, ["craftDisposition", "herdDisposition"]);
  const herdDisposition = args.herdDisposition === undefined ? undefined : choice(args.herdDisposition, ["discard", "release"], "herdDisposition");
  const options = { ...args, herdDisposition, transportState: draft.meta.transportV2 };
  const plan = planBuildingDemolitionV74(holding, building.id, { ...options, user });
  if (!plan?.ok) unavailable();
  const preview = { buildingId: building.id, buildingName: building.name, spoiledQty: plan.spoiledQty,
    moved: [...plan.resources, ...plan.items].map(({ name, qty }) => ({ name, qty })),
    reservedQty: plan.reservations.reduce((sum, row) => sum + row.qty, 0), labor: plan.labor,
    affected: { ...plan.affected, housedCount: (holding.people?.list ?? [])
      .filter((person) => isResidentInPopulation(person, holding) && residentLivesInBuilding(person, building)).length },
    craft: plan.craft, crops: plan.crops, herds: plan.herds, requiresHerdDecision: plan.requiresHerdDecision };
  const prompt = confirmation(command, preview, { token: plan.token });
  if (prompt) return prompt;
  if (plan.requiresHerdDecision) reject("Сначала решите, что делать со стадом.");
  const complete = user.isGM ? plan : planBuildingDemolitionV74(holding, building.id, options);
  const applied = applyBuildingDemolitionV74(holding, complete, command.operationId);
  if (!applied.ok) reject(applied.message, COMMAND_ERROR.CONFLICT);
  const { labor, affected } = complete;
  return { targets: [...affected.rooms.filter((id) => !["outdoors", building.id].includes(id)).map((sourceId) => ({ sourceId })),
    ...affected.roomLinks, ...affected.dependents, ...[...labor.trims, ...labor.removedGoals, ...labor.removedLocks, ...labor.removedAllocations]
      .filter((row) => row.sourceId !== building.id)
      .map(({ sourceId, functionId }) => ({ sourceId, functionId }))],
  residentIds: [...affected.residents, ...labor.personIds, ...labor.removedLocks.map((row) => row.personId)] };
}
